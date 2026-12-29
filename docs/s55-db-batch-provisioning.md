# Guarded S55 database provisioning

Applies one reviewed file, `20261229100000_whatsapp_sales_channels.sql`, to a production database that already carries every
earlier deferred migration, including S54 (`20261213100000`). The file is additive: the channel purpose check also allows
`sales`; two tables, one view and two service-role writers are added.

## Gate (`scripts/check-s55-db-batch-provisioning.mjs`)

Same contract as `docs/s54-db-batch-provisioning.md`: strict phase, unchanged prefix, exactly this one entry (exact SQL
hash, last) and its predicate `whatsapp-sales-channels`. The database must be in the **before** state (old purpose check,
none of the new objects) or **provisioned and recorded**. Anything partial is refused.

## Order

1. Release this switch on its own, no database operation.
2. Release the feature branch with `--dbop s55` (backup, `s55-db-plan`, `s55-db-provision`, then the application).
3. Register a `sales` channel only after both are live: older application code would treat it as intake.

If the migration changes, update the hash and predicate here and in the manifest, or the gate refuses.
