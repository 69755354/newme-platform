# Guarded S56 database provisioning

Applies one reviewed file, `20261229200000_whatsapp_sales_internal_text.sql`, to a production database that already carries every
earlier deferred migration, including S55 (`20261229100000`). The file replaces the two salesperson WhatsApp writers in place
(same signatures, security mode, pinned search_path, limits and grants) so that chats with internal phones keep their text; a
message stored without text because it was internal is refilled by a later history or live repeat. No table, column, policy or
data change.

## Gate (`scripts/check-s56-db-batch-provisioning.mjs`)

Same contract as `docs/s55-db-batch-provisioning.md`: strict phase, unchanged prefix, exactly this one entry (exact SQL hash,
last) and its predicate `whatsapp-sales-internal-text`. The database must be in the **before** state (the S55 tables and column
are there, both writer bodies are the released ones: no S56 marker and the old rule that drops the text of an internal phone) or
**provisioned and recorded** (marker present, old rule gone, limits kept). Anything partial is refused.

## Order

1. Release this switch on its own, no database operation.
2. Release the feature branch with `--dbop s56` (backup, `s56-db-plan`, `s56-db-provision`, then the application).
3. Rows stored before this change stay without text until a later reconnect brings the history again (the refill).

If the migration changes, update the hash and predicate here and in the manifest, or the gate refuses.
