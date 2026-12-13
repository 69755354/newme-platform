-- S54 database behaviour test, local PostgreSQL only, never production.
--   PGDATABASE=<replayed database> psql -v ON_ERROR_STOP=1 -q -f tests/database/s54-whatsapp-ad-id.sql
-- Runs in one transaction that is rolled back. Every name, phone, id and message below is invented.
-- Covers public.record_whatsapp_ad_event after S54 and the one-time backfill in the same file:
--   (a) a referral with a click id: unchanged (first click, lead attributed, LeadSubmitted queued once)
--   (b) a referral with an ad id and no click id: the conversation and the lead keep the ad id, nothing is queued;
--       a click id that arrives later is still the first click and does not replace the ad id
--   (c) no referral at all: nothing is attributed
--   (d) values that already exist are never overwritten (conversation, lead, mismatched lead columns)
--   (e) the backfill fills empty values from the earliest live referral and leaves everything else alone
begin;
alter table public.leads add column if not exists archived boolean not null default false;
alter table public.leads add column if not exists source_channel text;
alter table public.leads add column if not exists source_platform text;
alter table public.leads add column if not exists ad_id text;
alter table public.leads add column if not exists meta_ad_id text;
alter table public.leads add column if not exists lead_status text;
alter table public.leads add column if not exists next_action text;
alter table public.leads add column if not exists next_followup_date date;
alter table public.leads add column if not exists first_touch_at timestamptz;
alter table public.leads drop constraint if exists leads_lead_status_check;
alter table public.leads drop constraint if exists leads_source_check;

create or replace function pg_temp.expect(p_ok boolean, p_name text) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'S54 ASSERT_FAIL %', p_name; end if;
  raise notice 'S54 ASSERT_OK %', p_name;
end $$;

-- One inbound text message. p_clid and p_ad shape the referral: both null = no referral.
create or replace function pg_temp.msg(p_id text, p_at text, p_phone text, p_clid text default null, p_ad text default null,
  p_type text default 'ad') returns jsonb language sql as $$
  select jsonb_strip_nulls(jsonb_build_object('waba_id', '987654321', 'phone_number_id', '123456789', 'customer_phone', p_phone,
    'direction', 'inbound', 'source', 'messages', 'message_id', p_id, 'message_type', 'text', 'occurred_at', p_at,
    'body', 'Hello', 'body_kind', 'text', 'profile_name', 'Test Person',
    'referral', case when p_clid is not null or p_ad is not null then jsonb_strip_nulls(jsonb_build_object(
      'ctwa_clid', p_clid, 'source_type', p_type, 'source_id', p_ad, 'source_url', 'https://fb.me/example', 'headline', 'Sample headline')) end))
$$;
create or replace function pg_temp.conv(p_phone text) returns public.whatsapp_conversations language sql as $$
  select c from public.whatsapp_conversations c where c.waba_id = '987654321' and c.customer_key = p_phone
$$;

-- 0. the file applies on top of the replayed history and can be applied a second time
\ir ../../supabase/migrations/20261213100000_s54_whatsapp_ad_id_without_click.sql
\ir ../../supabase/migrations/20261213100000_s54_whatsapp_ad_id_without_click.sql
select pg_temp.expect((select count(*) = 1 and bool_and(p.prosecdef and p.proconfig @> array['search_path=pg_catalog, public, pg_temp']::text[]
    and p.prosrc like '%S54 ad id without click id v1%' and p.prosrc like '%S31 corrective v1%' and p.prosrc like '%S21 (S18 review, item 1)%'
    and has_function_privilege('service_role', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
    and not has_function_privilege('anon', p.oid, 'execute'))
  from pg_proc p where p.oid = to_regprocedure('public.record_whatsapp_ad_event(jsonb,boolean)')), 'routine-replaced-pinned-and-service-only');

-- (a) click id and ad id together: exactly as before
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54A1', '2026-12-01T10:00:00Z', '971503540001', 'S54clickid0000000001', '120200000000011')) as a1 \gset
select pg_temp.expect((:'a1'::jsonb->>'lead_created')::boolean and (:'a1'::jsonb->>'attributed')::boolean and (:'a1'::jsonb->>'queued')::boolean, 'a-click-creates-attributes-and-queues');
select pg_temp.expect((select c.is_ad and c.first_ctwa_clid = 'S54clickid0000000001' and c.first_ad_id = '120200000000011' and c.first_source_type = 'ad'
  and c.first_referral_at = '2026-12-01T10:00:00Z' and c.first_headline = 'Sample headline' from pg_temp.conv('971503540001') c), 'a-conversation-keeps-click-and-ad');
select pg_temp.expect((select l.ctwa_clid = 'S54clickid0000000001' and l.ad_id = '120200000000011' and l.meta_ad_id = '120200000000011' and l.source_channel = 'whatsapp_ctwa'
  from public.leads l where l.id = (:'a1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 1 and bool_and(event_time = extract(epoch from '2026-12-01T10:00:00Z'::timestamptz)::bigint) from public.whatsapp_capi_events
        where lead_id = (:'a1'::jsonb->>'lead_id')::uuid and event_name = 'LeadSubmitted'), 'a-lead-attributed-and-queued-once');
-- a later click on another ad only logs its ids on the message row
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54A2', '2026-12-01T11:00:00Z', '971503540001', 'S54clickid0000000002', '120200000000012')) as a2 \gset
select pg_temp.expect((select c.first_ctwa_clid = 'S54clickid0000000001' and c.first_ad_id = '120200000000011' and c.first_referral_at = '2026-12-01T10:00:00Z' from pg_temp.conv('971503540001') c)
  and (select l.ctwa_clid = 'S54clickid0000000001' and l.ad_id = '120200000000011' and l.meta_ad_id = '120200000000011' from public.leads l where l.id = (:'a1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 1 from public.whatsapp_capi_events where lead_id = (:'a1'::jsonb->>'lead_id')::uuid)
  and (select referral_source_id = '120200000000012' from public.whatsapp_message_events where message_id = 'wamid.S54A2'), 'a-first-click-still-wins');

-- (b) ad id without a click id: recorded on the conversation and the new lead, nothing queued
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54B1', '2026-12-02T10:00:00Z', '971503540002', null, '120200000000021')) as b1 \gset
select pg_temp.expect((:'b1'::jsonb->>'lead_created')::boolean and not (:'b1'::jsonb->>'attributed')::boolean and not (:'b1'::jsonb->>'queued')::boolean, 'b-ad-id-only-creates-a-lead-and-queues-nothing');
select pg_temp.expect((select c.is_ad and c.first_ctwa_clid is null and c.first_ad_id = '120200000000021' and c.first_source_type = 'ad'
  and c.first_referral_at = '2026-12-02T10:00:00Z' from pg_temp.conv('971503540002') c), 'b-conversation-keeps-the-ad-id-without-a-click');
select pg_temp.expect((select l.ctwa_clid is null and l.ad_id = '120200000000021' and l.meta_ad_id = '120200000000021' and l.source_channel = 'whatsapp_ctwa'
  from public.leads l where l.id = (:'b1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 0 from public.whatsapp_capi_events where lead_id = (:'b1'::jsonb->>'lead_id')::uuid), 'b-lead-has-the-ad-id-and-no-meta-event');
-- a second ad id without a click id does not replace the first
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54B2', '2026-12-02T11:00:00Z', '971503540002', null, '120200000000022')) as b2 \gset
select pg_temp.expect((select c.first_ad_id = '120200000000021' and c.first_referral_at = '2026-12-02T10:00:00Z' from pg_temp.conv('971503540002') c)
  and (select l.ad_id = '120200000000021' and l.meta_ad_id = '120200000000021' from public.leads l where l.id = (:'b1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 0 from public.whatsapp_capi_events where lead_id = (:'b1'::jsonb->>'lead_id')::uuid), 'b-first-ad-id-is-kept');
-- a click id that arrives later is the first click: stored with its own time, queued once, the known ad id stays
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54B3', '2026-12-02T12:00:00Z', '971503540002', 'S54clickid0000000003', '120200000000023')) as b3 \gset
select pg_temp.expect((:'b3'::jsonb->>'attributed')::boolean and (:'b3'::jsonb->>'queued')::boolean and not (:'b3'::jsonb->>'lead_created')::boolean
  and (select c.first_ctwa_clid = 'S54clickid0000000003' and c.first_ad_id = '120200000000021' and c.first_referral_at = '2026-12-02T12:00:00Z' from pg_temp.conv('971503540002') c)
  and (select l.ctwa_clid = 'S54clickid0000000003' and l.ad_id = '120200000000021' and l.meta_ad_id = '120200000000021' from public.leads l where l.id = (:'b1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 1 and bool_and(ctwa_clid = 'S54clickid0000000003' and event_time = extract(epoch from '2026-12-02T12:00:00Z'::timestamptz)::bigint)
        from public.whatsapp_capi_events where lead_id = (:'b1'::jsonb->>'lead_id')::uuid and event_name = 'LeadSubmitted'), 'b-later-click-is-first-click-and-keeps-the-ad-id');
-- a lead that existed before the chat (no ad id yet) receives the ad id, and still no Meta event
insert into public.leads (id, source, customer_name, phone, source_channel, created_at) values
  ('54000000-0000-4000-8000-000000000003', 'website', 'Test Existing', '+971503540003', 'whatsapp_direct', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54B4', '2026-12-02T13:00:00Z', '971503540003', null, '120200000000024')) as b4 \gset
select pg_temp.expect((:'b4'::jsonb->>'lead_id')::uuid = '54000000-0000-4000-8000-000000000003' and not (:'b4'::jsonb->>'lead_created')::boolean
  and not (:'b4'::jsonb->>'queued')::boolean
  and (select l.ad_id = '120200000000024' and l.meta_ad_id = '120200000000024' and l.ctwa_clid is null and l.source_channel = 'whatsapp_ctwa'
        from public.leads l where l.id = '54000000-0000-4000-8000-000000000003')
  and (select c.first_ad_id = '120200000000024' from pg_temp.conv('971503540003') c)
  and (select count(*) = 0 from public.whatsapp_capi_events where lead_id = '54000000-0000-4000-8000-000000000003'), 'b-existing-lead-receives-the-ad-id');

-- (c) no click id and no ad id
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54C1', '2026-12-03T10:00:00Z', '971503540004')) as c1 \gset
select pg_temp.expect((:'c1'::jsonb->>'lead_created')::boolean and not (:'c1'::jsonb->>'attributed')::boolean and not (:'c1'::jsonb->>'queued')::boolean
  and (select not c.is_ad and c.first_ad_id is null and c.first_ctwa_clid is null and c.first_source_type is null and c.first_referral_at is null from pg_temp.conv('971503540004') c)
  and (select l.ad_id is null and l.meta_ad_id is null and l.ctwa_clid is null and l.source_channel = 'whatsapp_direct' from public.leads l where l.id = (:'c1'::jsonb->>'lead_id')::uuid)
  and (select count(*) = 0 from public.whatsapp_capi_events where lead_id = (:'c1'::jsonb->>'lead_id')::uuid), 'c-organic-message-attributes-nothing');
-- a referral that is not an ad (a post id, no click id) is not an ad id
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54C2', '2026-12-03T10:05:00Z', '971503540005', null, '120200000000031', 'post')) as c2 \gset
select pg_temp.expect((select not c.is_ad and c.first_ad_id is null and c.first_referral_at is null from pg_temp.conv('971503540005') c)
  and (select l.ad_id is null and l.meta_ad_id is null and l.source_channel = 'whatsapp_direct' from public.leads l where l.id = (:'c2'::jsonb->>'lead_id')::uuid), 'c-post-referral-is-not-an-ad-id');

-- (d) existing values are not overwritten
-- a lead that already names another ad in both columns keeps it; the conversation still records its own first ad
insert into public.leads (id, source, customer_name, phone, source_channel, ad_id, meta_ad_id, created_at) values
  ('54000000-0000-4000-8000-000000000006', 'meta', 'Test Form Lead', '+971503540006', 'meta_lead_form', '120200000000099', '120200000000099', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54D1', '2026-12-04T10:00:00Z', '971503540006', null, '120200000000041')) as d1 \gset
select pg_temp.expect((select l.ad_id = '120200000000099' and l.meta_ad_id = '120200000000099' and l.source_channel = 'meta_lead_form' and l.ctwa_clid is null
        from public.leads l where l.id = '54000000-0000-4000-8000-000000000006')
  and (select c.first_ad_id = '120200000000041' and c.lead_id = '54000000-0000-4000-8000-000000000006' from pg_temp.conv('971503540006') c), 'd-lead-with-another-ad-is-untouched');
-- one column names another ad, the other is empty: nothing is filled (the pair would contradict itself)
insert into public.leads (id, source, customer_name, phone, source_channel, ad_id, created_at) values
  ('54000000-0000-4000-8000-000000000007', 'meta', 'Test Half Lead', '+971503540007', 'meta_lead_form', '120200000000098', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54D2', '2026-12-04T10:05:00Z', '971503540007', null, '120200000000042'));
select pg_temp.expect((select l.ad_id = '120200000000098' and l.meta_ad_id is null from public.leads l where l.id = '54000000-0000-4000-8000-000000000007'), 'd-mismatched-half-is-not-filled');
-- one column already names the same ad: the empty one is completed
insert into public.leads (id, source, customer_name, phone, source_channel, ad_id, created_at) values
  ('54000000-0000-4000-8000-000000000008', 'meta', 'Test Same Lead', '+971503540008', 'meta_lead_form', '120200000000043', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54D3', '2026-12-04T10:10:00Z', '971503540008', null, '120200000000043'));
select pg_temp.expect((select l.ad_id = '120200000000043' and l.meta_ad_id = '120200000000043' and l.source_channel = 'meta_lead_form'
  from public.leads l where l.id = '54000000-0000-4000-8000-000000000008'), 'd-same-ad-half-is-completed');
-- a replayed delivery is a duplicate and changes nothing
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54B1', '2026-12-02T10:00:00Z', '971503540002', null, '120200000000021')) as d4 \gset
select pg_temp.expect((:'d4'::jsonb->>'duplicate')::boolean
  and (select c.first_ad_id = '120200000000021' and c.first_ctwa_clid = 'S54clickid0000000003' from pg_temp.conv('971503540002') c), 'd-replay-is-a-duplicate');

-- (e) the one-time backfill. Put four conversations into the state the old routine left behind, then apply the file again.
-- e1: ad conversation, ad id lost on the conversation and (lead existed first) on the lead
insert into public.leads (id, source, customer_name, phone, source_channel, created_at) values
  ('54000000-0000-4000-8000-000000000011', 'website', 'Test Backfill One', '+971503540011', 'whatsapp_direct', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54E1', '2026-12-05T10:00:00Z', '971503540011', null, '120200000000051'));
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54E2', '2026-12-05T11:00:00Z', '971503540011', null, '120200000000052'));
-- a backfilled history row with an earlier time and another id never counts
insert into public.whatsapp_message_events (conversation_id, waba_id, message_id, direction, source, message_type, phone_number_id, occurred_at, referral_source_id, body_kind, backfilled)
  select c.id, '987654321', 'wamid.S54E0', 'inbound', 'messages', 'text', '123456789', '2026-12-05T09:00:00Z', '120200000000059', 'text', true from pg_temp.conv('971503540011') c;
update public.whatsapp_conversations set first_ad_id = null, first_source_type = null, first_referral_at = null, first_source_url = null, first_headline = null
 where waba_id = '987654321' and customer_key = '971503540011';
update public.leads set ad_id = null, meta_ad_id = null, source_channel = 'whatsapp_direct' where id = '54000000-0000-4000-8000-000000000011';
-- e2: the lead already names another ad; the conversation is filled, the lead is not
insert into public.leads (id, source, customer_name, phone, source_channel, ad_id, meta_ad_id, created_at) values
  ('54000000-0000-4000-8000-000000000012', 'meta', 'Test Backfill Two', '+971503540012', 'meta_lead_form', '120200000000097', '120200000000097', '2026-12-01T08:00:00Z');
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54E3', '2026-12-05T12:00:00Z', '971503540012', null, '120200000000053'));
update public.whatsapp_conversations set first_ad_id = null, first_source_type = null, first_referral_at = null where waba_id = '987654321' and customer_key = '971503540012';
-- e3: the conversation's lead was archived: left alone
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54E4', '2026-12-05T13:00:00Z', '971503540013', null, '120200000000054')) as e3 \gset
update public.whatsapp_conversations set first_ad_id = null, first_source_type = null, first_referral_at = null where waba_id = '987654321' and customer_key = '971503540013';
update public.leads set archived = true, ad_id = null, meta_ad_id = null where id = (:'e3'::jsonb->>'lead_id')::uuid;
-- e4: a referral older than the active lead belongs to an earlier lead: not inherited
select public.record_whatsapp_ad_event(pg_temp.msg('wamid.S54E5', '2026-12-05T14:00:00Z', '971503540014', null, '120200000000055')) as e4 \gset
update public.whatsapp_conversations set first_ad_id = null, first_source_type = null, first_referral_at = null where waba_id = '987654321' and customer_key = '971503540014';
update public.leads set created_at = '2026-12-06T00:00:00Z', ad_id = null, meta_ad_id = null where id = (:'e4'::jsonb->>'lead_id')::uuid;
select count(*) as capi_before from public.whatsapp_capi_events \gset
\ir ../../supabase/migrations/20261213100000_s54_whatsapp_ad_id_without_click.sql
select pg_temp.expect((select c.first_ad_id = '120200000000051' and c.first_source_type = 'ad' and c.first_referral_at = '2026-12-05T10:00:00Z' and c.first_ctwa_clid is null
        from pg_temp.conv('971503540011') c)
  and (select l.ad_id = '120200000000051' and l.meta_ad_id = '120200000000051' and l.source_channel = 'whatsapp_ctwa' and l.ctwa_clid is null
        from public.leads l where l.id = '54000000-0000-4000-8000-000000000011'), 'e-backfill-fills-conversation-and-lead-from-the-earliest-live-referral');
select pg_temp.expect((select c.first_ad_id = '120200000000053' and c.first_referral_at = '2026-12-05T12:00:00Z' from pg_temp.conv('971503540012') c)
  and (select l.ad_id = '120200000000097' and l.meta_ad_id = '120200000000097' and l.source_channel = 'meta_lead_form' from public.leads l where l.id = '54000000-0000-4000-8000-000000000012'),
  'e-backfill-does-not-overwrite-a-lead-ad-id');
select pg_temp.expect((select c.first_ad_id is null from pg_temp.conv('971503540013') c)
  and (select l.ad_id is null and l.meta_ad_id is null from public.leads l where l.id = (:'e3'::jsonb->>'lead_id')::uuid), 'e-backfill-skips-an-archived-lead');
select pg_temp.expect((select c.first_ad_id is null from pg_temp.conv('971503540014') c)
  and (select l.ad_id is null from public.leads l where l.id = (:'e4'::jsonb->>'lead_id')::uuid), 'e-backfill-ignores-referrals-older-than-the-lead');
-- untouched by the backfill: click conversations, conversations that already had an ad id, organic conversations
select pg_temp.expect((select c.first_ad_id = '120200000000011' and c.first_ctwa_clid = 'S54clickid0000000001' and c.first_referral_at = '2026-12-01T10:00:00Z' from pg_temp.conv('971503540001') c)
  and (select c.first_ad_id = '120200000000021' and c.first_referral_at = '2026-12-02T12:00:00Z' from pg_temp.conv('971503540002') c)
  and (select c.first_ad_id is null and not c.is_ad from pg_temp.conv('971503540004') c)
  and (select c.first_ad_id is null and not c.is_ad from pg_temp.conv('971503540005') c)
  and (select l.ad_id = '120200000000098' and l.meta_ad_id is null from public.leads l where l.id = '54000000-0000-4000-8000-000000000007'), 'e-backfill-leaves-existing-values-alone');
-- the backfill never queues a Meta event, and a third application changes nothing
select pg_temp.expect((select count(*) = :capi_before from public.whatsapp_capi_events), 'e-backfill-queues-no-meta-event');
select md5(string_agg(c::text, '|' order by c.id)) as conv_sum from public.whatsapp_conversations c where c.waba_id = '987654321' \gset
select md5(string_agg(l::text, '|' order by l.id)) as lead_sum from public.leads l where l.phone like '+97150354%' \gset
\ir ../../supabase/migrations/20261213100000_s54_whatsapp_ad_id_without_click.sql
select pg_temp.expect((select md5(string_agg(c::text, '|' order by c.id)) = :'conv_sum' from public.whatsapp_conversations c where c.waba_id = '987654321')
  and (select md5(string_agg(l::text, '|' order by l.id)) = :'lead_sum' from public.leads l where l.phone like '+97150354%'), 'e-backfill-is-idempotent');
rollback;
