-- S49 database behaviour test, local PostgreSQL only, never production.
--   PGDATABASE=<replayed database> psql -v ON_ERROR_STOP=1 -q -f tests/database/s49-lead-source-exhibition.sql
-- Runs in one transaction that is rolled back.
-- Covers: the migration applies twice, the constraint is validated and lists the ten earlier values plus 'exhibition',
-- a lead with source 'exhibition' is accepted, an unknown source is still refused (23514), and inserting an exhibition lead
-- creates no task and no notification.
begin;

create or replace function pg_temp.expect(p_ok boolean, p_name text) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'S49 ASSERT_FAIL %', p_name; end if;
  raise notice 'S49 ASSERT_OK %', p_name;
end $$;

create or replace function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

\ir ../../supabase/migrations/20261128100000_s49_lead_source_exhibition.sql
\ir ../../supabase/migrations/20261128100000_s49_lead_source_exhibition.sql

select pg_temp.expect((select count(*) = 1 and bool_and(c.convalidated) and bool_and(c.contype = 'c')
  from pg_constraint c where c.conrelid = 'public.leads'::regclass and c.conname = 'leads_source_check'), 'one-validated-check');
select pg_temp.expect((select bool_and(pg_get_constraintdef(c.oid) like '%''' || v || '''%')
  from pg_constraint c, unnest(array['ins','fb','show_room','whatsapp','website','offline','referral','other','unknown_import','unknown','exhibition']) v
  where c.conrelid = 'public.leads'::regclass and c.conname = 'leads_source_check'), 'eleven-values-listed');

create temp table s49_before as
  select (select count(*) from public.tasks) as tasks, (select count(*) from public.notifications) as notifications;

select pg_temp.expect(pg_temp.sqlstate_of(
  $$insert into public.leads (customer_name, phone, source, source_channel, stage, quality, next_action, next_followup_date) values ('S49 exhibition', '+971500000491', 'exhibition', 'exhibition', 'new', 'pending', 'call', current_date + 1)$$) = 'ok', 'exhibition-accepted');
select pg_temp.expect(pg_temp.sqlstate_of(
  $$insert into public.leads (customer_name, phone, source, stage, quality, next_action, next_followup_date) values ('S49 bad source', '+971500000492', 'trade_fair', 'new', 'pending', 'call', current_date + 1)$$) = '23514', 'unknown-source-refused');
select pg_temp.expect(pg_temp.sqlstate_of(
  $$insert into public.leads (customer_name, phone, source, stage, quality, next_action, next_followup_date) values ('S49 whatsapp', '+971500000493', 'whatsapp', 'new', 'pending', 'call', current_date + 1)$$) = 'ok', 'earlier-value-still-accepted');
select pg_temp.expect((select count(*) = 1 from public.leads where source = 'exhibition' and customer_name = 'S49 exhibition'), 'exhibition-row-stored');
select pg_temp.expect((select b.tasks = (select count(*) from public.tasks) and b.notifications = (select count(*) from public.notifications) from s49_before b), 'no-task-no-notification');

rollback;
