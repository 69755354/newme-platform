-- 2026-12-21: allow the status skipped_unqualified on whatsapp_capi_events.
-- scripts/whatsapp-capi-send.mjs marks a LeadSubmitted event skipped_unqualified when it is 7 days old and the
-- conversation never qualified (stage answer + typed place, image/file, or good/normal rating). The queue index only
-- covers pending/failed/sending, so skipped rows leave the queue. Additive: widens an existing CHECK, no data change.
-- Rollback: delete nothing; first move any skipped_unqualified rows to pending, then restore the five-value check.
alter table public.whatsapp_capi_events drop constraint if exists whatsapp_capi_events_status_check;
alter table public.whatsapp_capi_events add constraint whatsapp_capi_events_status_check
  check (status in ('pending', 'sending', 'delivered', 'failed', 'review_required', 'skipped_unqualified'));
