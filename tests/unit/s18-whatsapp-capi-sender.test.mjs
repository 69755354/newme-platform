import assert from "node:assert/strict";
import test from "node:test";
import { sendWhatsAppCapiEvents } from "../../scripts/whatsapp-capi-send.mjs";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const CLID = "AfcT3sTcLiCkId_abc-123XYZ";
const row = (over = {}) => ({ id: "r1", lead_id: "l1", waba_id: "987654321", ctwa_clid: CLID, event_name: "QualifiedLead",
  event_time: NOW / 1000 - 3600, value: null, currency: null, status: "pending", attempts: 0, lease_id: null, lease_until: null, ...over });

// Query builder that records the updates the sender makes; every compare-and-set succeeds unless told otherwise.
function fakeDb(rows, { claimFails = false, exhausted = [] } = {}) {
  const updates = [];
  const from = () => {
    let mode = "select"; let patch = null; let selectedStatuses = null; let gte = false;
    const q = {
      select: () => q, order: () => q, limit: () => q, lt: () => q, eq: () => q,
      in: (_c, statuses) => { selectedStatuses = statuses; return q; },
      gte: () => { gte = true; return q; },
      update: (p) => { mode = "update"; patch = p; updates.push(p); return q; },
      maybeSingle: async () => ({ data: claimFails && patch?.status === "sending" ? null : { id: "r1" }, error: null }),
      then: (resolve, reject) => Promise.resolve(mode === "update" ? { error: null } : { data: gte ? exhausted : rows, error: null }).then(resolve, reject),
    };
    return q;
  };
  return { from, updates };
}

test("dry run reads the queue and sends nothing", async () => {
  const sent = [];
  const db = fakeDb([row()]);
  const summary = await sendWhatsAppCapiEvents(db, { send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(summary.mode, "dry_run"); assert.equal(summary.examined, 1); assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
});

test("execute claims, sends the business-messaging payload and records delivery", async () => {
  const sent = [];
  const db = fakeDb([row()]);
  const summary = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(summary.delivered, 1);
  assert.equal(sent[0].data[0].action_source, "business_messaging");
  assert.equal(sent[0].data[0].event_id, "r1");
  assert.deepEqual(db.updates.map((u) => u.status), ["sending", "delivered"]);
});

test("a failed send is recorded as failed for a later retry", async () => {
  const db = fakeDb([row()]);
  const summary = await sendWhatsAppCapiEvents(db, { execute: true, send: async () => { throw new Error("net"); }, clock: () => NOW });
  assert.equal(summary.failed, 1); assert.equal(db.updates.at(-1).status, "failed");
});

test("events older than seven days and invalid rows go to review and are never sent", async () => {
  const sent = [];
  const db = fakeDb([row({ event_time: NOW / 1000 - 8 * 86400 }), row({ id: "r2", event_name: "Purchase" })]);
  const summary = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(summary.review_required, 2); assert.equal(sent.length, 0);
});

test("a lost claim race and a held lease are not sent twice", async () => {
  const sent = [];
  const lost = await sendWhatsAppCapiEvents(fakeDb([row()], { claimFails: true }), { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(lost.busy, 1);
  const held = await sendWhatsAppCapiEvents(fakeDb([row({ status: "sending", lease_until: new Date(NOW + 30_000).toISOString() })]), { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(held.busy, 1); assert.equal(sent.length, 0);
});

test("events that used every attempt are reported so the operator can alert on them", async () => {
  const summary = await sendWhatsAppCapiEvents(fakeDb([], { exhausted: [{ id: "x" }, { id: "y" }] }), { clock: () => NOW });
  assert.equal(summary.exhausted, 2);
});

test("events already parked in review_required keep the read-only check non-zero", async () => {
  const db = fakeDb([], {});
  const base = db.from;
  // The parked query is the one filtered with eq (status = review_required); give it rows.
  const parked = [{ id: "p1" }];
  const wrapped = { updates: db.updates, from: () => { const q = base(); const eq = q.eq; let isParked = false;
    q.eq = (c, v) => { if (c === "status" && v === "review_required") isParked = true; return eq(c, v); };
    const then = q.then; q.then = (res, rej) => isParked ? Promise.resolve({ data: parked, error: null }).then(res, rej) : then(res, rej); return q; } };
  const summary = await sendWhatsAppCapiEvents(wrapped, { clock: () => NOW });
  assert.equal(summary.review_pending, 1);
  const src = (await import("node:fs")).readFileSync(new URL("../../scripts/whatsapp-capi-send.mjs", import.meta.url), "utf8");
  assert.match(src, /summary\.review_pending\) process\.exitCode = 1/);
});

test("an unsent QualifiedLead for a lead now rated poor is skipped, not sent or parked; a rated-good one is sent", async () => {
  for (const [quality, sentCount] of [["poor", 0], ["good", 1]]) {
    const sent = []; const db = fakeDb([row()]);
    const inner = db.from;
    const from = (t) => { const q = inner(t); if (t === "leads") q.maybeSingle = async () => ({ data: { quality }, error: null }); return q; };
    const summary = await sendWhatsAppCapiEvents({ ...db, from }, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
    assert.equal(sent.length, sentCount, quality);
    assert.equal(summary.skipped_rated_bad, sentCount ? 0 : 1);
    if (!sentCount) assert.equal(db.updates.length, 0);
  }
});

test("many unsent QualifiedLead rows for poor-rated leads do not use up the batch: a later good event is still sent", async () => {
  const rows = [...Array.from({ length: 60 }, (_, i) => row({ id: `bad${i}`, lead_id: `bad${i}` })), row({ id: "good", lead_id: "good" })];
  const sent = []; const db = fakeDb(rows);
  const inner = db.from;
  const from = (t) => { const q = inner(t); let id = null; if (t === "leads") { q.eq = (_c, v) => { id = v; return q; }; q.maybeSingle = async () => ({ data: { quality: String(id).startsWith("bad") ? "poor" : "good" }, error: null }); } return q; };
  const summary = await sendWhatsAppCapiEvents({ ...db, from }, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(summary.skipped_rated_bad, 60); assert.equal(sent.length, 1); assert.equal(summary.delivered, 1);
});
