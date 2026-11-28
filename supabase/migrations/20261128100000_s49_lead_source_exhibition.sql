-- NO_ROLLBACK: additive only (one more allowed value in the leads.source check); manual undo at the end of the file.
-- ============================================================================
-- OS fix S49 - every lead lives in OS with its source written down.
-- A contact collected at a trade show (for example Big5) gets its own source value, 'exhibition', instead of being
-- filed as 'whatsapp' or 'offline'. The check constraint leads_source_check is replaced by the same list plus
-- 'exhibition'. No row is written, no column, policy, routine, trigger or grant changes.
-- The ten earlier values stay allowed, so every existing row passes the new check (validated on creation).
-- Safe to run twice.
-- ============================================================================
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public.leads drop constraint if exists leads_source_check;
alter table public.leads add constraint leads_source_check check (
  source in (
    'ins', 'fb', 'show_room', 'whatsapp', 'website', 'offline',
    'referral', 'other', 'unknown_import', 'unknown', 'exhibition'
  )
);

notify pgrst, 'reload schema';

-- Manual undo (only while no lead carries source 'exhibition'; move such leads to another source first):
--   alter table public.leads drop constraint if exists leads_source_check;
--   alter table public.leads add constraint leads_source_check check (
--     source in ('ins', 'fb', 'show_room', 'whatsapp', 'website', 'offline', 'referral', 'other', 'unknown_import', 'unknown'));
