-- NO_ROLLBACK: additive only (one existing routine replaced in place with CREATE OR REPLACE and the same signature, security mode, pinned search_path and grants; one idempotent backfill that fills empty ad id values on WhatsApp ad conversations and their active leads); no table, column, policy or grant changes. Manual undo is described at the end of the file.
-- OS fix S54: a WhatsApp ad conversation keeps its ad id when Meta sends no click id.
--
-- Until now public.record_whatsapp_ad_event wrote the conversation's first attribution only when the message carried
-- a click id (ctwa_clid). An ad referral without one (Meta does not always send it; the "(Ref XX)" code in the
-- pre-filled first message never has one) left whatsapp_conversations.first_ad_id empty, and a lead that already
-- existed before the chat never received the ad id either.
--
-- (1) the routine is replaced in place (same signature, security mode, pinned search_path, timeouts and grants; the
--     S21 and S31 behaviour is unchanged): an ad id without a click id is recorded on the conversation and filled
--     into the empty ad id columns of the lead. The click id still follows "first click wins". No Meta event is
--     queued without a click id.
-- (2) one-time, idempotent backfill of existing rows, empty values only.
--
-- Additive: no table, column, policy or grant changes. Applying the file again changes nothing.

create or replace function public.record_whatsapp_ad_event(p_event jsonb, p_create_organic boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '20s'
as $fn$
-- S31 corrective v1: a live delivery promotes a backfilled history row; timing and counts ignore backfilled rows.
-- S54 ad id without click id v1: an ad referral that carries an ad id but no click id still names the conversation's first ad.
begin
  perform public.assert_current_session_at_entry();
  declare
    v_waba text := p_event->>'waba_id';
    v_phone_id text := p_event->>'phone_number_id';
    v_key text := public.wa_phone_key(p_event->>'customer_phone');
    v_message text := p_event->>'message_id';
    v_direction text := p_event->>'direction';
    v_source text := p_event->>'source';
    v_type text := coalesce(p_event->>'message_type', 'text');
    v_at timestamptz;
    v_name text := nullif(left(btrim(coalesce(p_event->>'profile_name', '')), 200), '');
    v_ref jsonb := case when jsonb_typeof(p_event->'referral') = 'object' then p_event->'referral' else null end;
    v_clid text := v_ref->>'ctwa_clid';
    v_ref_type text := v_ref->>'source_type';
    v_ref_id text := v_ref->>'source_id';
    v_ref_url text := v_ref->>'source_url';
    v_headline text := nullif(left(coalesce(v_ref->>'headline', ''), 200), '');
    v_is_ad boolean;
    v_ad_id text;
    v_conv public.whatsapp_conversations%rowtype;
    v_inserted integer;
    v_promoted boolean := false;
    v_lead_id uuid;
    v_lead_created boolean := false;
    v_attributed boolean := false;
    v_queued boolean := false;
    v_lead public.leads%rowtype;
    v_first_in timestamptz;
    v_first_reply timestamptz;
    v_followup date;
    v_kind text := nullif(p_event->>'body_kind', '');
    v_body text := p_event->>'body';
  begin
    if jsonb_typeof(p_event) <> 'object' or v_key is null or v_waba is null or v_waba !~ '^[0-9]{5,32}$'
       or v_phone_id is null or v_phone_id !~ '^[0-9]{5,32}$'
       or v_message is null or char_length(v_message) not between 1 and 256
       or v_direction not in ('inbound', 'outbound') or v_source not in ('messages', 'smb_message_echoes')
       or v_type !~ '^[a-z_]{1,40}$' then
      raise exception using errcode = '22023', message = 'invalid_whatsapp_event';
    end if;
    begin
      v_at := (p_event->>'occurred_at')::timestamptz;
    exception when others then
      raise exception using errcode = '22023', message = 'invalid_whatsapp_event';
    end;
    if v_at is null then raise exception using errcode = '22023', message = 'invalid_whatsapp_event'; end if;
    -- Chat text (S21): only a plain text message keeps its body; media and other kinds keep a marker only.
    if v_kind is null or v_kind not in ('text', 'media', 'other') then
      v_kind := case when v_type = 'text' then 'text'
                     when v_type in ('image', 'video', 'audio', 'document', 'sticker', 'location', 'contacts') then 'media'
                     else 'other' end;
    end if;
    v_body := case when v_kind = 'text' then nullif(left(btrim(coalesce(v_body, '')), 4096), '') else null end;
    if v_clid is not null and (v_clid !~ '^[A-Za-z0-9_-]+$' or char_length(v_clid) not between 10 and 512) then v_clid := null; end if;
    if v_ref_id is not null and v_ref_id !~ '^[0-9]{5,32}$' then v_ref_id := null; end if;
    if v_ref_url is not null and (v_ref_url !~* '^https://[^[:space:]]+$' or char_length(v_ref_url) > 500) then v_ref_url := null; end if;
    v_is_ad := v_direction = 'inbound' and (v_clid is not null or coalesce(v_ref_type = 'ad', false));
    v_ad_id := case when v_ref_type = 'ad' then v_ref_id else null end;

    -- One customer phone is handled by one transaction at a time, across WABAs, so a replayed or
    -- concurrent delivery can never create a second lead.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('wa-ctwa:' || v_key, 0));

    insert into public.whatsapp_conversations (waba_id, customer_key, phone_number_id)
    values (v_waba, v_key, v_phone_id)
    on conflict (waba_id, customer_key) do nothing;
    select * into v_conv from public.whatsapp_conversations where waba_id = v_waba and customer_key = v_key for update;

    insert into public.whatsapp_message_events
      (conversation_id, waba_id, message_id, direction, source, message_type, phone_number_id, occurred_at,
       referral_ctwa_clid, referral_source_id, body, body_kind)
    values (v_conv.id, v_waba, v_message, v_direction, v_source, v_type, v_phone_id, v_at,
       case when v_direction = 'inbound' then v_clid end, case when v_direction = 'inbound' then v_ref_id end,
       v_body, v_kind)
    on conflict (waba_id, message_id) do nothing;
    get diagnostics v_inserted = row_count;
    if v_inserted = 0 then
      -- S31 (d): the history backfill stored this message first. The live delivery is authoritative: its fields
      -- replace the backfilled ones (the history text stays only when the live text is empty), the row stops
      -- being backfilled, and the message continues through the live path below exactly like a new one. A row
      -- that is already live is a true duplicate, as before.
      update public.whatsapp_message_events set
        conversation_id = v_conv.id, direction = v_direction, source = v_source, message_type = v_type,
        phone_number_id = v_phone_id, occurred_at = v_at,
        referral_ctwa_clid = case when v_direction = 'inbound' then v_clid end,
        referral_source_id = case when v_direction = 'inbound' then v_ref_id end,
        body = case when v_kind = 'text' then coalesce(v_body, body) else null end,
        body_kind = v_kind,
        backfilled = false
      where waba_id = v_waba and message_id = v_message and backfilled;
      get diagnostics v_inserted = row_count;
      v_promoted := v_inserted > 0;
      if not v_promoted then
        return jsonb_build_object('duplicate', true, 'lead_id', v_conv.lead_id, 'lead_created', false,
          'attributed', false, 'queued', false);
      end if;
    end if;

    -- S21 (S18 review, item 1): a conversation whose lead was archived is being replaced. The click id,
    -- ad id and source time belong to the archived lead, so they are cleared here and only the current
    -- message can attribute the lead that replaces it. Inside one live lead the first click still wins.
    if v_conv.lead_id is not null
       and not exists (select 1 from public.leads where id = v_conv.lead_id and archived = false) then
      update public.whatsapp_conversations set lead_id = null, is_ad = false, first_ctwa_clid = null,
        first_ad_id = null, first_source_type = null, first_source_url = null, first_headline = null,
        first_referral_at = null
      where id = v_conv.id;
      select * into v_conv from public.whatsapp_conversations where id = v_conv.id;
    end if;

    -- Timing and counts are recomputed from the stored live events, so arrival order does not matter. S31: backfilled
    -- history rows never count (they are not live conversation activity).
    select min(occurred_at) filter (where direction = 'inbound') into v_first_in
      from public.whatsapp_message_events where conversation_id = v_conv.id and not backfilled;
    select min(occurred_at) into v_first_reply
      from public.whatsapp_message_events
      where conversation_id = v_conv.id and direction = 'outbound' and v_first_in is not null and occurred_at > v_first_in and not backfilled;
    update public.whatsapp_conversations c set
      phone_number_id = v_phone_id,
      first_inbound_at = v_first_in,
      first_reply_at = v_first_reply,
      first_outbound_at = (select min(occurred_at) from public.whatsapp_message_events e where e.conversation_id = c.id and e.direction = 'outbound' and not e.backfilled),
      last_inbound_at = (select max(occurred_at) from public.whatsapp_message_events e where e.conversation_id = c.id and e.direction = 'inbound' and not e.backfilled),
      last_outbound_at = (select max(occurred_at) from public.whatsapp_message_events e where e.conversation_id = c.id and e.direction = 'outbound' and not e.backfilled),
      inbound_count = (select count(*) from public.whatsapp_message_events e where e.conversation_id = c.id and e.direction = 'inbound' and not e.backfilled),
      outbound_count = (select count(*) from public.whatsapp_message_events e where e.conversation_id = c.id and e.direction = 'outbound' and not e.backfilled),
      is_ad = c.is_ad or v_is_ad,
      updated_at = now()
    where c.id = v_conv.id;

    -- First click wins: the conversation keeps the first click id it saw, later clicks only log
    -- their ids on the message row. S54: Meta does not always send a click id with an ad referral (and
    -- the "(Ref XX)" code in the first message never has one). Such a referral still names the ad, so
    -- while the conversation has neither a click id nor an ad id it records the ad id, the source type
    -- and the time. A click id that arrives later is still the first click: it is stored with its own
    -- time (the time the Meta event carries), and the ad id already known is kept.
    if v_is_ad and v_conv.first_ctwa_clid is null and v_clid is not null then
      update public.whatsapp_conversations set first_ctwa_clid = v_clid,
        first_ad_id = coalesce(first_ad_id, v_ad_id),
        first_source_type = coalesce(first_source_type, v_ref_type),
        first_source_url = coalesce(first_source_url, v_ref_url),
        first_headline = coalesce(first_headline, v_headline),
        first_referral_at = v_at
      where id = v_conv.id;
    elsif v_is_ad and v_ad_id is not null and v_conv.first_ctwa_clid is null and v_conv.first_ad_id is null then
      update public.whatsapp_conversations set first_ad_id = v_ad_id,
        first_source_type = v_ref_type,
        first_source_url = coalesce(first_source_url, v_ref_url),
        first_headline = coalesce(first_headline, v_headline),
        first_referral_at = v_at
      where id = v_conv.id;
    end if;
    select * into v_conv from public.whatsapp_conversations where id = v_conv.id;

    -- Resolve the lead: the linked one while it is active, else the oldest active lead with this
    -- phone, else (inbound only) a new lead.
    if v_conv.lead_id is not null then
      select id into v_lead_id from public.leads where id = v_conv.lead_id and archived = false;
    end if;
    if v_lead_id is null then
      select id into v_lead_id from public.leads
        where archived = false and public.wa_phone_key(phone) = v_key
        order by created_at asc nulls last, id asc limit 1;
    end if;
    if v_lead_id is null and v_direction = 'inbound' and (v_is_ad or p_create_organic) then
      v_followup := (now() at time zone 'Asia/Dubai')::date + 1;
      insert into public.leads (
        source, source_platform, source_channel, customer_name, phone,
        ad_id, meta_ad_id, lead_status, next_action, next_followup_date, first_touch_at, created_at
      ) values (
        'whatsapp', 'whatsapp', case when v_is_ad then 'whatsapp_ctwa' else 'whatsapp_direct' end,
        coalesce(v_name, '+' || v_key), '+' || v_key,
        v_ad_id, v_ad_id, 'hot', 'call', v_followup, v_at, v_at
      ) returning id into v_lead_id;
      v_lead_created := true;
    end if;

    if v_lead_id is not null then
      if v_conv.lead_id is distinct from v_lead_id then
        update public.whatsapp_conversations set lead_id = v_lead_id where id = v_conv.id;
      end if;
      select * into v_lead from public.leads where id = v_lead_id for update;
      -- Attach the first click id once; never replace it, never overwrite an ad id that is already known.
      if v_lead.ctwa_clid is null and v_conv.first_ctwa_clid is not null then
        update public.leads set
          ctwa_clid = v_conv.first_ctwa_clid,
          ad_id = coalesce(ad_id, v_conv.first_ad_id),
          meta_ad_id = coalesce(meta_ad_id, v_conv.first_ad_id),
          wa_ad_headline = coalesce(wa_ad_headline, v_conv.first_headline),
          wa_ad_source_url = coalesce(wa_ad_source_url, v_conv.first_source_url),
          source_channel = case when source_channel is null or source_channel = 'whatsapp_direct' then 'whatsapp_ctwa' else source_channel end,
          updated_at = now()
        where id = v_lead_id;
        v_attributed := true;
        insert into public.whatsapp_capi_events (lead_id, waba_id, ctwa_clid, event_name, event_time)
        values (v_lead_id, v_waba, v_conv.first_ctwa_clid, 'LeadSubmitted', extract(epoch from v_conv.first_referral_at)::bigint)
        on conflict (lead_id, event_name) do nothing;
        get diagnostics v_inserted = row_count;
        v_queued := v_inserted > 0;
      end if;
      -- S54: an ad id known without a click id still reaches the lead (a lead that existed before the
      -- chat got none at creation). Only empty columns are filled, and only while the other column is
      -- empty or names the same ad, so an ad id from another source is never overwritten or contradicted.
      -- No Meta event is queued here: LeadSubmitted still needs a click id (the block above).
      if v_conv.first_ad_id is not null then
        update public.leads set
          ad_id = coalesce(ad_id, v_conv.first_ad_id),
          meta_ad_id = coalesce(meta_ad_id, v_conv.first_ad_id),
          wa_ad_headline = coalesce(wa_ad_headline, v_conv.first_headline),
          wa_ad_source_url = coalesce(wa_ad_source_url, v_conv.first_source_url),
          source_channel = case when source_channel is null or source_channel = 'whatsapp_direct' then 'whatsapp_ctwa' else source_channel end,
          updated_at = now()
        where id = v_lead_id
          and (ad_id is null or meta_ad_id is null)
          and coalesce(ad_id, v_conv.first_ad_id) = v_conv.first_ad_id
          and coalesce(meta_ad_id, v_conv.first_ad_id) = v_conv.first_ad_id;
      end if;
      -- S21 (S18 review, item 2): one customer may write to several business numbers (WABAs). The lead's
      -- first message and first reply come from every conversation linked to it, not from this one.
      select min(e.occurred_at) filter (where e.direction = 'inbound') into v_first_in
        from public.whatsapp_message_events e join public.whatsapp_conversations c on c.id = e.conversation_id
        where c.lead_id = v_lead_id and not e.backfilled;
      select min(e.occurred_at) into v_first_reply
        from public.whatsapp_message_events e join public.whatsapp_conversations c on c.id = e.conversation_id
        where c.lead_id = v_lead_id and e.direction = 'outbound' and v_first_in is not null and e.occurred_at > v_first_in and not e.backfilled;
      update public.leads set wa_first_inbound_at = v_first_in, wa_first_reply_at = v_first_reply
        where id = v_lead_id
          and (wa_first_inbound_at is distinct from v_first_in or wa_first_reply_at is distinct from v_first_reply);
    end if;

    return jsonb_build_object('duplicate', false, 'promoted', v_promoted, 'lead_id', v_lead_id, 'lead_created', v_lead_created,
      'attributed', v_attributed, 'queued', v_queued);
  end;
end
$fn$;

revoke all on function public.record_whatsapp_ad_event(jsonb, boolean) from public, anon, authenticated;
grant execute on function public.record_whatsapp_ad_event(jsonb, boolean) to service_role;

comment on function public.record_whatsapp_ad_event(jsonb, boolean) is
  'S18/S21/S31/S54: record one WhatsApp message (text body kept for text messages), match or create the lead by canonical phone, keep the first ctwa_clid per live lead and the first ad id even when no click id came with it, queue LeadSubmitted only with a click id; a live delivery promotes a backfilled history row. Idempotent per message id and per (WABA, phone). Service role only.';

-- ---------------------------------------------------------------------------
-- (2) one-time, idempotent backfill. Empty values only; nothing that already holds a value is changed.
--
-- Conversations: an ad conversation (is_ad) that has neither a click id nor an ad id takes the ad id and the time of
-- its earliest live (not backfilled) inbound message that carries a referral source id and no click id. Only messages
-- from the creation of the linked active lead onwards count, so a conversation whose earlier lead was archived never
-- inherits that lead's ad. A conversation without an active linked lead is left alone (the next message re-links it).
-- ---------------------------------------------------------------------------
-- The statements run inside one block so the file also applies on the reduced schema of the migration replay floor,
-- whose leads table has no archived / ad id / channel columns (same reason as 20261120200000). Production has them all.
do $backfill$
begin
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'leads'
         and column_name in ('archived', 'ad_id', 'meta_ad_id', 'source_channel')) <> 4 then
    raise notice 'S54 backfill skipped: public.leads has no archived / ad_id / meta_ad_id / source_channel columns (migration replay floor)';
    return;
  end if;

  with first_ref as (
    select distinct on (c.id) c.id, e.referral_source_id as ad_id, e.occurred_at
      from public.whatsapp_conversations c
      join public.leads l on l.id = c.lead_id and l.archived = false
      join public.whatsapp_message_events e on e.conversation_id = c.id
     where c.is_ad and c.first_ad_id is null and c.first_ctwa_clid is null
       and e.direction = 'inbound' and not e.backfilled
       and e.referral_source_id ~ '^[0-9]{5,32}$' and e.referral_ctwa_clid is null
       and e.occurred_at >= l.created_at
     order by c.id, e.occurred_at asc, e.id asc
  )
  update public.whatsapp_conversations c set
    first_ad_id = f.ad_id,
    first_source_type = coalesce(c.first_source_type, 'ad'),
    first_referral_at = coalesce(c.first_referral_at, f.occurred_at)
    from first_ref f
   where c.id = f.id and c.first_ad_id is null and c.first_ctwa_clid is null;

  -- Leads: the active lead of an ad conversation that knows its ad id without a click id gets the empty ad id columns
  -- filled, under the same rule as the routine (the other column empty or naming the same ad). With several such
  -- conversations on one lead the earliest referral wins. The channel moves from direct to ad exactly as the routine does.
  with conv_ad as (
    select distinct on (c.lead_id) c.lead_id, c.first_ad_id
      from public.whatsapp_conversations c
     where c.is_ad and c.lead_id is not null and c.first_ad_id is not null and c.first_ctwa_clid is null
     order by c.lead_id, c.first_referral_at asc nulls last, c.id asc
  )
  update public.leads l set
    ad_id = coalesce(l.ad_id, a.first_ad_id),
    meta_ad_id = coalesce(l.meta_ad_id, a.first_ad_id),
    source_channel = case when l.source_channel is null or l.source_channel = 'whatsapp_direct' then 'whatsapp_ctwa' else l.source_channel end
    from conv_ad a
   where l.id = a.lead_id and l.archived = false
     and (l.ad_id is null or l.meta_ad_id is null)
     and coalesce(l.ad_id, a.first_ad_id) = a.first_ad_id
     and coalesce(l.meta_ad_id, a.first_ad_id) = a.first_ad_id;
end
$backfill$;

-- ---------------------------------------------------------------------------
-- Manual undo (not executed): re-run the definition of record_whatsapp_ad_event from
-- 20261120100000_dispatch_and_history_corrections.sql. The values written by the backfill and by the new routine are
-- valid under the old definition and stay.
-- ---------------------------------------------------------------------------
