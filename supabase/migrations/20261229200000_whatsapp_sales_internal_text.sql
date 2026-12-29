-- NO_ROLLBACK: additive only (two existing routines replaced in place with CREATE OR REPLACE and the same signatures, security mode, pinned search_path, statement limits and grants; one column comment); no table, column, policy, grant or data changes. Manual undo is described at the end of the file.
-- ============================================================================
-- Salesperson WhatsApp numbers: chats with INTERNAL phones (staff, company people) keep their text.
-- ============================================================================
-- Owner decision: those chats are company records. record_whatsapp_sales_message and record_whatsapp_sales_history (released in
-- 20261229100000) used to drop the text of an internal phone. Now the text and kind are stored like any other message, while the
-- conversation stays flagged is_internal, is never linked to a lead and never appears in whatsapp_sales_waiting. Reading stays
-- admin / boss only (policies unchanged). Reception and its own internal-number rule are not touched.
--
-- Refill: a message already stored WITHOUT text because it was internal gets its body and body_kind when it arrives again with text,
-- from a history sync or a live repeat, and only when the stored body is null, the stored kind is 'other' and the conversation
-- is internal. Existing text is never overwritten; occurred_at and direction never change. Rows stored before this change stay
-- without text until a later reconnect brings the history again.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

comment on column public.whatsapp_sales_messages.body is
  'Text of text / button / list messages (internal phones included, company records); never for media. Null for an internal message stored before the text rule changed until a repeat refills it.';

create or replace function public.record_whatsapp_sales_message(p_event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '20s'
as $fn$
-- S56 internal text kept v1: internal phones keep their text; refill of a text-less internal row; never linked, never waiting.
begin
  perform public.assert_current_session_at_entry();
  declare
    v_channel_id uuid;
    v_waba text := p_event->>'waba_id';
    v_phone_id text := p_event->>'phone_number_id';
    v_key text := public.wa_phone_key(p_event->>'customer_phone');
    v_message text := p_event->>'message_id';
    v_direction text := p_event->>'direction';
    v_source text := p_event->>'source';
    v_type text := coalesce(p_event->>'message_type', 'text');
    v_at timestamptz;
    v_channel public.whatsapp_pilot_channels%rowtype;
    v_internal boolean;
    v_body text;
    v_kind text;
    v_conv public.whatsapp_sales_conversations%rowtype;
    v_inserted integer;
    v_lead_id uuid;
  begin
    begin
      v_channel_id := (p_event->>'channel_id')::uuid;
      v_at := (p_event->>'occurred_at')::timestamptz;
    exception when others then
      raise exception using errcode = '22023', message = 'invalid_whatsapp_sales_event';
    end;
    if jsonb_typeof(p_event) is distinct from 'object' or v_channel_id is null or v_direction is null or v_source is null or v_at is null or v_key is null
       or v_waba is null or v_waba !~ '^[0-9]{5,32}$' or v_phone_id is null or v_phone_id !~ '^[0-9]{5,32}$'
       or v_message is null or char_length(v_message) not between 1 and 256
       or v_direction not in ('inbound', 'outbound') or v_source not in ('messages', 'smb_message_echoes')
       or (v_direction = 'inbound') <> (v_source = 'messages')
       or v_type !~ '^[a-z_]{1,40}$' then
      raise exception using errcode = '22023', message = 'invalid_whatsapp_sales_event';
    end if;

    -- The channel must be an enabled sales channel that matches the event. Anything else is refused without a write (a
    -- retry could never change the answer, so this is a result, not an error that makes Meta re-send).
    select * into v_channel from public.whatsapp_pilot_channels
      where id = v_channel_id and enabled and purpose = 'sales' and waba_id = v_waba and phone_number_id = v_phone_id;
    if not found or v_key = public.wa_phone_key(v_channel.business_phone) then
      return jsonb_build_object('duplicate', false, 'rejected', true, 'linked', false, 'internal', false);
    end if;

    -- Staff or personal chats: the server list says so, and so does any phone on an OS profile (checked again here). Their
    -- text is kept like any other message (company records); the conversation is flagged, never linked, never waiting.
    v_internal := coalesce(p_event->>'internal', 'false') = 'true'
      or exists (select 1 from public.profiles p where p.phone is not null and public.wa_phone_key(p.phone) = v_key);
    v_body := case when p_event->>'body_kind' is distinct from 'text' then null
                   else nullif(left(coalesce(p_event->>'body', ''), 4096), '') end;
    v_kind := case when p_event->>'body_kind' in ('text', 'media', 'other') then p_event->>'body_kind' else 'other' end;
    if v_body is null and v_kind = 'text' then v_kind := 'other'; end if;

    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('wa-sales:' || v_channel.id::text || ':' || v_key, 0));

    insert into public.whatsapp_sales_conversations (channel_id, owner_profile_id, customer_key, is_internal)
    values (v_channel.id, v_channel.owner_profile_id, v_key, v_internal)
    on conflict (channel_id, customer_key) do nothing;
    select * into v_conv from public.whatsapp_sales_conversations where channel_id = v_channel.id and customer_key = v_key for update;

    insert into public.whatsapp_sales_messages
      (conversation_id, channel_id, owner_profile_id, message_id, direction, source, message_type, body, body_kind, occurred_at)
    values (v_conv.id, v_channel.id, v_channel.owner_profile_id, v_message, v_direction, v_source, v_type, v_body, v_kind, v_at)
    on conflict (channel_id, message_id) do update set
      backfilled = false,
      -- Refill: a row stored without text because its phone was internal gets the text on a repeat; text already there is never touched,
      -- occurred_at and direction never change.
      body = case when public.whatsapp_sales_messages.body is null and public.whatsapp_sales_messages.body_kind = 'other' and excluded.body is not null
                       and (v_internal or v_conv.is_internal) then excluded.body else public.whatsapp_sales_messages.body end,
      body_kind = case when public.whatsapp_sales_messages.body is null and public.whatsapp_sales_messages.body_kind = 'other' and excluded.body is not null
                       and (v_internal or v_conv.is_internal) then excluded.body_kind else public.whatsapp_sales_messages.body_kind end
    where public.whatsapp_sales_messages.backfilled
       or (public.whatsapp_sales_messages.body is null and public.whatsapp_sales_messages.body_kind = 'other' and excluded.body is not null
           and (v_internal or v_conv.is_internal));
    -- A new row, a history copy promoted to live, or a text refill (no second row). Anything else is a replay.
    get diagnostics v_inserted = row_count;
    if v_inserted = 0 then
      return jsonb_build_object('duplicate', true, 'rejected', false, 'linked', v_conv.lead_id is not null, 'internal', v_conv.is_internal);
    end if;

    -- Counts and times are recomputed from the stored messages, so arrival order does not matter.
    update public.whatsapp_sales_conversations c set
      owner_profile_id = v_channel.owner_profile_id,
      is_internal = c.is_internal or v_internal,
      first_inbound_at = (select min(occurred_at) from public.whatsapp_sales_messages m where m.conversation_id = c.id and m.direction = 'inbound'),
      last_inbound_at = (select max(occurred_at) from public.whatsapp_sales_messages m where m.conversation_id = c.id and m.direction = 'inbound'),
      last_outbound_at = (select max(occurred_at) from public.whatsapp_sales_messages m where m.conversation_id = c.id and m.direction = 'outbound'),
      inbound_count = (select count(*) from public.whatsapp_sales_messages m where m.conversation_id = c.id and m.direction = 'inbound'),
      outbound_count = (select count(*) from public.whatsapp_sales_messages m where m.conversation_id = c.id and m.direction = 'outbound'),
      updated_at = now()
    where c.id = v_conv.id;

    -- Link to an EXISTING active lead by canonical phone; never create one. Internal phones are never linked.
    if not (v_internal or v_conv.is_internal) then
      if v_conv.lead_id is not null then
        select id into v_lead_id from public.leads where id = v_conv.lead_id and archived = false;
      end if;
      if v_lead_id is null then
        select id into v_lead_id from public.leads
          where archived = false and public.wa_phone_key(phone) = v_key
          order by created_at asc nulls last, id asc limit 1;
      end if;
      if v_lead_id is distinct from v_conv.lead_id then
        update public.whatsapp_sales_conversations set lead_id = v_lead_id where id = v_conv.id;
      end if;
    end if;

    return jsonb_build_object('duplicate', false, 'rejected', false, 'linked', v_lead_id is not null, 'internal', v_internal or v_conv.is_internal);
  end;
end
$fn$;

revoke all on function public.record_whatsapp_sales_message(jsonb) from public, anon, authenticated;
grant execute on function public.record_whatsapp_sales_message(jsonb) to service_role;

comment on function public.record_whatsapp_sales_message(jsonb) is
  'Record one WhatsApp message of a salesperson number (purpose sales) in the sales tables only: links an existing lead by phone, never creates a lead, never queues a Meta event, never touches the intake tables. Idempotent per (channel, message id). Service role only.';

create or replace function public.record_whatsapp_sales_history(p_events jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '60s'
as $fn$
-- S56 internal text kept v1: internal phones keep their text; refill of a text-less internal row; never linked, never waiting.
begin
  perform public.assert_current_session_at_entry();
  declare
    e jsonb;
    r record;
    v_rows jsonb := '[]'::jsonb;
    v_rejected integer := 0;
    v_inserted integer := 0;
    v_refilled integer := 0;
    v_valid integer;
    v_conv_ids uuid[];
    v_waba text;
    v_phone_id text;
    v_key text;
    v_msg text;
    v_dir text;
    v_type text;
    v_at timestamptz;
    v_channel public.whatsapp_pilot_channels%rowtype;
    v_internal boolean;
    v_kind text;
    v_body text;
    v_cache_waba text;
    v_cache_phone text;
    v_cache_ok boolean := false;
    v_staff jsonb := '{}'::jsonb;
  begin
    if jsonb_typeof(p_events) is distinct from 'array' or jsonb_array_length(p_events) > 500 then
      raise exception using errcode = '22023', message = 'invalid_whatsapp_sales_history_batch';
    end if;
    for e in select value from jsonb_array_elements(p_events) loop
      begin
        if jsonb_typeof(e) is distinct from 'object' then v_rejected := v_rejected + 1; continue; end if;
        v_waba := e->>'waba_id'; v_phone_id := e->>'phone_number_id'; v_key := public.wa_phone_key(e->>'customer_phone');
        v_msg := e->>'message_id'; v_dir := e->>'direction'; v_type := coalesce(e->>'message_type', 'text');
        v_at := (e->>'occurred_at')::timestamptz;
        if v_key is null or v_at is null or v_at > now() + interval '5 minutes'
           or v_waba is null or v_waba !~ '^[0-9]{5,32}$' or v_phone_id is null or v_phone_id !~ '^[0-9]{5,32}$'
           or v_msg is null or char_length(v_msg) not between 1 and 256
           or v_dir is null or v_dir not in ('inbound', 'outbound') or v_type !~ '^[a-z_]{1,40}$' then
          v_rejected := v_rejected + 1; continue;
        end if;
        -- The channel and each staff-phone answer are looked up once per batch, not once per message.
        if v_cache_waba is distinct from v_waba or v_cache_phone is distinct from v_phone_id then
          select * into v_channel from public.whatsapp_pilot_channels
            where enabled and purpose = 'sales' and waba_id = v_waba and phone_number_id = v_phone_id;
          v_cache_ok := found; v_cache_waba := v_waba; v_cache_phone := v_phone_id;
        end if;
        if not v_cache_ok or v_key = public.wa_phone_key(v_channel.business_phone) then v_rejected := v_rejected + 1; continue; end if;
        if not v_staff ? v_key then
          v_staff := v_staff || jsonb_build_object(v_key, exists (select 1 from public.profiles p where p.phone is not null and public.wa_phone_key(p.phone) = v_key));
        end if;
        v_internal := coalesce(e->>'internal', 'false') = 'true' or (v_staff->>v_key)::boolean;
        v_kind := case when e->>'body_kind' in ('text', 'media', 'other') then e->>'body_kind' else 'other' end;
        v_body := case when v_kind <> 'text' then null else nullif(left(coalesce(e->>'body', ''), 4096), '') end;
        if v_body is null and v_kind = 'text' then v_kind := 'other'; end if;
        v_rows := v_rows || jsonb_build_object('channel_id', v_channel.id, 'owner_profile_id', v_channel.owner_profile_id, 'key', v_key,
          'message_id', v_msg, 'direction', v_dir, 'source', case when v_dir = 'inbound' then 'messages' else 'smb_message_echoes' end,
          'message_type', v_type, 'body', v_body, 'body_kind', v_kind, 'occurred_at', v_at, 'internal', v_internal);
      exception when others then
        v_rejected := v_rejected + 1;
      end;
    end loop;
    v_valid := jsonb_array_length(v_rows);
    if v_valid = 0 then
      return jsonb_build_object('inserted', 0, 'duplicate', 0, 'refilled', 0, 'rejected', v_rejected);
    end if;

    -- The live writer's per-customer lock, in one fixed order (by lock id) for every caller.
    for r in
      select distinct pg_catalog.hashtextextended('wa-sales:' || (x->>'channel_id') || ':' || (x->>'key'), 0) as lock_id
      from jsonb_array_elements(v_rows) x order by 1
    loop
      perform pg_catalog.pg_advisory_xact_lock(r.lock_id);
    end loop;

    insert into public.whatsapp_sales_conversations (channel_id, owner_profile_id, customer_key, is_internal)
    select x.channel_id, x.owner_profile_id, x.key, bool_or(x.internal)
    from jsonb_to_recordset(v_rows) as x(channel_id uuid, owner_profile_id uuid, key text, internal boolean)
    group by x.channel_id, x.owner_profile_id, x.key
    on conflict (channel_id, customer_key) do nothing;
    update public.whatsapp_sales_conversations c set is_internal = true
    from (select distinct x.channel_id, x.key from jsonb_to_recordset(v_rows) as x(channel_id uuid, key text, internal boolean) where x.internal) i
    where c.channel_id = i.channel_id and c.customer_key = i.key and not c.is_internal;

    with src as (
      select distinct on (x.channel_id, x.message_id) x.*
      from jsonb_to_recordset(v_rows) as x(channel_id uuid, owner_profile_id uuid, key text, message_id text, direction text, source text,
        message_type text, body text, body_kind text, occurred_at timestamptz, internal boolean)
      order by x.channel_id, x.message_id, x.occurred_at
    ), ins as (
      insert into public.whatsapp_sales_messages
        (conversation_id, channel_id, owner_profile_id, message_id, direction, source, message_type, body, body_kind, occurred_at, backfilled)
      select c.id, d.channel_id, d.owner_profile_id, d.message_id, d.direction, d.source, d.message_type,
             d.body, d.body_kind, d.occurred_at, true
      from src d join public.whatsapp_sales_conversations c on c.channel_id = d.channel_id and c.customer_key = d.key
      on conflict (channel_id, message_id) do update set
        -- Refill only: stored without text, kind 'other', conversation internal. Existing text, occurred_at and direction are never changed.
        body = excluded.body, body_kind = excluded.body_kind
      where public.whatsapp_sales_messages.body is null and public.whatsapp_sales_messages.body_kind = 'other' and excluded.body is not null
        and (select cc.is_internal from public.whatsapp_sales_conversations cc where cc.id = public.whatsapp_sales_messages.conversation_id)
      returning conversation_id, (xmax = 0) as fresh
    )
    select count(*) filter (where fresh), count(*) filter (where not fresh), array_agg(distinct conversation_id) filter (where fresh)
      into v_inserted, v_refilled, v_conv_ids from ins;

    if v_inserted > 0 then
      update public.whatsapp_sales_conversations c set
        first_inbound_at = a.fi, last_inbound_at = a.li, last_outbound_at = a.lo, inbound_count = a.ic, outbound_count = a.oc, updated_at = now()
      from (select m.conversation_id,
                   min(m.occurred_at) filter (where m.direction = 'inbound') as fi, max(m.occurred_at) filter (where m.direction = 'inbound') as li,
                   max(m.occurred_at) filter (where m.direction = 'outbound') as lo,
                   count(*) filter (where m.direction = 'inbound') as ic, count(*) filter (where m.direction = 'outbound') as oc
            from public.whatsapp_sales_messages m where m.conversation_id = any(v_conv_ids) group by m.conversation_id) a
      where c.id = a.conversation_id;
      -- Link an EXISTING active lead by canonical phone; never create one. Internal phones are never linked.
      update public.whatsapp_sales_conversations c set lead_id = (
        select l.id from public.leads l where l.archived = false and public.wa_phone_key(l.phone) = c.customer_key
        order by l.created_at asc nulls last, l.id asc limit 1)
      where c.id = any(v_conv_ids) and not c.is_internal
        and (c.lead_id is null or not exists (select 1 from public.leads l2 where l2.id = c.lead_id and l2.archived = false));
    end if;
    return jsonb_build_object('inserted', v_inserted, 'duplicate', v_valid - v_inserted - v_refilled, 'refilled', v_refilled, 'rejected', v_rejected);
  end;
end
$fn$;

revoke all on function public.record_whatsapp_sales_history(jsonb) from public, anon, authenticated;
grant execute on function public.record_whatsapp_sales_history(jsonb) to service_role;

comment on function public.record_whatsapp_sales_history(jsonb) is
  'One-time history sync of a salesperson number (purpose sales): batch of at most 500, stored with backfilled = true in the sales tables only; a live row is never changed; staff phones keep no text; links an existing lead only. Idempotent per (channel, message id). Service role only.';


-- ---------------------------------------------------------------------------
-- Manual undo (not executed): re-apply the two function bodies of 20261229100000_whatsapp_sales_channels.sql (CREATE OR
-- REPLACE with the same signatures). Text already stored for internal phones stays; clear it by hand only if the owner asks.
-- ---------------------------------------------------------------------------
