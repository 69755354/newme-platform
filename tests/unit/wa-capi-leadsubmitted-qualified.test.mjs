import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLeadQualification, hasExplicitProjectNeed, planQualifiedSend, stripPrefill } from "../../src/lib/whatsapp-capi-qualify.mjs";
import { messageBody, messageBodyKind } from "../../src/lib/whatsapp-ctwa.mjs";
import { sendWhatsAppCapiEvents } from "../../scripts/whatsapp-capi-send.mjs";

const PREFILL = "Hi, I want to know more about a KNX smart home for my villa (Ref K2)";
const first = { direction: "inbound", message_type: "text", body: PREFILL };
const stage = (body = "Under construction (can wire) [stage_construction]") => ({ direction: "inbound", message_type: "interactive", body });
const text = (body) => ({ direction: "inbound", message_type: "text", body });
const q = (messages) => evaluateLeadQualification({ messages });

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
test("typed text without any stage answer and without a project need does not qualify", () => {
  assert.equal(q([first, text("Emirates Hills, plot 12 please call me")]).qualified, false);
  assert.equal(q([first, text("How much is the price?")]).qualified, false);
  assert.equal(q([first, text("smart home")]).qualified, false);
  assert.equal(q([first, text("I need wireless switches, Zigbee")]).qualified, false);
});
test("an image or a document qualifies", () => {
  assert.equal(q([first, { direction: "inbound", message_type: "image", body: null }]).reason, "media");
  assert.equal(q([first, { direction: "inbound", message_type: "document", body: null }]).reason, "media");
  assert.equal(q([first, { direction: "outbound", message_type: "image", body: null }]).qualified, false);
});
test("the sales rating is not part of this gate", () => {
  assert.equal(evaluateLeadQualification({ messages: [first], rating: "good" }).qualified, false);
  assert.equal(evaluateLeadQualification({ messages: [first], rating: "normal" }).qualified, false);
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
test("review findings: stage typed after the pre-filled sentence, whole Arabic stage phrases, full + property", () => {
  const p = "Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)";
  // the customer keeps the pre-filled sentence and adds the stage and the place in the same message
  assert.deepEqual(q([text(`${p} under construction, Al Barsha South 3`)]), { qualified: true, reason: "stage_and_text" });
  assert.equal(q([text(`${p} under construction`)]).qualified, false);
  // a stage phrase alone is never a place, whatever its length
  for (const only of ["مرحلة التصميم", "في مرحلة التصميم", "قيد الإنشاء", "تحت الإنشاء", "مرحلة البناء", "التجديد", "in the design stage", "Under construction (can wire)"]) {
    assert.equal(q([first, text(only)]).qualified, false, only);
  }
  assert.equal(q([first, text("مرحلة التصميم - الخوانيج الثانية")]).qualified, true);
  // "full <property>" keeps the property word
  for (const body of ["I need full house KNX", "I need full villa automation", "full apartment wiring please"]) assert.equal(hasExplicitProjectNeed(body), true, body);
  for (const body of ["full home automation", "full automation", "full system price"]) assert.equal(hasExplicitProjectNeed(body), false, body);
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

// ---- explicit project need ----
const NEW_PREFILL = "Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)";
test("the pre-filled sentence never counts as a project need, with or without its Ref tail", () => {
  for (const p of [NEW_PREFILL, PREFILL, "Hi NewMe, I'd like to know more about smart home for my villa.", "Hi NewMe, I'd like to know more about smart home for my villa",
    "hi newme i would like to know more about smart home for my villa", "Hi, I want to know more about a KNX smart home for my villa",
    "Hi NewMe, I'd like to know more ahi. Janbout smart home for my villa. (Ref OS)"]) {
    assert.equal(stripPrefill(p), "", p);
    assert.deepEqual(q([text(p)]), { qualified: false, reason: "none" }, p);
  }
  assert.equal(q([text(NEW_PREFILL), text("Hi NewMe, I'd like to know more about smart home for my villa. Hello?")]).qualified, false);
});
test("an explicit project need qualifies without a place or drawings", () => {
  const yes = ["My new villa needs wired KNX for the whole house, please quote", "I need KNX for my villa", "home automation for a 5 bedroom house",
    "We are building an office and want full automation", "whole villa lighting control", "Please send me a quotation", "Can you do a site visit this week?",
    "can someone visit my villa", "أريد نظام سمارت لفيلتي", "احتاج بيت ذكي كامل للفيلا", "ممكن عرض سعر", "أريد معاينة الموقع", "نظام KNX سلكي لشقتي"];
  for (const body of yes) assert.deepEqual(q([text(NEW_PREFILL), text(body)]), { qualified: true, reason: "project_need" }, body);
  // the need written right after the pre-filled sentence in the same message, and spread over two short messages
  assert.equal(q([text(`${NEW_PREFILL} It is a new villa, whole house wired KNX`)]).reason, "project_need");
  assert.equal(q([text(NEW_PREFILL), text("I have a villa"), text("need full KNX")]).reason, "project_need");
});
test("vague or single-product messages are not a project need", () => {
  const no = ["hello", "price?", "how much", "smart home", "I want smart home", "KNX?", "I have a villa", "send details", "one smart lock price",
    "بيت ذكي", "كم السعر", "مرحبا", "أريد مفاتيح لاسلكي", "wireless for my villa", "تثبيت"];
  for (const body of no) assert.equal(hasExplicitProjectNeed(body), false, body);
  for (const body of no) assert.equal(q([text(NEW_PREFILL), text(body)]).qualified, false, body);
  assert.equal(q([{ direction: "outbound", message_type: "text", body: "Please send a quotation for my villa KNX" }]).qualified, false);
});

test("Meta's form hand-off message is not hand-typed: no stage, no place, no project need from the form answers", () => {
  const handoff = "Hello! I filled out your form and would like to know more about your business. Full name: Test Person Phone number: 000 What Type of Property Do You Have?: Villa Project stage: Under construction Which system?: KNX wired whole home Community: Example Hills";
  assert.equal(stripPrefill(handoff), "");
  assert.equal(q([text(handoff)]).qualified, false);
  assert.equal(q([text(handoff), stage()]).qualified, false);
  assert.equal(q([text(handoff), stage(), text("Example Hills, street 4")]).qualified, true);
  assert.equal(q([text("Ciao! Ho compilato il tuo modulo e vorrei avere maggiori informazioni. Full name: Test Person Tipo: villa KNX")]).qualified, false);
});

// ---- sender, against an in-memory database that keeps state between runs ----
const NOW = Date.parse("2026-12-30T12:00:00Z");
const MIN = 60_000;
const CLID = "AfcT3sTcLiCkId_abc-123XYZ";
function memoryDb({ events, messages = [], failMessages = false }) {
  const tables = { whatsapp_capi_events: events, whatsapp_conversations: [{ id: "c1", lead_id: "l1", waba_id: "987654321" }], whatsapp_message_events: messages, leads: [{ id: "l1", quality: null, phone: null }] };
  const updates = [];
  const from = (table) => {
    const filters = []; let patch = null; let max = Infinity; let sort = null;
    const rows = () => {
      let out = tables[table].filter((r) => filters.every((f) => f(r)));
      if (sort) out = out.slice().sort((x, y) => (String(x[sort.c]) < String(y[sort.c]) ? -1 : 1) * (sort.asc ? 1 : -1));
      return out.slice(0, max);
    };
    const run = () => {
      if (table === "whatsapp_message_events" && failMessages) return { data: null, error: { message: "down" } };
      const hit = rows();
      if (patch) { for (const r of hit) Object.assign(r, patch); updates.push({ table, patch, ids: hit.map((r) => r.id) }); }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const q2 = {
      select: () => q2, update: (p) => { patch = p; return q2; },
      eq: (c, v) => { filters.push((r) => r[c] === v); return q2; },
      in: (c, v) => { filters.push((r) => v.includes(r[c])); return q2; },
      lt: (c, v) => { filters.push((r) => r[c] < v); return q2; },
      gte: (c, v) => { filters.push((r) => r[c] >= v); return q2; },
      order: (c, o = {}) => { sort = { c, asc: o.ascending !== false }; return q2; },
      limit: (n) => { max = n; return q2; },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: r.data[0] ?? null, error: null }; },
      then: (res, rej) => Promise.resolve(run()).then(res, rej),
    };
    return q2;
  };
  return { from, updates, tables };
}
const ev = (over = {}) => ({ id: "e1", lead_id: "l1", waba_id: "987654321", ctwa_clid: CLID, event_name: "LeadSubmitted",
  event_time: NOW / 1000 - 60, value: null, currency: null, status: "pending", attempts: 0, lease_id: null, lease_until: null,
  created_at: new Date(NOW - 60_000).toISOString(), ...over });
let seq = 0;
const msg = (at, message_type, body = null, direction = "inbound") => ({ id: `m${++seq}`, conversation_id: "c1", direction, message_type, body, occurred_at: new Date(at).toISOString() });
/** One conversation, one queued LeadSubmitted; run() is one pass of the sender at the given time. */
function scenario(initial = [msg(NOW - 60_000, "text", NEW_PREFILL)]) {
  const db = memoryDb({ events: [ev()], messages: [...initial] });
  const sent = [];
  const run = (at) => sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => at });
  const say = (at, type, body) => db.tables.whatsapp_message_events.push(msg(at, type, body));
  return { db, sent, run, say, event: () => db.tables.whatsapp_capi_events[0] };
}

test("scenario 1: only the pre-filled sentence -> sent 0 times, event stays pending", async () => {
  const s = scenario();
  for (const at of [NOW, NOW + 5 * MIN, NOW + 10 * MIN, NOW + 3 * 86400_000]) {
    const summary = await s.run(at);
    assert.equal(summary.held_unqualified, 1); assert.equal(summary.examined, 0); assert.equal(summary.errors, 0);
  }
  assert.equal(s.sent.length, 0); assert.equal(s.db.updates.length, 0);
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 0);
});
test("scenario 2: only the stage is chosen -> sent 0 times", async () => {
  const s = scenario();
  s.say(NOW + MIN, "interactive", "Under construction (can wire) [stage_construction]");
  for (const at of [NOW + 2 * MIN, NOW + 7 * MIN, NOW + 12 * MIN]) assert.equal((await s.run(at)).held_unqualified, 1);
  assert.equal(s.sent.length, 0); assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 0);
});
test("scenario 3: stage first, the place more than 5 minutes (one sender run) later -> sent exactly once", async () => {
  const s = scenario();
  s.say(NOW + MIN, "interactive", "Under construction (can wire) [stage_construction]");
  assert.equal((await s.run(NOW + 2 * MIN)).held_unqualified, 1);
  assert.equal((await s.run(NOW + 7 * MIN)).held_unqualified, 1);
  assert.equal(s.sent.length, 0);
  s.say(NOW + 9 * MIN, "text", "Dubai Hills Estate, Sidra 2");
  const summary = await s.run(NOW + 12 * MIN);
  assert.equal(summary.delivered, 1); assert.equal(summary.held_unqualified, 0);
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].data[0].event_name, "LeadSubmitted");
  assert.equal(s.event().status, "delivered");
  for (const at of [NOW + 17 * MIN, NOW + 22 * MIN]) await s.run(at);
  assert.equal(s.sent.length, 1);
});
test("scenario 4a: the customer states a concrete project need -> sent once", async () => {
  const s = scenario();
  assert.equal((await s.run(NOW)).held_unqualified, 1);
  s.say(NOW + 2 * MIN, "text", "My new villa needs wired KNX for the whole house, please quote");
  assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
  await s.run(NOW + 10 * MIN);
  assert.equal(s.sent.length, 1);
});
test("scenario 4b: the customer sends a drawing (image or file) -> sent once", async () => {
  for (const type of ["image", "document"]) {
    const s = scenario();
    assert.equal((await s.run(NOW)).held_unqualified, 1);
    s.say(NOW + 2 * MIN, type);
    assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
    await s.run(NOW + 10 * MIN);
    assert.equal(s.sent.length, 1, type);
  }
});
test("scenario 5: after it was sent, more chat and more drawings never send it again", async () => {
  const s = scenario();
  s.say(NOW + MIN, "document");
  assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
  s.say(NOW + 6 * MIN, "text", "Here is the villa floor plan, full KNX please quote");
  s.say(NOW + 7 * MIN, "document"); s.say(NOW + 8 * MIN, "image");
  s.say(NOW + 9 * MIN, "interactive", "Design stage [stage_design]");
  for (const at of [NOW + 10 * MIN, NOW + 15 * MIN, NOW + 86400_000]) {
    const summary = await s.run(at);
    assert.equal(summary.delivered, 0); assert.equal(summary.examined, 0);
  }
  assert.equal(s.sent.length, 1); assert.equal(s.event().status, "delivered"); assert.equal(s.event().attempts, 1);
});

test("sender: still unqualified after 7 days is parked once (skipped_unqualified), never sent, and raises no alert counter", async () => {
  const s = scenario();
  assert.equal((await s.run(NOW + 6 * 86400_000)).held_unqualified, 1);
  const summary = await s.run(NOW + 7 * 86400_000 + MIN);
  assert.equal(summary.skipped_unqualified, 1); assert.equal(s.sent.length, 0);
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 5);
  const later = await s.run(NOW + 8 * 86400_000);
  assert.deepEqual([later.skipped_unqualified, later.held_unqualified, later.exhausted, later.review_pending, later.review_required, later.errors, later.failed], [0, 0, 0, 0, 0, 0, 0]);
  // a late answer does not revive a parked event
  s.say(NOW + 8 * 86400_000, "image");
  await s.run(NOW + 8 * 86400_000 + MIN);
  assert.equal(s.sent.length, 0);
});
test("sender: qualifying on day 6 is still sent", async () => {
  const s = scenario();
  await s.run(NOW + 5 * 86400_000);
  s.say(NOW + 6 * 86400_000, "image");
  assert.equal((await s.run(NOW + 6 * 86400_000 + MIN)).delivered, 1);
});
test("sender: a failed message read holds the event, even past 7 days (no send, no parking)", async () => {
  const db = memoryDb({ events: [ev()], messages: [msg(NOW, "image")], failMessages: true });
  const sent = [];
  const summary = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => NOW + 9 * 86400_000 });
  assert.equal(summary.held_unqualified, 1); assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
});
test("sender: a sales rating alone does not release LeadSubmitted", async () => {
  const s = scenario();
  s.db.tables.leads[0].quality = "good";
  assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1);
  assert.equal(s.sent.length, 0);
});
test("sender: dry run never writes", async () => {
  const db = memoryDb({ events: [ev({ created_at: new Date(NOW - 8 * 86400_000).toISOString() })], messages: [msg(NOW, "text", NEW_PREFILL)] });
  const summary = await sendWhatsAppCapiEvents(db, { clock: () => NOW });
  assert.equal(summary.skipped_unqualified, 1); assert.equal(db.updates.length, 0);
});
test("sender: QualifiedLead and Purchase behave as before even with an empty conversation, and held events do not use up the batch", async () => {
  const sent = [];
  const db = memoryDb({ events: [ev(), ev({ id: "e2", event_name: "QualifiedLead" }), ev({ id: "e3", event_name: "Purchase", value: "100", currency: "AED" })], messages: [] });
  const s = await sendWhatsAppCapiEvents(db, { execute: true, limit: 2, send: async (p) => { sent.push(p); }, clock: () => NOW });
  assert.equal(s.delivered, 2); assert.equal(s.held_unqualified, 1);
  assert.deepEqual(sent.map((p) => p.data[0].event_name).sort(), ["Purchase", "QualifiedLead"]);
});
