-- Load measurement for the sales history writer, local PostgreSQL only, never production (run by hand, not in CI).
--   PGDATABASE=<replayed database> psql -v ON_ERROR_STOP=1 -q -f tests/database/whatsapp-sales-history-load.sql
-- 2000 invented messages over 200 invented customers (50 with an existing lead), written in 4 batches of 500, then replayed.
begin;
alter table public.leads add column if not exists archived boolean not null default false;
alter table public.leads drop constraint if exists leads_lead_status_check;
alter table public.leads drop constraint if exists leads_source_check;
insert into public.whatsapp_pilot_channels (id, label, purpose, owner_profile_id, waba_id, phone_number_id, business_phone, enabled, accept_since)
values ('5b000000-0000-4000-8000-000000000001', 'Load sales', 'sales', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '944444444', '910000001', '15550000010', true, '2026-01-01');
insert into public.leads (source, customer_name, phone, created_at)
  select 'website', 'Load Lead ' || g, '+9715100' || lpad(g::text, 5, '0'), '2026-05-01' from generate_series(1, 50) g;
create temp table batches as
  select (g - 1) / 500 as b, jsonb_build_object('waba_id', '944444444', 'phone_number_id', '910000001',
    'customer_phone', '9715100' || lpad((1 + g % 200)::text, 5, '0'), 'direction', case when g % 3 = 0 then 'outbound' else 'inbound' end,
    'message_id', 'load-' || g, 'message_type', 'text', 'body', 'invented history line number ' || g, 'body_kind', 'text',
    'occurred_at', to_char(timestamp '2026-06-01 00:00:00' + g * interval '1 minute', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'internal', false) as e
  from generate_series(1, 2000) g;
select set_config('load.t0', clock_timestamp()::text, true);
do $$ declare r jsonb; ins int := 0; n int; begin
  for n in 0..3 loop
    r := public.record_whatsapp_sales_history((select jsonb_agg(e) from batches where batches.b = n));
    ins := ins + (r->>'inserted')::int;
  end loop;
  raise notice 'LOAD first pass inserted=% elapsed_ms=%', ins, round(extract(epoch from clock_timestamp() - current_setting('load.t0')::timestamptz) * 1000);
end $$;
select set_config('load.t0', clock_timestamp()::text, true);
do $$ declare r jsonb; dup int := 0; n int; begin
  for n in 0..3 loop
    r := public.record_whatsapp_sales_history((select jsonb_agg(e) from batches where batches.b = n));
    dup := dup + (r->>'duplicate')::int;
  end loop;
  raise notice 'LOAD replay duplicate=% elapsed_ms=%', dup, round(extract(epoch from clock_timestamp() - current_setting('load.t0')::timestamptz) * 1000);
end $$;
select count(*) as messages, count(distinct conversation_id) as conversations, count(*) filter (where backfilled) as backfilled from public.whatsapp_sales_messages where channel_id = '5b000000-0000-4000-8000-000000000001';
select count(*) as linked_conversations from public.whatsapp_sales_conversations where channel_id = '5b000000-0000-4000-8000-000000000001' and lead_id is not null;
rollback;
