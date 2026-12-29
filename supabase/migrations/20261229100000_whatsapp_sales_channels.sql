-- NO_ROLLBACK: additive only (one widened check constraint on whatsapp_pilot_channels, two new tables, one view, one new routine); no existing row, policy, grant or routine changes. Manual undo is described at the end of the file.
-- ============================================================================
-- Salesperson WhatsApp numbers (purpose 'sales') are monitored in their OWN tables.
-- ============================================================================
-- A salesperson's company WhatsApp Business number is onboarded by coexistence like the intake number. Their chats must be
-- stored and linked to an existing lead, and must NEVER: create a lead, notify dispatch, queue a Meta conversion event, feed
-- the intake follow-up monitor, or be merged with the same customer's conversation on the intake number.
--
-- Design: none of the intake tables (whatsapp_conversations, whatsapp_message_events, whatsapp_capi_events,
-- whatsapp_pilot_events) is written for a sales channel, so every existing reader (auto-reply, reception alert, CAPI sender,
-- follow-up monitor, reports) can never see a sales row. The one writer is record_whatsapp_sales_message(). It never touches
-- public.leads except to read it. Readable only by active admin / boss.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1 - Channel purpose 'sales'. No code distinguished the purposes before this change; 'intake' and 'follow_up' keep behaving
--     as intake (the webhook treats them alike), 'sales' is routed to the tables below. Any other value stays refused.
-- ---------------------------------------------------------------------------
alter table public.whatsapp_pilot_channels drop constraint if exists whatsapp_pilot_channels_purpose_check;
alter table public.whatsapp_pilot_channels add constraint whatsapp_pilot_channels_purpose_check
  check (purpose in ('intake', 'follow_up', 'sales'));

-- ---------------------------------------------------------------------------
-- 2 - Conversations: one per (sales channel, customer phone). The same customer on the intake number and on a sales number
--     is two rows in two different tables.
-- ---------------------------------------------------------------------------
create table if not exists public.whatsapp_sales_conversations (
  id uuid primary key default gen_random_uuid(),
  channel_id uuid not null references public.whatsapp_pilot_channels(id),
  owner_profile_id uuid not null references public.profiles(id),
  customer_key text not null check (customer_key ~ '^[0-9]{7,15}$'),
  lead_id uuid references public.leads(id) on delete set null,
  is_internal boolean not null default false,
  first_inbound_at timestamptz,
  last_inbound_at timestamptz,
  last_outbound_at timestamptz,
  inbound_count integer not null default 0 check (inbound_count >= 0),
  outbound_count integer not null default 0 check (outbound_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (channel_id, customer_key)
);
create index if not exists idx_whatsapp_sales_conversations_owner on public.whatsapp_sales_conversations (owner_profile_id, last_inbound_at desc);
create index if not exists idx_whatsapp_sales_conversations_lead on public.whatsapp_sales_conversations (lead_id) where lead_id is not null;

create table if not exists public.whatsapp_sales_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.whatsapp_sales_conversations(id) on delete cascade,
  channel_id uuid not null references public.whatsapp_pilot_channels(id),
  owner_profile_id uuid not null references public.profiles(id),
  message_id text not null check (char_length(message_id) between 1 and 256),
  direction text not null check (direction in ('inbound', 'outbound')),
  source text not null check (source in ('messages', 'smb_message_echoes')),
  message_type text not null check (message_type ~ '^[a-z_]{1,40}$'),
  -- Text of text / button / list messages only; never for media, and never for an internal (staff) phone.
  body text check (body is null or char_length(body) <= 4096),
  body_kind text not null default 'other' check (body_kind in ('text', 'media', 'other')),
  occurred_at timestamptz not null,
  -- true for a message that came from the one-time coexistence history sync; a live delivery of the same message turns it false.
  backfilled boolean not null default false,
  created_at timestamptz not null default now(),
  constraint whatsapp_sales_messages_direction_source check (
    (direction = 'inbound' and source = 'messages') or (direction = 'outbound' and source = 'smb_message_echoes')),
  unique (channel_id, message_id)
);
create index if not exists idx_whatsapp_sales_messages_conversation on public.whatsapp_sales_messages (conversation_id, occurred_at);

-- ---------------------------------------------------------------------------
-- 3 - Privileges and row-level security. No client write path at all. Reads: active admin / boss only, so a salesperson
--     cannot read another salesperson's chats (nor their own through the database).
-- ---------------------------------------------------------------------------
alter table public.whatsapp_sales_conversations enable row level security;
alter table public.whatsapp_sales_messages enable row level security;
revoke all on table public.whatsapp_sales_conversations, public.whatsapp_sales_messages from public, anon, authenticated, service_role;
grant select on public.whatsapp_sales_conversations, public.whatsapp_sales_messages to authenticated, service_role;

drop policy if exists whatsapp_sales_conversations_select_admin_boss on public.whatsapp_sales_conversations;
create policy whatsapp_sales_conversations_select_admin_boss on public.whatsapp_sales_conversations for select to authenticated
  using ((select public.session_token_is_current())
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_active is true and p.role in ('admin', 'boss')));
drop policy if exists whatsapp_sales_messages_select_admin_boss on public.whatsapp_sales_messages;
create policy whatsapp_sales_messages_select_admin_boss on public.whatsapp_sales_messages for select to authenticated
  using ((select public.session_token_is_current())
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_active is true and p.role in ('admin', 'boss')));

drop trigger if exists trg_require_current_session on public.whatsapp_sales_conversations;
create trigger trg_require_current_session before insert or update or delete on public.whatsapp_sales_conversations
  for each statement execute function public.require_current_session();
drop trigger if exists trg_require_current_session on public.whatsapp_sales_messages;
create trigger trg_require_current_session before insert or update or delete on public.whatsapp_sales_messages
  for each statement execute function public.require_current_session();

-- ---------------------------------------------------------------------------
-- 4 - The one writer. p_event keys: channel_id, waba_id, phone_number_id, customer_phone, direction, source, message_id,
-- message_type, occurred_at, body, body_kind, internal (boolean, set by the server from the staff-number lists).
-- Returns {duplicate, rejected, linked, internal}. Reads leads, never writes them; touches no intake table.
-- ---------------------------------------------------------------------------
create or replace function public.record_whatsapp_sales_message(p_event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '20s'
as $fn$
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

    -- Staff or personal chats: the server list says so, and so does any phone on an OS profile (checked again here).
    v_internal := coalesce(p_event->>'internal', 'false') = 'true'
      or exists (select 1 from public.profiles p where p.phone is not null and public.wa_phone_key(p.phone) = v_key);
    v_body := case when v_internal or p_event->>'body_kind' is distinct from 'text' then null
                   else nullif(left(coalesce(p_event->>'body', ''), 4096), '') end;
    v_kind := case when v_internal then 'other'
                   when p_event->>'body_kind' in ('text', 'media', 'other') then p_event->>'body_kind' else 'other' end;
    if v_body is null and v_kind = 'text' and not v_internal then v_kind := 'other'; end if;

    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('wa-sales:' || v_channel.id::text || ':' || v_key, 0));

    insert into public.whatsapp_sales_conversations (channel_id, owner_profile_id, customer_key, is_internal)
    values (v_channel.id, v_channel.owner_profile_id, v_key, v_internal)
    on conflict (channel_id, customer_key) do nothing;
    select * into v_conv from public.whatsapp_sales_conversations where channel_id = v_channel.id and customer_key = v_key for update;

    insert into public.whatsapp_sales_messages
      (conversation_id, channel_id, owner_profile_id, message_id, direction, source, message_type, body, body_kind, occurred_at)
    values (v_conv.id, v_channel.id, v_channel.owner_profile_id, v_message, v_direction, v_source, v_type, v_body, v_kind, v_at)
    on conflict (channel_id, message_id) do update set backfilled = false where public.whatsapp_sales_messages.backfilled;
    -- A new row, or a history copy promoted to live (no second row). Anything else is a replay.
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

-- ---------------------------------------------------------------------------
-- 4b - History writer (one-time coexistence history sync of a sales number). Batch of at most 500 events with the live
-- writer's keys, except channel_id: the channel is found by waba_id + phone_number_id and must be an enabled sales channel.
-- Rows are stored with backfilled = true. A live row always wins: an existing message is never changed here. Staff phones
-- keep no text and are not linked; only an EXISTING lead is linked. Per-customer locks are the live writer's, taken in one
-- fixed (lock id) order, so parallel deliveries cannot deadlock. Counts and times are recomputed once per conversation.
-- Invalid entries are counted, not fatal. Returns {inserted, duplicate, rejected}. Touches no intake table, no lead row.
-- ---------------------------------------------------------------------------
create or replace function public.record_whatsapp_sales_history(p_events jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
set lock_timeout = '5s'
set statement_timeout = '60s'
as $fn$
begin
  perform public.assert_current_session_at_entry();
  declare
    e jsonb;
    r record;
    v_rows jsonb := '[]'::jsonb;
    v_rejected integer := 0;
    v_inserted integer := 0;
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
        v_kind := case when v_internal then 'other' when e->>'body_kind' in ('text', 'media', 'other') then e->>'body_kind' else 'other' end;
        v_body := case when v_internal or v_kind <> 'text' then null else nullif(left(coalesce(e->>'body', ''), 4096), '') end;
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
      return jsonb_build_object('inserted', 0, 'duplicate', 0, 'rejected', v_rejected);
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
             case when c.is_internal then null else d.body end, case when c.is_internal then 'other' else d.body_kind end, d.occurred_at, true
      from src d join public.whatsapp_sales_conversations c on c.channel_id = d.channel_id and c.customer_key = d.key
      on conflict (channel_id, message_id) do nothing
      returning conversation_id
    )
    select count(*), array_agg(distinct conversation_id) into v_inserted, v_conv_ids from ins;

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
    return jsonb_build_object('inserted', v_inserted, 'duplicate', v_valid - v_inserted, 'rejected', v_rejected);
  end;
end
$fn$;

revoke all on function public.record_whatsapp_sales_history(jsonb) from public, anon, authenticated;
grant execute on function public.record_whatsapp_sales_history(jsonb) to service_role;

comment on function public.record_whatsapp_sales_history(jsonb) is
  'One-time history sync of a salesperson number (purpose sales): batch of at most 500, stored with backfilled = true in the sales tables only; a live row is never changed; staff phones keep no text; links an existing lead only. Idempotent per (channel, message id). Service role only.';

-- ---------------------------------------------------------------------------
-- 5 - Waiting view: per salesperson, the conversations whose last message is inbound, and how long the customer has waited.
--     security_invoker, so the admin / boss policy above applies to whoever queries it. last_inbound_from_history tells an old
--     (history sync) conversation from a new one. Example per-person summary:
--       select owner_profile_id, count(*), max(waiting_seconds) from public.whatsapp_sales_waiting group by 1;
-- ---------------------------------------------------------------------------
create or replace view public.whatsapp_sales_waiting with (security_invoker = true) as
select c.owner_profile_id, c.id as conversation_id, c.channel_id, c.customer_key, c.lead_id,
       c.last_inbound_at, c.last_outbound_at,
       greatest(0, floor(extract(epoch from (now() - c.last_inbound_at))))::bigint as waiting_seconds,
       coalesce(li.backfilled, false) as last_inbound_from_history
from public.whatsapp_sales_conversations c
left join lateral (select m.backfilled from public.whatsapp_sales_messages m
  where m.conversation_id = c.id and m.direction = 'inbound' order by m.occurred_at desc, m.created_at desc limit 1) li on true
where not c.is_internal and c.last_inbound_at is not null
  and (c.last_outbound_at is null or c.last_inbound_at > c.last_outbound_at);
revoke all on public.whatsapp_sales_waiting from public, anon, authenticated, service_role;
grant select on public.whatsapp_sales_waiting to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Manual undo (not executed), in this order: remove view whatsapp_sales_waiting; remove function
-- record_whatsapp_sales_message(jsonb) and record_whatsapp_sales_history(jsonb); remove tables whatsapp_sales_messages, whatsapp_sales_conversations (metadata and
-- chat text of sales numbers only); remove any whatsapp_pilot_channels row with purpose 'sales' (or set it enabled = false)
-- BEFORE restoring the old purpose check (purpose in ('intake', 'follow_up')). Prefer turning the channel off
-- (enabled = false) or WHATSAPP_SALES_CHANNELS_ENABLED=false; the intake tables are never written by this feature.
-- ---------------------------------------------------------------------------
