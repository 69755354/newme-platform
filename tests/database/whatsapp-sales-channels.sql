-- Salesperson WhatsApp numbers: database behaviour test, local PostgreSQL only, never production.
--   PGDATABASE=<replayed database> psql -v ON_ERROR_STOP=1 -q -f tests/database/whatsapp-sales-channels.sql
-- Runs in one transaction that is rolled back. Every phone, id and text below is invented. The replay floor already holds the
-- accounts used here (admin aaaa..., boss bbbb..., operator 0a0a..., finance ffff..., sales eeee... and cccc...).
begin;
alter table public.leads add column if not exists archived boolean not null default false;
alter table public.leads drop constraint if exists leads_lead_status_check;
alter table public.leads drop constraint if exists leads_source_check;

create or replace function pg_temp.expect(p_ok boolean, p_name text) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'SALESWA ASSERT_FAIL %', p_name; end if;
  raise notice 'SALESWA ASSERT_OK %', p_name;
end $$;
create or replace function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;

-- the file can be applied a second time without error
\ir ../../supabase/migrations/20261229100000_whatsapp_sales_channels.sql
\ir ../../supabase/migrations/20261229100000_whatsapp_sales_channels.sql
-- S56: internal phones keep their text (replaces both writers in place; applying it twice changes nothing)
\ir ../../supabase/migrations/20261229200000_whatsapp_sales_internal_text.sql
\ir ../../supabase/migrations/20261229200000_whatsapp_sales_internal_text.sql

-- fixtures: one intake channel, two sales channels (owners eeee and cccc), one disabled sales channel
insert into public.whatsapp_pilot_channels (id, label, purpose, owner_profile_id, waba_id, phone_number_id, business_phone, enabled, accept_since) values
  ('5a000000-0000-4000-8000-000000000001', 'Intake test',  'intake', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '911111111', '900000001', '15550000001', true,  '2026-01-01'),
  ('5a000000-0000-4000-8000-000000000002', 'Sales A test', 'sales',  'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '922222222', '900000002', '15550000002', true,  '2026-01-01'),
  ('5a000000-0000-4000-8000-000000000003', 'Sales B test', 'sales',  'cccccccc-cccc-cccc-cccc-cccccccccccc', '911111111', '900000003', '15550000003', true,  '2026-01-01'),
  ('5a000000-0000-4000-8000-000000000004', 'Sales off',    'sales',  'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '933333333', '900000004', '15550000004', false, '2026-01-01');
select pg_temp.expect(pg_temp.sqlstate_of($q$update public.whatsapp_pilot_channels set purpose = 'marketing' where id = '5a000000-0000-4000-8000-000000000001'$q$) = '23514', 'unknown-purpose-still-refused');

insert into public.leads (id, source, customer_name, phone, assigned_to, created_at) values
  ('5a100000-0000-4000-8000-000000000001', 'website', 'Existing Customer', '+971500000001', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '2026-12-01T08:00:00Z'),
  ('5a100000-0000-4000-8000-000000000002', 'website', 'Archived Customer', '+971500000003', null, '2026-12-01T08:00:00Z');
update public.leads set archived = true where id = '5a100000-0000-4000-8000-000000000002';
-- a staff member with a phone on the OS profile
update public.profiles set phone = '+971 50 000 0099' where id = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

create or replace function pg_temp.ev(p_chan text, p_waba text, p_phone_id text, p_msg text, p_dir text, p_at text, p_cust text default '971500000001',
  p_body text default 'hello', p_kind text default 'text', p_type text default 'text', p_internal boolean default false) returns jsonb language sql as $$
  select jsonb_build_object('channel_id', p_chan, 'waba_id', p_waba, 'phone_number_id', p_phone_id, 'customer_phone', p_cust, 'direction', p_dir,
    'source', case when p_dir = 'inbound' then 'messages' else 'smb_message_echoes' end, 'message_id', p_msg, 'message_type', p_type,
    'occurred_at', p_at, 'body', p_body, 'body_kind', p_kind, 'internal', p_internal)
$$;
create or replace function pg_temp.a(p_msg text, p_dir text, p_at text, p_cust text default '971500000001', p_body text default 'hello', p_kind text default 'text', p_internal boolean default false)
  returns jsonb language sql as $$ select pg_temp.ev('5a000000-0000-4000-8000-000000000002', '922222222', '900000002', p_msg, p_dir, p_at, p_cust, p_body, p_kind, 'text', p_internal) $$;
create or replace function pg_temp.b(p_msg text, p_dir text, p_at text, p_cust text default '971500000001', p_body text default 'hello')
  returns jsonb language sql as $$ select pg_temp.ev('5a000000-0000-4000-8000-000000000003', '911111111', '900000003', p_msg, p_dir, p_at, p_cust, p_body) $$;

select count(*) as leads_before from public.leads \gset
select count(*) as conv_before from public.whatsapp_conversations \gset
select count(*) as msg_before from public.whatsapp_message_events \gset
select count(*) as capi_before from public.whatsapp_capi_events \gset
select count(*) as pilot_before from public.whatsapp_pilot_events \gset
select count(*) as notif_before from public.notifications \gset

-- 1. a customer message links the existing lead; nothing else changes
select public.record_whatsapp_sales_message(pg_temp.a('m1', 'inbound', '2026-12-29T08:00:00Z', p_body => 'price please')) as r1 \gset
select pg_temp.expect((:'r1'::jsonb->>'duplicate')::boolean = false and (:'r1'::jsonb->>'linked')::boolean and not (:'r1'::jsonb->>'rejected')::boolean, 'inbound-recorded-and-linked');
select pg_temp.expect((select lead_id = '5a100000-0000-4000-8000-000000000001' and owner_profile_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee' and inbound_count = 1 and outbound_count = 0
  and last_inbound_at = '2026-12-29T08:00:00Z' and last_outbound_at is null from public.whatsapp_sales_conversations where customer_key = '971500000001' and channel_id = '5a000000-0000-4000-8000-000000000002'), 'conversation-fields');
select pg_temp.expect((select body = 'price please' and body_kind = 'text' and direction = 'inbound' and source = 'messages' and owner_profile_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
  and channel_id = '5a000000-0000-4000-8000-000000000002' from public.whatsapp_sales_messages where message_id = 'm1'), 'message-fields-with-owner-and-channel');

-- 2. replay: idempotent, nothing doubles
select public.record_whatsapp_sales_message(pg_temp.a('m1', 'inbound', '2026-12-29T08:00:00Z', p_body => 'price please')) as r2 \gset
select pg_temp.expect((:'r2'::jsonb->>'duplicate')::boolean, 'replay-is-duplicate');
select pg_temp.expect((select count(*) = 1 from public.whatsapp_sales_messages where message_id = 'm1') and (select inbound_count = 1 from public.whatsapp_sales_conversations where customer_key = '971500000001' and channel_id = '5a000000-0000-4000-8000-000000000002'), 'replay-stores-once');

-- 3. the waiting view: last message inbound => waiting; a phone reply (echo) clears it; same second counts as answered
select pg_temp.expect((select count(*) = 1 and bool_and(owner_profile_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee') and bool_and(waiting_seconds > 0) from public.whatsapp_sales_waiting), 'waiting-view-lists-unanswered');
select public.record_whatsapp_sales_message(pg_temp.a('m2', 'outbound', '2026-12-29T08:10:00Z', p_body => 'sure, sending it'));
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_waiting), 'reply-clears-waiting');
select public.record_whatsapp_sales_message(pg_temp.a('m3', 'inbound', '2026-12-29T08:20:00Z', p_body => 'thanks, and the colour?'));
select pg_temp.expect((select count(*) = 1 and bool_and(last_inbound_at = '2026-12-29T08:20:00Z') from public.whatsapp_sales_waiting), 'new-inbound-waits-again');
-- an out-of-order echo that predates the inbound does not clear it; one after it does
select public.record_whatsapp_sales_message(pg_temp.a('m0', 'outbound', '2026-12-29T07:00:00Z', p_body => 'earlier phone reply'));
select pg_temp.expect((select count(*) = 1 from public.whatsapp_sales_waiting), 'older-echo-does-not-clear');
select public.record_whatsapp_sales_message(pg_temp.a('m4', 'outbound', '2026-12-29T08:20:00Z', p_body => 'same second reply'));
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_waiting), 'same-second-reply-counts-as-answered');
select pg_temp.expect((select inbound_count = 2 and outbound_count = 3 and first_inbound_at = '2026-12-29T08:00:00Z' from public.whatsapp_sales_conversations
  where customer_key = '971500000001' and channel_id = '5a000000-0000-4000-8000-000000000002'), 'counts-recomputed-from-messages');

-- 4. the same customer on two sales numbers (and, below, the intake number) = separate conversations
select public.record_whatsapp_sales_message(pg_temp.b('b1', 'inbound', '2026-12-29T09:00:00Z', p_body => 'asking salesperson B'));
select pg_temp.expect((select count(*) = 2 and count(distinct channel_id) = 2 and count(distinct id) = 2 from public.whatsapp_sales_conversations where customer_key = '971500000001'), 'one-conversation-per-channel');
select pg_temp.expect((select count(*) = 1 from public.whatsapp_sales_waiting where owner_profile_id = 'cccccccc-cccc-cccc-cccc-cccccccccccc'), 'waiting-is-per-salesperson');
-- the same message id on another channel is a different message
select public.record_whatsapp_sales_message(pg_temp.b('m1', 'inbound', '2026-12-29T09:05:00Z', p_body => 'same id elsewhere'));
select pg_temp.expect((select count(*) = 2 from public.whatsapp_sales_messages where message_id = 'm1'), 'message-id-unique-per-channel');

-- 5. no lead is created for an unknown number; an archived lead is not linked
select public.record_whatsapp_sales_message(pg_temp.a('u1', 'inbound', '2026-12-29T09:10:00Z', p_cust => '971500000055', p_body => 'unknown number')) as r5 \gset
select pg_temp.expect(not (:'r5'::jsonb->>'linked')::boolean and (select lead_id is null from public.whatsapp_sales_conversations where customer_key = '971500000055'), 'unknown-number-not-linked');
select public.record_whatsapp_sales_message(pg_temp.a('u2', 'inbound', '2026-12-29T09:11:00Z', p_cust => '971500000003', p_body => 'archived lead number'));
select pg_temp.expect((select lead_id is null from public.whatsapp_sales_conversations where customer_key = '971500000003'), 'archived-lead-not-linked');
-- a lead that appears later is linked by the next message
insert into public.leads (id, source, customer_name, phone, created_at) values ('5a100000-0000-4000-8000-000000000009', 'website', 'Later Lead', '+971500000055', '2026-12-29T09:20:00Z');
select public.record_whatsapp_sales_message(pg_temp.a('u3', 'inbound', '2026-12-29T09:30:00Z', p_cust => '971500000055', p_body => 'again'));
select pg_temp.expect((select lead_id = '5a100000-0000-4000-8000-000000000009' from public.whatsapp_sales_conversations where customer_key = '971500000055'), 'later-lead-linked-by-phone');

-- 6. staff phones: text kept (company records), conversation flagged, never linked, never in the waiting view
select public.record_whatsapp_sales_message(pg_temp.a('s1', 'inbound', '2026-12-29T09:40:00Z', p_cust => '971500000099', p_body => 'staff private words')) as r6 \gset
select pg_temp.expect((:'r6'::jsonb->>'internal')::boolean, 'profile-phone-is-internal-even-without-the-flag');
select public.record_whatsapp_sales_message(pg_temp.a('s2', 'inbound', '2026-12-29T09:41:00Z', p_cust => '971500000088', p_body => 'listed private words', p_internal => true));
select pg_temp.expect((select count(*) = 2 and bool_and(body_kind = 'text') and bool_or(body = 'staff private words') and bool_or(body = 'listed private words') from public.whatsapp_sales_messages where message_id in ('s1', 's2')), 'internal-messages-keep-their-text');
select pg_temp.expect((select count(*) = 2 and bool_and(is_internal) and bool_and(lead_id is null) from public.whatsapp_sales_conversations where customer_key in ('971500000099', '971500000088')), 'internal-conversations-flagged-and-unlinked');
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_waiting where customer_key in ('971500000099', '971500000088')), 'internal-never-waiting');
select pg_temp.expect(not exists (select 1 from public.whatsapp_sales_messages m join public.whatsapp_sales_conversations c on c.id = m.conversation_id where m.body like '%private words%' and not c.is_internal), 'staff-text-only-in-internal-conversations');

-- 7. media keeps a marker only; a text body is capped
select public.record_whatsapp_sales_message(pg_temp.a('img1', 'inbound', '2026-12-29T09:50:00Z', p_body => 'SECRET CAPTION', p_kind => 'media'));
select pg_temp.expect((select body is null and body_kind = 'media' from public.whatsapp_sales_messages where message_id = 'img1'), 'media-marker-only');
select public.record_whatsapp_sales_message(pg_temp.a('long1', 'inbound', '2026-12-29T09:51:00Z', p_body => repeat('x', 6000)));
select pg_temp.expect((select char_length(body) = 4096 from public.whatsapp_sales_messages where message_id = 'long1'), 'body-capped');

-- 8. channel checks: intake, disabled, wrong ids and a customer equal to the channel's own number are refused without a write
select public.record_whatsapp_sales_message(pg_temp.ev('5a000000-0000-4000-8000-000000000001', '911111111', '900000001', 'x1', 'inbound', '2026-12-29T09:55:00Z')) as r8a \gset
select public.record_whatsapp_sales_message(pg_temp.ev('5a000000-0000-4000-8000-000000000004', '933333333', '900000004', 'x2', 'inbound', '2026-12-29T09:55:00Z')) as r8b \gset
select public.record_whatsapp_sales_message(pg_temp.ev('5a000000-0000-4000-8000-000000000002', '911111111', '900000002', 'x3', 'inbound', '2026-12-29T09:55:00Z')) as r8c \gset
select public.record_whatsapp_sales_message(pg_temp.a('x4', 'inbound', '2026-12-29T09:55:00Z', p_cust => '15550000002')) as r8d \gset
select pg_temp.expect((:'r8a'::jsonb->>'rejected')::boolean and (:'r8b'::jsonb->>'rejected')::boolean and (:'r8c'::jsonb->>'rejected')::boolean and (:'r8d'::jsonb->>'rejected')::boolean, 'wrong-channels-refused');
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_messages where message_id in ('x1', 'x2', 'x3', 'x4')), 'refused-writes-store-nothing');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_message('{"message_id":"broken"}'::jsonb)$q$) = '22023', 'invalid-event-raises');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_message(jsonb_build_object('channel_id','5a000000-0000-4000-8000-000000000002','waba_id','922222222','phone_number_id','900000002','customer_phone','971500000001','message_id','n1','occurred_at','2026-12-29T09:55:00Z'))$q$) = '22023', 'missing-direction-raises');

-- 8b. history writer (backfilled rows)
insert into public.leads (id, source, customer_name, phone, created_at) values ('5a100000-0000-4000-8000-000000000011', 'website', 'History Lead', '+971500000201', '2026-05-01T08:00:00Z');
create or replace function pg_temp.h(p_msg text, p_dir text, p_at text, p_cust text default '971500000201', p_body text default 'old words', p_kind text default 'text',
  p_waba text default '922222222', p_phone_id text default '900000002', p_internal boolean default false) returns jsonb language sql as $$
  select jsonb_build_object('waba_id', p_waba, 'phone_number_id', p_phone_id, 'customer_phone', p_cust, 'direction', p_dir, 'message_id', p_msg,
    'message_type', case when p_kind = 'media' then 'image' else 'text' end, 'occurred_at', p_at, 'body', p_body, 'body_kind', p_kind, 'internal', p_internal)
$$;
select public.record_whatsapp_sales_history(jsonb_build_array(
  pg_temp.h('h1', 'inbound',  '2026-06-01T08:00:00Z'),
  pg_temp.h('h2', 'outbound', '2026-06-01T08:05:00Z', p_body => 'old reply'),
  pg_temp.h('h3', 'inbound',  '2026-06-01T08:06:00Z', p_body => 'SECRET CAPTION', p_kind => 'media'),
  jsonb_build_object('message_id', 'broken'),
  pg_temp.h('h9', 'inbound',  '2026-06-01T08:07:00Z', p_waba => '999999999'),
  pg_temp.h('h8', 'inbound',  '2999-01-01T00:00:00Z'),
  to_jsonb('not an object'::text)
)) as hr1 \gset
select pg_temp.expect((:'hr1'::jsonb->>'inserted')::int = 3 and (:'hr1'::jsonb->>'duplicate')::int = 0 and (:'hr1'::jsonb->>'rejected')::int = 4, 'history-three-stored-four-rejected-none-fatal');
select pg_temp.expect((select bool_and(backfilled) and count(*) = 3 from public.whatsapp_sales_messages where message_id in ('h1', 'h2', 'h3')), 'history-rows-marked-backfilled');
select pg_temp.expect((select body = 'old words' and direction = 'inbound' and source = 'messages' and occurred_at = '2026-06-01T08:00:00Z' and owner_profile_id = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee' from public.whatsapp_sales_messages where message_id = 'h1'), 'history-message-fields');
select pg_temp.expect((select body is null and body_kind = 'media' from public.whatsapp_sales_messages where message_id = 'h3'), 'history-media-marker-only');
select pg_temp.expect((select lead_id = '5a100000-0000-4000-8000-000000000011' and inbound_count = 2 and outbound_count = 1 and first_inbound_at = '2026-06-01T08:00:00Z'
  and last_inbound_at = '2026-06-01T08:06:00Z' and last_outbound_at = '2026-06-01T08:05:00Z' from public.whatsapp_sales_conversations where customer_key = '971500000201' and channel_id = '5a000000-0000-4000-8000-000000000002'), 'history-links-existing-lead-and-recomputes-once');
select pg_temp.expect((select count(*) = 1 and bool_and(last_inbound_from_history) from public.whatsapp_sales_waiting where customer_key = '971500000201'), 'waiting-view-marks-history-conversation');
-- replay
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('h1', 'inbound', '2026-06-01T08:00:00Z'), pg_temp.h('h2', 'outbound', '2026-06-01T08:05:00Z'), pg_temp.h('h3', 'inbound', '2026-06-01T08:06:00Z', p_kind => 'media'))) as hr2 \gset
select pg_temp.expect((:'hr2'::jsonb->>'inserted')::int = 0 and (:'hr2'::jsonb->>'duplicate')::int = 3 and (select count(*) = 3 from public.whatsapp_sales_messages where message_id in ('h1', 'h2', 'h3')), 'history-replay-is-idempotent');
-- the same message twice in one batch is one row
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('d1', 'inbound', '2026-06-02T08:00:00Z'), pg_temp.h('d1', 'inbound', '2026-06-02T08:00:00Z'))) as hr3 \gset
select pg_temp.expect((:'hr3'::jsonb->>'inserted')::int = 1 and (:'hr3'::jsonb->>'duplicate')::int = 1, 'duplicate-inside-one-batch');
-- history first, live later: promoted, never duplicated
select public.record_whatsapp_sales_message(pg_temp.a('h1', 'inbound', '2026-06-01T08:00:00Z', p_cust => '971500000201', p_body => 'old words')) as lr1 \gset
select pg_temp.expect(not (:'lr1'::jsonb->>'duplicate')::boolean and (select count(*) = 1 and bool_and(not backfilled) from public.whatsapp_sales_messages where message_id = 'h1' and channel_id = '5a000000-0000-4000-8000-000000000002'), 'live-after-history-promotes-without-duplicate');
select public.record_whatsapp_sales_message(pg_temp.a('h1', 'inbound', '2026-06-01T08:00:00Z', p_cust => '971500000201', p_body => 'old words')) as lr2 \gset
select pg_temp.expect((:'lr2'::jsonb->>'duplicate')::boolean, 'second-live-delivery-is-duplicate');
-- live first, history later: the live row wins and is not changed
select public.record_whatsapp_sales_message(pg_temp.a('lv1', 'inbound', '2026-06-03T08:00:00Z', p_cust => '971500000201', p_body => 'live words'));
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('lv1', 'inbound', '2026-06-03T08:00:00Z', p_body => 'history copy words'))) as hr4 \gset
select pg_temp.expect((:'hr4'::jsonb->>'inserted')::int = 0 and (:'hr4'::jsonb->>'duplicate')::int = 1
  and (select count(*) = 1 and bool_and(body = 'live words' and not backfilled) from public.whatsapp_sales_messages where message_id = 'lv1'), 'history-after-live-changes-nothing');
-- the last inbound is now live: the view says so
select pg_temp.expect((select count(*) = 1 and bool_and(not last_inbound_from_history) from public.whatsapp_sales_waiting where customer_key = '971500000201'), 'waiting-view-live-inbound-not-history');
-- staff phones in history: text kept, not linked, flagged
select public.record_whatsapp_sales_history(jsonb_build_array(
  pg_temp.h('hs1', 'inbound', '2026-06-01T09:00:00Z', p_cust => '971500000099', p_body => 'staff history words'),
  pg_temp.h('hs2', 'inbound', '2026-06-01T09:01:00Z', p_cust => '971500000088', p_body => 'listed staff words', p_internal => true))) as hr5 \gset
select pg_temp.expect((:'hr5'::jsonb->>'inserted')::int = 2 and (select count(*) = 2 and bool_and(body_kind = 'text') and bool_or(body = 'staff history words') from public.whatsapp_sales_messages where message_id in ('hs1', 'hs2'))
  and (select bool_and(is_internal) and bool_and(lead_id is null) from public.whatsapp_sales_conversations where customer_key in ('971500000099', '971500000088')), 'history-staff-text-kept-no-link');
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_waiting where customer_key in ('971500000099', '971500000088')), 'internal-history-never-waiting');
-- unknown number: stored, never a lead; archived lead not linked
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('hu1', 'inbound', '2026-06-01T10:00:00Z', p_cust => '971500000301'), pg_temp.h('hu2', 'inbound', '2026-06-01T10:01:00Z', p_cust => '971500000003')));
select pg_temp.expect((select count(*) = 2 and bool_and(lead_id is null) from public.whatsapp_sales_conversations where customer_key in ('971500000301', '971500000003') and channel_id = '5a000000-0000-4000-8000-000000000002'), 'history-unknown-or-archived-not-linked');
-- intake channel, disabled channel and wrong ids are refused; batch limits
select public.record_whatsapp_sales_history(jsonb_build_array(
  pg_temp.h('hx1', 'inbound', '2026-06-01T10:00:00Z', p_waba => '911111111', p_phone_id => '900000001'),
  pg_temp.h('hx2', 'inbound', '2026-06-01T10:00:00Z', p_waba => '933333333', p_phone_id => '900000004'),
  pg_temp.h('hx3', 'inbound', '2026-06-01T10:00:00Z', p_cust => '15550000002'))) as hr6 \gset
select pg_temp.expect((:'hr6'::jsonb->>'inserted')::int = 0 and (:'hr6'::jsonb->>'rejected')::int = 3 and not exists (select 1 from public.whatsapp_sales_messages where message_id like 'hx%'), 'history-wrong-channels-refused');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_history((select jsonb_agg(jsonb_build_object('message_id', g)) from generate_series(1, 501) g))$q$) = '22023', 'history-batch-over-500-refused');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_history('{"a":1}'::jsonb)$q$) = '22023', 'history-non-array-refused');
select pg_temp.expect((public.record_whatsapp_sales_history('[]'::jsonb)->>'inserted')::int = 0, 'history-empty-batch-ok');
-- the same customer's history on a second sales number is a separate conversation
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('hb1', 'inbound', '2026-06-01T08:00:00Z', p_waba => '911111111', p_phone_id => '900000003')));
select pg_temp.expect((select count(distinct id) = 2 from public.whatsapp_sales_conversations where customer_key = '971500000201'), 'history-separate-conversation-per-channel');
-- the writers' text: lock order and the one-recompute shape are part of the definition
select pg_temp.expect((select p.prosrc like '%hashtextextended%' and p.prosrc like '%order by 1%' and p.prosrc like '%any(v_conv_ids)%' from pg_proc p where p.oid = to_regprocedure('public.record_whatsapp_sales_history(jsonb)')), 'history-writer-locks-in-fixed-order-and-recomputes-per-conversation');

-- 8c. refill: a message stored WITHOUT text because it was internal (stored before S56) gets its text on a repeat, and only then
select id as int_conv from public.whatsapp_sales_conversations where customer_key = '971500000099' and channel_id = '5a000000-0000-4000-8000-000000000002' \gset
select id as ext_conv from public.whatsapp_sales_conversations where customer_key = '971500000201' and channel_id = '5a000000-0000-4000-8000-000000000002' \gset
insert into public.whatsapp_sales_messages (conversation_id, channel_id, owner_profile_id, message_id, direction, source, message_type, body, body_kind, occurred_at, backfilled) values
  (:'int_conv', '5a000000-0000-4000-8000-000000000002', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'old-int1', 'inbound',  'messages',           'text',  null,        'other', '2026-05-01T08:00:00Z', true),
  (:'int_conv', '5a000000-0000-4000-8000-000000000002', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'old-int2', 'outbound', 'smb_message_echoes', 'text',  null,        'other', '2026-05-01T08:01:00Z', false),
  (:'int_conv', '5a000000-0000-4000-8000-000000000002', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'old-int3', 'inbound',  'messages',           'text',  'kept text', 'text',  '2026-05-01T08:02:00Z', true),
  (:'int_conv', '5a000000-0000-4000-8000-000000000002', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'old-int4', 'inbound',  'messages',           'image', null,        'media', '2026-05-01T08:03:00Z', true),
  (:'ext_conv', '5a000000-0000-4000-8000-000000000002', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'old-ext1', 'inbound',  'messages',           'text',  null,        'other', '2026-05-01T08:04:00Z', true);
-- history refills the text-less internal row; direction and time given in the repeat are ignored
select public.record_whatsapp_sales_history(jsonb_build_array(
  pg_temp.h('old-int1', 'outbound', '2026-07-07T07:07:07Z', p_cust => '971500000099', p_body => 'refilled by history'),
  pg_temp.h('old-int3', 'inbound', '2026-05-01T08:02:00Z', p_cust => '971500000099', p_body => 'attempted overwrite'),
  pg_temp.h('old-int4', 'inbound', '2026-05-01T08:03:00Z', p_cust => '971500000099', p_body => 'caption must not land'),
  pg_temp.h('old-ext1', 'inbound', '2026-05-01T08:04:00Z', p_cust => '971500000201', p_body => 'not an internal conversation'))) as rf1 \gset
select pg_temp.expect((:'rf1'::jsonb->>'inserted')::int = 0 and (:'rf1'::jsonb->>'refilled')::int = 1 and (:'rf1'::jsonb->>'duplicate')::int = 3, 'refill-counts');
select pg_temp.expect((select body = 'refilled by history' and body_kind = 'text' and direction = 'inbound' and source = 'messages' and occurred_at = '2026-05-01T08:00:00Z' and backfilled
  from public.whatsapp_sales_messages where message_id = 'old-int1'), 'refill-fills-text-only-direction-and-time-unchanged');
select pg_temp.expect((select body = 'kept text' from public.whatsapp_sales_messages where message_id = 'old-int3'), 'existing-text-never-overwritten');
select pg_temp.expect((select body is null and body_kind = 'media' from public.whatsapp_sales_messages where message_id = 'old-int4'), 'media-row-not-refilled');
select pg_temp.expect((select body is null and body_kind = 'other' from public.whatsapp_sales_messages where message_id = 'old-ext1'), 'non-internal-conversation-never-refilled');
-- a second history repeat with other text changes nothing
select public.record_whatsapp_sales_history(jsonb_build_array(pg_temp.h('old-int1', 'inbound', '2026-05-01T08:00:00Z', p_cust => '971500000099', p_body => 'second text'))) as rf2 \gset
select pg_temp.expect((:'rf2'::jsonb->>'refilled')::int = 0 and (:'rf2'::jsonb->>'duplicate')::int = 1 and (select body = 'refilled by history' from public.whatsapp_sales_messages where message_id = 'old-int1'), 'refill-happens-once');
-- the live writer refills on a repeat too, and marks the row live
select public.record_whatsapp_sales_message(pg_temp.a('old-int2', 'inbound', '2026-08-08T08:08:08Z', p_cust => '971500000099', p_body => 'refilled by live repeat')) as rl1 \gset
select pg_temp.expect((select body = 'refilled by live repeat' and body_kind = 'text' and direction = 'outbound' and occurred_at = '2026-05-01T08:01:00Z' and not backfilled from public.whatsapp_sales_messages where message_id = 'old-int2'), 'live-repeat-refills-and-keeps-direction-and-time');
select public.record_whatsapp_sales_message(pg_temp.a('old-int2', 'inbound', '2026-08-08T08:08:08Z', p_cust => '971500000099', p_body => 'live overwrite attempt')) as rl2 \gset
select pg_temp.expect((:'rl2'::jsonb->>'duplicate')::boolean and (select body = 'refilled by live repeat' from public.whatsapp_sales_messages where message_id = 'old-int2'), 'live-repeat-never-overwrites-text');
select public.record_whatsapp_sales_message(pg_temp.a('old-ext1', 'inbound', '2026-05-01T08:04:00Z', p_cust => '971500000201', p_body => 'not internal')) as rl3 \gset
select pg_temp.expect((select body is null and body_kind = 'other' from public.whatsapp_sales_messages where message_id = 'old-ext1'), 'live-repeat-never-refills-a-non-internal-conversation');
-- refills create no lead link and nothing in the waiting view
select pg_temp.expect((select lead_id is null and is_internal from public.whatsapp_sales_conversations where id = :'int_conv'), 'refill-keeps-flag-and-no-lead');
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_waiting where customer_key = '971500000099'), 'internal-still-never-waiting-after-refill');

-- 9. the intake side is untouched: no lead, no intake conversation or message, no Meta event, no pilot event, no notification
select pg_temp.expect((select count(*) = :leads_before + 2 from public.leads), 'no-lead-created-by-the-writers');  -- +2 are the fixtures inserted in steps 5 and 8b
select pg_temp.expect((select count(*) = :conv_before from public.whatsapp_conversations), 'intake-conversations-untouched');
select pg_temp.expect((select count(*) = :msg_before from public.whatsapp_message_events), 'intake-messages-untouched');
select pg_temp.expect((select count(*) = :capi_before from public.whatsapp_capi_events), 'no-meta-event-queued');
select pg_temp.expect((select count(*) = :pilot_before from public.whatsapp_pilot_events), 'pilot-events-untouched');
select pg_temp.expect((select count(*) = :notif_before from public.notifications), 'no-notification-created');
select pg_temp.expect((select wa_first_inbound_at is null and wa_first_reply_at is null and ctwa_clid is null from public.leads where id = '5a100000-0000-4000-8000-000000000001'), 'lead-columns-untouched');

-- 10. row-level security: only admin and boss read; salespeople cannot read each other's chats (nor their own); no client writes
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_conversations) and (select count(*) = 0 from public.whatsapp_sales_messages) and (select count(*) = 0 from public.whatsapp_sales_waiting), 'sales-owner-reads-nothing');
select pg_temp.expect(pg_temp.sqlstate_of($q$insert into public.whatsapp_sales_messages (conversation_id, channel_id, owner_profile_id, message_id, direction, source, message_type, occurred_at) select id, channel_id, owner_profile_id, 'forged', 'inbound', 'messages', 'text', now() from public.whatsapp_sales_conversations limit 1$q$) = '42501', 'client-cannot-insert');
select pg_temp.expect(pg_temp.sqlstate_of($q$update public.whatsapp_sales_messages set body = 'x'$q$) = '42501', 'client-cannot-update');
select pg_temp.expect(pg_temp.sqlstate_of($q$delete from public.whatsapp_sales_conversations$q$) = '42501', 'client-cannot-delete');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_message('{}'::jsonb)$q$) = '42501', 'client-cannot-call-the-writer');
select pg_temp.expect(pg_temp.sqlstate_of($q$select public.record_whatsapp_sales_history('[]'::jsonb)$q$) = '42501', 'client-cannot-call-the-history-writer');
select set_config('request.jwt.claims', '{"sub":"cccccccc-cccc-cccc-cccc-cccccccccccc","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_messages), 'other-sales-reads-nothing');
select set_config('request.jwt.claims', '{"sub":"ffffffff-ffff-ffff-ffff-ffffffffffff","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_messages), 'finance-reads-nothing');
select set_config('request.jwt.claims', '{"sub":"0a0a0a0a-0a0a-0a0a-0a0a-0a0a0a0a0a0a","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_messages), 'operator-reads-nothing');
select set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) >= 10 from public.whatsapp_sales_messages) and (select count(*) >= 3 from public.whatsapp_sales_conversations), 'boss-reads-all');
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) >= 10 from public.whatsapp_sales_messages) and (select count(distinct owner_profile_id) = 2 from public.whatsapp_sales_waiting), 'admin-reads-all-and-waiting-per-owner');
reset role;
update public.profiles set password_changed_at = now() + interval '1 hour' where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","role":"authenticated","iat":' || (extract(epoch from now())::bigint) || '}', true);
do $$ declare n integer; begin
  begin select count(*) into n from public.whatsapp_sales_messages; exception when others then n := 0; end;
  if n <> 0 then raise exception 'SALESWA ASSERT_FAIL stale-admin-session-reads-nothing'; end if;
  raise notice 'SALESWA ASSERT_OK stale-admin-session-reads-nothing';
end $$;
reset role;
select set_config('request.jwt.claims', '', true);
update public.profiles set password_changed_at = null where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
update public.profiles set is_active = false where id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","role":"authenticated","iat":' || (extract(epoch from now())::bigint + 5) || '}', true);
select pg_temp.expect((select count(*) = 0 from public.whatsapp_sales_messages), 'inactive-boss-reads-nothing');
reset role;
select set_config('request.jwt.claims', '', true);
set local role anon;
select pg_temp.expect(pg_temp.sqlstate_of($q$select count(*) from public.whatsapp_sales_messages$q$) = '42501', 'anon-has-no-access');
reset role;

-- 11. grants and function properties
select pg_temp.expect(not has_table_privilege('authenticated', 'public.whatsapp_sales_messages', 'insert,update,delete')
  and not has_table_privilege('service_role', 'public.whatsapp_sales_messages', 'insert,update,delete')
  and has_table_privilege('service_role', 'public.whatsapp_sales_messages', 'select')
  and (select relrowsecurity from pg_class where oid = 'public.whatsapp_sales_messages'::regclass)
  and (select relrowsecurity from pg_class where oid = 'public.whatsapp_sales_conversations'::regclass), 'table-posture');
select pg_temp.expect((select count(*) = 2 and bool_and(p.prosecdef and p.proconfig @> array['search_path=pg_catalog, public, pg_temp']::text[] and has_function_privilege('service_role', p.oid, 'execute')
  and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute'))
  from pg_proc p where p.oid in (to_regprocedure('public.record_whatsapp_sales_message(jsonb)'), to_regprocedure('public.record_whatsapp_sales_history(jsonb)'))), 'writer-posture');
select pg_temp.expect((select reloptions @> array['security_invoker=true']::text[] from pg_class where oid = 'public.whatsapp_sales_waiting'::regclass), 'view-is-security-invoker');
rollback;
