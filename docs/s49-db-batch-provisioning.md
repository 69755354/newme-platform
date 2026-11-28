# Guarded S49 database provisioning

Applies `20261128100000_s49_lead_source_exhibition.sql` (OS fix S49, every lead lives in OS with its source written down) to a
production database that already carries every earlier deferred migration, including S46 (`20261126000300`).

The file replaces one check constraint and nothing else:

| object | what |
|---|---|
| `leads_source_check` on `public.leads` | dropped and re-created with the same ten values plus `'exhibition'` (a contact collected at a trade show) |

No row is written; no column, policy, routine, trigger or grant changes. Every existing row carries one of the ten earlier
values, so the re-created check validates. Nothing here has been applied to production. The application only stores
`'exhibition'` once the migration is live: the sheet sync creates new leads only while `DRIVE_SYNC_ALLOW_INSERT=true`, which is
switched on after the release, and the source pickers that offer the value ship in the same release as the migration.

## Why a dedicated switch

Same reasoning as `docs/s43-db-batch-provisioning.md`: production is `strict` with every earlier deferred migration recorded,
so the new file can only be a deferred entry appended last, and every generic path refuses that state. The file has to be
applied by an operation that accepts exactly this file: `s49-db-plan` / `s49-db-provision`.

## Gate (`scripts/check-s49-db-batch-provisioning.mjs`)

Refuses unless:

- the live database is `strict` and both releases declare `strict`;
- the required prefix, every prior manifest declaration and every prior rule check (S46 included) are unchanged;
- the only change is one deferred entry (this exact SQL hash, last in the list) plus one rule check,
  `s49-lead-source-exhibition`, byte for byte as the manifest on the S49 branch declares it;
- the database is in one of exactly two states:
  - **before**: exactly one validated check `leads_source_check` that lists the ten earlier values and not `'exhibition'`;
  - **provisioned and recorded**: `20261128100000` is in `supabase_migrations.schema_migrations` and the validated check lists
    all eleven values.

  The file runs in one transaction, so there is no resumable prefix. Every half state is refused explicitly (applied but
  unrecorded, recorded but still the earlier list, the check missing or altered).

The wrapper additionally re-verifies the live deferred phase, the canonical main SHA and a fresh CI gate.

## Order

1. Release this switch on its own through the lite lane, no database operation. The manifest then has no S49 entry and the
   tree has no S49 migration file.
2. Merge the S49 branch (`fix/os-s49-all-leads`), then release it with the database operation:
   `release_lite.sh <logdir> "<title>" <pr> --dbop s49` (backup, then `s49-db-plan`, which must list exactly `20261128100000`,
   then `s49-db-provision`, then the application release).

The switch accepts the migration only as the LAST deferred entry. If another deferred migration merges first, ship a new
switch version.

## Undo

Only while no lead carries source `'exhibition'` (move such leads to another source first): re-create the check with the ten
earlier values (the statement is at the end of the migration file).

## If the migration changes

`S49_EVENTS[0].sha256`, `S49_POSTURE_SQL` (the manifest predicate) and the present / prior queries pin the reviewed file and
the state checks. Any change must be mirrored in the manifest (`node scripts/check-release-manifest.mjs --stamp`) and in the
checker, or the gate refuses.
