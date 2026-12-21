import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLeadQualification, planQualifiedSend, stripPrefill } from "../../src/lib/whatsapp-capi-qualify.mjs";
import { messageBody, messageBodyKind } from "../../src/lib/whatsapp-ctwa.mjs";
import { sendWhatsAppCapiEvents } from "../../scripts/whatsapp-capi-send.mjs";

const PREFILL = "Hi, I want to know more about a KNX smart home for my villa (Ref K2)";
const first = { direction: "inbound", message_type: "text", body: PREFILL };
const stage = (body = "Under construction (can wire) [stage_construction]") => ({ direction: "inbound", message_type: "interactive", body });
const text = (body) => ({ direction: "inbound", message_type: "text", body });
const q = (messages, rating = null) => evaluateLeadQualification({ messages, rating });

test("only the pre-filled first message is not qualified", () => {
  assert.equal(q([first]).qualified, false);
});
test("stage answer plus a typed community qualifies", () => {
  const r = q([first, stage(), text("Emirates Hills, plot 12")]);
  assert.deepEqual(r, { qualified: true, reason: "stage_and_text" });
});
test("stage answer but the only text is the pre-filled sentence does not qualify", () => {
  assert.equal(q([first, stage(), text(PREFILL)]).qualified, false);
  assert.equal(q([first, stage()]).qualified, false);
  assert.equal(evaluateLeadQualification({ messages: [stage(), text("Hello there my friend")], templates: ["Hello there my friend"] }).qualified, false);
});
test("a typed text of fewer than 8 characters after the stage answer does not qualify", () => {
  assert.equal(q([first, stage(), text("Hills")]).qualified, false);
});
test("typed text without any stage answer does not qualify", () => {
  assert.equal(q([first, text("Emirates Hills, plot 12 please call me")]).qualified, false);
});
test("an image or a document qualifies", () => {
  assert.equal(q([first, { direction: "inbound", message_type: "image", body: null }]).reason, "media");
  assert.equal(q([first, { direction: "inbound", message_type: "document", body: null }]).reason, "media");
  assert.equal(q([first, { direction: "outbound", message_type: "image", body: null }]).qualified, false);
});
test("sales rating good or normal qualifies; poor or pending does not", () => {
  assert.equal(q([first], "good").reason, "rating");
  assert.equal(q([first], "normal").qualified, true);
  assert.equal(q([first], "poor").qualified, false);
  assert.equal(q([first], "pending").qualified, false);
});
test("typed stage keywords in English and Arabic count as the stage answer", () => {
  assert.equal(q([first, text("under construction"), text("Jumeirah Park villa")]).qualified, true);
  assert.equal(q([first, text("تصميم"), text("فيلا في الخوانيج")]).qualified, true);
  assert.equal(q([first, stage("قيد الإنشاء (يمكن التمديد) [stage_construction]"), text("مجمع الفرسان دبي")]).qualified, true);
  assert.equal(q([first, text("تجديد"), text("فيلا في ند الشبا الثانية")]).qualified, true);
  assert.equal(q([first, stage("Other [stage_other]"), text("Al Barari phase two")]).qualified, true);
});
test("any interactive or button answer counts as the stage answer, even without a stored body", () => {
  assert.equal(q([first, { direction: "inbound", message_type: "interactive", body: null }, text("Dubai Hills villa 44")]).qualified, true);
  assert.equal(q([first, { direction: "inbound", message_type: "button", body: "أخرى" }, text("Dubai Hills villa 44")]).qualified, true);
  assert.equal(q([first, text("أسكن فيه حالياً"), text("فيلا في الخوانيج")]).qualified, true);
});
test("the new ad pre-filled sentence (Ref IB / IK) is removed whole", () => {
  const p = "Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)";
  assert.equal(stripPrefill(p), "");
  assert.equal(q([text(p), stage("Moved in [stage_moved_in]")]).qualified, false);
});
test("one message with the stage and the place qualifies only when the rest is long enough", () => {
  assert.equal(q([first, text("Under construction villa in Dubai Hills Estate")]).qualified, true);
  assert.equal(q([first, text("Under construction")]).qualified, false);
});
test("stripPrefill removes the Ref sentence and template matches", () => {
  assert.equal(stripPrefill(`${PREFILL}. Villa in Hills area`), "Villa in Hills area");
  assert.equal(stripPrefill("Hello", ["hello"]), "");
});

test("planQualifiedSend: 7 days unqualified -> skip, younger -> hold, other events unaffected", () => {
  const nowMs = Date.parse("2026-12-30T00:00:00Z");
  const no = { qualified: false };
  assert.equal(planQualifiedSend({ eventName: "LeadSubmitted", createdAtMs: nowMs - 7 * 86400_000, nowMs, qualification: no }), "skip");
  assert.equal(planQualifiedSend({ eventName: "LeadSubmitted", createdAtMs: nowMs - 6.9 * 86400_000, nowMs, qualification: no }), "hold");
  assert.equal(planQualifiedSend({ eventName: "LeadSubmitted", createdAtMs: nowMs - 9 * 86400_000, nowMs, qualification: { qualified: true } }), "send");
  assert.equal(planQualifiedSend({ eventName: "QualifiedLead", createdAtMs: nowMs - 1, nowMs, qualification: no }), "send");
  assert.equal(planQualifiedSend({ eventName: "Purchase", createdAtMs: nowMs - 99 * 86400_000, nowMs, qualification: no }), "send");
});

test("webhook keeps list/button answers as readable body text", () => {
  const msg = { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "stage_design", title: "Design stage" } } };
  assert.equal(messageBody(msg), "Design stage [stage_design]");
  assert.equal(messageBodyKind("interactive", messageBody(msg)), "text");
  assert.equal(messageBodyKind("interactive"), "other");
  assert.equal(messageBody({ type: "interactive", interactive: { type: "list", action: {} } }), null);
  assert.equal(messageBody({ type: "button", button: { text: "Renovation" } }), "Renovation");
});

// ---- sender integration with a table-aware fake database ----
const NOW = Date.parse("2026-12-30T12:00:00Z");
const CLID = "AfcT3sTcLiCkId_abc-123XYZ";
function fakeDb({ events, quality = null, messages = [] }) {
  const updates = [];
  const from = (table) => {
    let mode = "select"; let gte = false; let parked = false;
    const q2 = {
      select: () => q2, order: () => q2, limit: () => q2, lt: () => q2, in: () => q2,
      eq: (c, v) => { if (c === "status" && v === "review_required") parked = true; return q2; },
      gte: () => { gte = true; return q2; },
      update: (p) => { mode = "update"; updates.push(p); return q2; },
      maybeSingle: async () => {
        if (table === "leads") return { data: { quality }, error: null };
        if (table === "whatsapp_conversations") return { data: { id: "c1" }, error: null };
        return { data: { id: "e1" }, error: null };
      },
      then: (res, rej) => Promise.resolve(mode === "update" ? { error: null }
        : table === "whatsapp_message_events" ? { data: messages, error: null }
        : { data: gte || parked ? [] : events, error: null }).then(res, rej),
    };
    return q2;
  };
  return { from, updates };
}
const ev = (over = {}) => ({ id: "e1", lead_id: "l1", waba_id: "987654321", ctwa_clid: CLID, event_name: "LeadSubmitted",
  event_time: NOW / 1000 - 3600, value: null, currency: null, status: "pending", attempts: 0, lease_id: null, lease_until: null,
  created_at: new Date(NOW - 3600_000).toISOString(), ...over });

test("sender: unqualified young LeadSubmitted is neither sent nor changed", async () => {
  const sent = []; const db = fakeDb({ events: [ev()], messages: [first] });
  const s = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(sent.length, 0); assert.equal(db.updates.length, 0); assert.equal(s.held_unqualified, 1); assert.equal(s.examined, 0);
});
test("sender: qualified LeadSubmitted is sent", async () => {
  const sent = []; const db = fakeDb({ events: [ev()], messages: [first, stage(), text("Emirates Hills plot 12")] });
  const s = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(s.delivered, 1); assert.equal(sent.length, 1);
});
test("sender: rated good with no messages is sent; rated poor stays held", async () => {
  const sent = [];
  const good = await sendWhatsAppCapiEvents(fakeDb({ events: [ev()], quality: "good", messages: [first] }), { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(good.delivered, 1);
  const poor = await sendWhatsAppCapiEvents(fakeDb({ events: [ev()], quality: "poor", messages: [first] }), { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(poor.held_unqualified, 1); assert.equal(sent.length, 1);
});
test("sender: 7 days old and unqualified is marked skipped_unqualified and never sent", async () => {
  const sent = [];
  const old = ev({ created_at: new Date(NOW - 7 * 86400_000 - 1000).toISOString(), event_time: NOW / 1000 - 7 * 86400 - 1 });
  const db = fakeDb({ events: [old], messages: [first] });
  const s = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(s.skipped_unqualified, 1); assert.equal(sent.length, 0);
  assert.deepEqual(db.updates, [{ attempts: 5 }]); // parked: out of the queue, status unchanged, no alert
});
test("sender: dry run never writes the skip", async () => {
  const old = ev({ created_at: new Date(NOW - 8 * 86400_000).toISOString() });
  const db = fakeDb({ events: [old], messages: [first] });
  await sendWhatsAppCapiEvents(db, { clock: () => NOW });
  assert.equal(db.updates.length, 0);
});
test("sender: QualifiedLead and Purchase behave as before even with an empty conversation", async () => {
  const sent = [];
  const db = fakeDb({ events: [ev({ event_name: "QualifiedLead" }), ev({ id: "e2", event_name: "Purchase", value: "100", currency: "AED" })], messages: [] });
  const s = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => sent.push(p), clock: () => NOW });
  assert.equal(s.delivered, 2); assert.equal(s.held_unqualified, 0);
});
