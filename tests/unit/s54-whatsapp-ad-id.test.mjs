import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// OS fix S54: the behaviour is proved by tests/database/s54-whatsapp-ad-id.sql (CI, PostgreSQL). These checks pin the
// shape of the migration and the release plumbing so the database test cannot silently stop covering it.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const FILE = "20261213100000_s54_whatsapp_ad_id_without_click.sql";
const sql = read(`supabase/migrations/${FILE}`);
const routine = sql.slice(sql.indexOf("create or replace function public.record_whatsapp_ad_event("), sql.indexOf("$fn$;"));

test("the routine keeps its signature, security posture and the earlier corrections", () => {
  assert.match(sql, /^-- NO_ROLLBACK: \S/);
  assert.match(routine, /record_whatsapp_ad_event\(p_event jsonb, p_create_organic boolean default true\)/);
  assert.match(routine, /security definer\s+set search_path = pg_catalog, public, pg_temp/);
  for (const marker of ["S21 (S18 review, item 1)", "S31 corrective v1", "S54 ad id without click id v1", "assert_current_session_at_entry", "and not backfilled"]) {
    assert.ok(routine.includes(marker), marker);
  }
  assert.match(sql, /revoke all on function public\.record_whatsapp_ad_event\(jsonb, boolean\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.record_whatsapp_ad_event\(jsonb, boolean\) to service_role;/);
});

test("an ad id without a click id is recorded, the click id still follows first click wins", () => {
  assert.match(routine, /if v_is_ad and v_conv\.first_ctwa_clid is null and v_clid is not null then/);
  assert.match(routine, /first_ad_id = coalesce\(first_ad_id, v_ad_id\)/);
  assert.match(routine, /elsif v_is_ad and v_ad_id is not null and v_conv\.first_ctwa_clid is null and v_conv\.first_ad_id is null then/);
  // The lead fill only touches empty columns and never contradicts an ad id that is already there.
  assert.match(routine, /and \(ad_id is null or meta_ad_id is null\)\s+and coalesce\(ad_id, v_conv\.first_ad_id\) = v_conv\.first_ad_id\s+and coalesce\(meta_ad_id, v_conv\.first_ad_id\) = v_conv\.first_ad_id/);
});

test("a Meta event is queued only with a click id", () => {
  assert.equal(routine.match(/insert into public\.whatsapp_capi_events/g).length, 1);
  const queue = routine.indexOf("insert into public.whatsapp_capi_events");
  const guard = routine.lastIndexOf("if v_lead.ctwa_clid is null and v_conv.first_ctwa_clid is not null then", queue);
  assert.ok(guard > 0 && routine.slice(guard, queue).indexOf("end if;") === -1, "the queue insert sits inside the click id block");
  assert.ok(!sql.slice(sql.indexOf("$fn$;")).includes("whatsapp_capi_events"), "the backfill never queues an event");
});

test("the backfill fills empty values only, from live inbound referrals", () => {
  const tail = sql.slice(sql.indexOf("$fn$;"));
  assert.match(tail, /where c\.is_ad and c\.first_ad_id is null and c\.first_ctwa_clid is null/);
  assert.match(tail, /e\.direction = 'inbound' and not e\.backfilled/);
  assert.match(tail, /e\.occurred_at >= l\.created_at/);
  assert.match(tail, /where c\.id = f\.id and c\.first_ad_id is null and c\.first_ctwa_clid is null;/);
  assert.match(tail, /and \(l\.ad_id is null or l\.meta_ad_id is null\)/);
  assert.ok(!/\bdelete\b|\btruncate\b|\bdrop\b/i.test(tail.replace(/--.*$/gm, "")));
});

test("the release plumbing names the migration last and CI runs its database test", () => {
  const manifest = JSON.parse(read("infra/release/release-manifest.json"));
  assert.equal(manifest.deferred_contract.at(-2).file, FILE); // followed by the 2026-12-21 CAPI status check (no predicate)
  assert.equal(manifest.posture.deferred_contract.predicates.at(-2).name, "s54-whatsapp-ad-id-without-click");
  assert.match(read(".github/workflows/ci.yml"), /tests\/database\/s54-whatsapp-ad-id\.sql/);
  const dbTest = read("tests/database/s54-whatsapp-ad-id.sql");
  for (const marker of ["a-first-click-still-wins", "b-conversation-keeps-the-ad-id-without-a-click", "b-lead-has-the-ad-id-and-no-meta-event",
    "b-later-click-is-first-click-and-keeps-the-ad-id", "b-existing-lead-receives-the-ad-id", "c-organic-message-attributes-nothing",
    "d-lead-with-another-ad-is-untouched", "d-mismatched-half-is-not-filled", "e-backfill-fills-conversation-and-lead-from-the-earliest-live-referral",
    "e-backfill-does-not-overwrite-a-lead-ad-id", "e-backfill-queues-no-meta-event", "e-backfill-is-idempotent"]) {
    assert.ok(dbTest.includes(`'${marker}'`), `database test asserts ${marker}`);
  }
});
