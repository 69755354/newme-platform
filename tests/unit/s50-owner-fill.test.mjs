// S50 "OS shows who owns each lead": an EXISTING open lead whose OS owner is empty takes the owner the sheet names, when that
// name is exactly one active sales account. An owner already set in OS is never changed. Pure rules + source-level checks of the
// ingest route. No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planBatch, planOwnerFill, resolveConfig, rowHashOf, writeCost } from "../../src/lib/drive-sync.mjs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const CFG = resolveConfig({ DRIVE_SYNC_INGEST_ENABLED: "true" });
const P = [
  { id: "u-moh", full_name: "Mohamed Example", email: "mohamed@example.com", role: "sales", is_active: true },
  { id: "u-ass", full_name: "Assem Example", email: "assem@example.com", role: "sales", is_active: true },
  { id: "u-fai", full_name: "Faizan Example", email: "faizan@example.com", role: "sales", is_active: true },
  { id: "u-qa", full_name: "Faizan QA", email: "faizan@qa.example", role: "sales", is_active: true, system: true },
  { id: "u-old", full_name: "Faheem Example", email: "faheem@example.com", role: "sales", is_active: false },
];
const T0 = "2026-11-27T00:00:00.000Z";
const change = (over = {}) => ({ key: "WA-1", sheet: "lead_register", row: 7, identity: { phone_digits: "971501112233" }, owned: {}, sheet_owner: "Faizan", ...over });
const lead = (c, over = {}) => ({ id: "L1", phone: "+971501112233", archived: false, stage: "new", final_status: null, quality: "pending", assigned_to: null, updated_at: T0, drive_sync: { row_hash: rowHashOf(c), quote_baseline: true, synced_at: T0 }, ...over });
const one = (c, l, owners = P) => planBatch([c], [l], CFG, null, owners).decisions[0].d;

test("an unchanged row fills the empty OS owner from the sheet and costs two writes", () => {
  const c = change(); const d = one(c, lead(c));
  assert.equal(d.action, "noop");
  assert.deepEqual(d.owner_fill, { assigned_to: "u-fai", restamp: true });
  assert.equal(writeCost(d), 2);
  const plan = planBatch([c], [lead(c)], CFG, null, P);
  assert.equal(plan.counts.owner_fills, 1); assert.equal(plan.counts.writes, 2);
  // the sheet spelling "Mohammed" reaches the account "Mohamed"
  const m = change({ sheet_owner: "Mohammed" });
  assert.equal(one(m, lead(m)).owner_fill.assigned_to, "u-moh");
});

test("a changed row fills the owner too, without re-stamping (its own hash commit does that)", () => {
  const c = change({ owned: { next_action: "call back" } });
  const d = one(c, lead(change()));
  assert.equal(d.action, "update");
  assert.deepEqual(d.owner_fill, { assigned_to: "u-fai", restamp: false });
  assert.equal(d.set.assigned_to, undefined, "the owner never rides in the field update");
  // an OS edit after the last sync: filled, but the sync time is left alone so that edit is still seen as newer than the sync
  const c2 = change();
  assert.equal(one(c2, lead(c2, { updated_at: "2026-11-27T09:00:00.000Z" })).owner_fill.restamp, false);
});

test("an owner already set in OS is never changed, and unknown is not empty", () => {
  const c = change();
  assert.equal(one(c, lead(c, { assigned_to: "u-ass" })).owner_fill, undefined);
  const noColumn = lead(c); delete noColumn.assigned_to;
  assert.equal(one(c, noColumn).owner_fill, undefined);
  assert.equal(planOwnerFill(c, { action: "noop", lead_id: "L1" }, { ...lead(c), assigned_to: undefined }, P), null);
});

test("nobody is guessed: no sheet owner, no account, two accounts, inactive account, no accounts supplied", () => {
  const none = change({ sheet_owner: undefined });
  assert.equal(one(none, lead(none)).owner_fill, undefined);
  const c = change();
  assert.equal(one(c, lead(c), P.filter((p) => p.id !== "u-fai")).owner_fill, undefined); // only the system account carries the name
  assert.equal(one(c, lead(c), [...P, { id: "u-fai2", full_name: "Faizan Other", email: "f2@example.com", role: "sales", is_active: true }]).owner_fill, undefined);
  const old = change({ sheet_owner: "Faheem" });
  assert.equal(one(old, lead(old)).owner_fill, undefined);
  assert.equal(planBatch([c], [lead(c)], CFG).decisions[0].d.owner_fill, undefined); // older callers (no accounts): no fill at all
  assert.equal(planBatch([c], [lead(c)], CFG).counts.owner_fills, 0);
});

test("closed, archived, held, skipped and ids-only rows never fill an owner", () => {
  const c = change();
  assert.equal(one(c, lead(c, { final_status: "won" })).owner_fill, undefined);
  assert.equal(one(c, lead(c, { stage: "lost" })).owner_fill, undefined);
  const arch = one(c, lead(c, { archived: true }));
  assert.equal(arch.action, "hold"); assert.equal(arch.owner_fill, undefined);
  assert.equal(planOwnerFill(c, { action: "hold", lead_id: "L1" }, lead(c), P), null);
  assert.equal(planOwnerFill(c, { action: "skip" }, lead(c), P), null);
  assert.equal(planOwnerFill({ ...c, ids_only: true }, { action: "update", lead_id: "L1" }, lead(c), P), null);
  assert.equal(planOwnerFill(c, { action: "insert" }, undefined, P), null); // a new lead gets its owner in the insert itself
});

test("the ingest route writes the owner only while it is still empty and creates no message, task, dispatch or Meta event for it", () => {
  const route = read("src/app/api/sync/drive-ingest/route.ts");
  assert.match(route, /const LEAD_COLUMNS = "id, assigned_to, /);
  const fill = route.slice(route.indexOf("const fillOwner = async"), route.indexOf("let quotesFired = 0;"));
  assert.ok(fill.length > 200);
  assert.match(fill, /\.update\(patch\)\.eq\("id", leadId\)\.is\("assigned_to", null\)\.select\("id"\)/);
  assert.match(fill, /if \(!done\?\.length\) return false;/);
  assert.match(fill, /owner-fill/);
  assert.doesNotMatch(fill, /notify|notifications|tasks|enqueue|rpc\(|whatsapp|meta_crm|dispatch/i);
  // the accounts are the same ones a new lead may be given to
  assert.match(route, /planBatch\(changes as Json\[\], \(leadRows \?\? \[\]\) as Json\[\], cfg, \(body\.claims \?\? null\) as Record<string, string> \| null, ownerProfiles\)/);
  assert.match(route, /\.eq\("is_active", true\)\.eq\("role", "sales"\)/);
  assert.match(route, /system: isSystemAccount\(p\)/);
  // the side-effect guard still counts every notification / task / Meta row the call creates
  assert.match(route, /const SIDE_EFFECT_TABLES = \["notifications", "tasks", "meta_crm_stage_events", "whatsapp_capi_events"\] as const;/);
});
