# Guarded S54 database provisioning

Applies one reviewed file to a production database that already carries every earlier deferred migration, including the
S46 batch (`20261126000300`):

| file | what |
|---|---|
| `20261213100000_s54_whatsapp_ad_id_without_click.sql` | `record_whatsapp_ad_event(jsonb,boolean)` replaced in place: a WhatsApp ad referral that carries an ad id but no click id is recorded on the conversation (`first_ad_id`, source type, time) and fills the empty ad id columns of the lead. The click id still follows "first click wins", and no Meta event is queued without a click id. Same signature, security mode, pinned `search_path`, statement limits and grants (service role only). One idempotent backfill: ad conversations with neither a click id nor an ad id take the ad id of their earliest live inbound referral, and their active leads get empty ad id columns filled. Existing values are never overwritten. The backfill sits in one guarded block that is skipped only where `leads` lacks the archived / ad id / channel columns (the migration replay floor). |

No table, column, policy or grant changes. Nothing here has been applied to production.

## Why a dedicated switch

Same reasoning as `docs/s43-db-batch-provisioning.md` and `docs/s46-db-batch-provisioning.md`: production is `strict` with
every earlier deferred migration recorded, so the file can only be a deferred entry appended last, and every generic path
refuses that state. It is applied by an operation that accepts exactly this file: `s54-db-plan` / `s54-db-provision`.

## Gate (`scripts/check-s54-db-batch-provisioning.mjs`)

Refuses unless:

- the live database is `strict` and both releases declare `strict`;
- the required prefix, every prior manifest declaration and every prior rule check are unchanged;
- the only change is one deferred entry (this exact SQL hash, last) plus one rule check
  (`s54-whatsapp-ad-id-without-click`), byte for byte as the manifest on the S54 branch declares it;
- the database is in the **before** state (the routine carries the S31 body: the `S31 corrective v1` marker and no
  `S54 ad id without click id v1` marker) or **provisioned and recorded** (the version is in
  `supabase_migrations.schema_migrations` and the routine carries both markers, definer, pinned `search_path`, the two
  statement limits, service role only). Applied but unrecorded, recorded but still the old body, or a missing routine is
  refused.

The wrapper additionally re-verifies the live deferred phase, the canonical main SHA and a fresh CI gate.

## Order

1. Release this switch on its own through the lite lane, no database operation. The manifest then has no S54 entry and the
   tree has no S54 migration file.
2. Merge the S54 branch (`fix/os-s54-wa-ad-id-without-click`), then release it with the database operation:
   `release_lite.sh <logdir> "<title>" <pr> --dbop s54` (backup, then `s54-db-plan`, which must list exactly the one S54
   version, then `s54-db-provision`, then the application release; the application itself does not change).

The switch accepts the file only as the LAST deferred entry. If another deferred migration merges first, ship a new switch
version.

## If the migration changes

`S54_EVENTS[0].sha256`, `S54_POSTURE_SQL` (the manifest predicate) and the present / prior queries pin the reviewed file and
the state checks. Any change must be mirrored in the manifest and in the checker, or the gate refuses.
