import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLeadQualification, hasConfirmedDrawing, hasExplicitProjectNeed, isDrawingConfirmationNote, isPlaceText, planQualifiedSend, stripPrefill } from "../../src/lib/whatsapp-capi-qualify.mjs";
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
test("a short typed text after the stage answer qualifies only when it is a known place name", () => {
  // corrected 12-22: the old assertion refused every text under 8 characters, which also refused "JVC" and "Mirdif"
  assert.equal(q([first, stage(), text("Hills")]).qualified, false);
  for (const body of ["ok", "yes", "Hello", "تمام", "12345"]) assert.equal(q([first, stage(), text(body)]).qualified, false, body);
  for (const body of ["JVC", "jvc", "Mirdif", "دبي", "RAK", "Al Ain", "العين", "Yas", "DSO", "بالشارقة"]) assert.deepEqual(q([first, stage(), text(body)]), { qualified: true, reason: "stage_and_text" }, body);
});
test("typed text without any stage answer and without a project need does not qualify", () => {
  assert.equal(q([first, text("Emirates Hills, plot 12 please call me")]).qualified, false);
  assert.equal(q([first, text("How much is the price?")]).qualified, false);
  assert.equal(q([first, text("smart home")]).qualified, false);
  assert.equal(q([first, text("I need wireless switches, Zigbee")]).qualified, false);
});
test("an image or a document never qualifies by itself, with a stage answer or with project words", () => {
  // corrected 12-22 (first review): the old assertion took any attachment for drawings (an unrelated photo, a CV).
  // corrected 12-22 (second review): "attachment + stage answer" and "attachment + project words" were asserted as qualified (reason
  // "media"). Only the type of an attachment is stored, so a floor plan cannot be told from an unrelated photo: an attachment now
  // counts only after a member of staff confirms it with a lead note DRAWING_CONFIRMED (tests further down).
  const image = { direction: "inbound", message_type: "image", body: null };
  const file = { direction: "inbound", message_type: "document", body: null };
  assert.equal(q([first, image]).qualified, false);
  assert.equal(q([first, file]).qualified, false);
  assert.equal(q([first, image, text("Thank you")]).qualified, false);
  assert.equal(q([first, stage(), image]).qualified, false);
  assert.equal(q([first, file, stage()]).qualified, false);
  assert.equal(q([first, file, text("this is the floor plan")]).qualified, false);
  assert.equal(q([first, image, text("my villa")]).qualified, false);
  assert.equal(q([first, image, text("مخطط الفيلا")]).qualified, false);
  assert.equal(q([first, { direction: "outbound", message_type: "image", body: null }, stage()]).qualified, false);
  // the words still qualify by themselves when they meet rule 1 or rule 3, with or without the attachment
  assert.equal(q([first, stage(), image, text("JVC")]).reason, "stage_and_text");
  assert.equal(q([first, image, text("Please quote full villa KNX")]).reason, "project_need");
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
function memoryDb({ events, messages = [], notes = [], failMessages = false, failNotes = false }) {
  const tables = { whatsapp_capi_events: events, whatsapp_conversations: [{ id: "c1", lead_id: "l1", waba_id: "987654321" }], whatsapp_message_events: messages, follow_up_logs: notes, leads: [{ id: "l1", quality: null, phone: null }] };
  const updates = []; const reads = [];
  const from = (table) => {
    const filters = []; let patch = null; let max = Infinity; let sort = null;
    const rows = () => {
      let out = tables[table].filter((r) => filters.every((f) => f(r)));
      if (sort) out = out.slice().sort((x, y) => (String(x[sort.c]) < String(y[sort.c]) ? -1 : 1) * (sort.asc ? 1 : -1));
      return out.slice(0, max);
    };
    const run = () => {
      if (table === "whatsapp_message_events" && failMessages) return { data: null, error: { message: "down" } };
      if (table === "follow_up_logs" && failNotes) return { data: null, error: { message: "down" } };
      if (!patch) reads.push(table);
      const hit = rows();
      if (patch) { for (const r of hit) Object.assign(r, patch); updates.push({ table, patch, ids: hit.map((r) => r.id) }); }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const q2 = {
      select: () => q2, update: (p) => { patch = p; return q2; },
      eq: (c, v) => { filters.push((r) => r[c] === v); return q2; },
      in: (c, v) => { filters.push((r) => v.includes(r[c])); return q2; },
      // PostgreSQL ILIKE: % any run, _ any one character, case-insensitive
      ilike: (c, v) => { const re = new RegExp(`^${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, "[\\s\\S]*").replace(/_/g, "[\\s\\S]")}$`, "i"); filters.push((r) => typeof r[c] === "string" && re.test(r[c])); return q2; },
      lt: (c, v) => { filters.push((r) => r[c] < v); return q2; },
      gte: (c, v) => { filters.push((r) => r[c] >= v); return q2; },
      order: (c, o = {}) => { sort = { c, asc: o.ascending !== false }; return q2; },
      limit: (n) => { max = n; return q2; },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: r.data[0] ?? null, error: null }; },
      then: (res, rej) => Promise.resolve(run()).then(res, rej),
    };
    return q2;
  };
  return { from, updates, reads, tables };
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
  // A lead note as public.record_lead_note_atomic writes it (contact_type 'note', the signed-in employee, the time it was written).
  const note = (at, summary, over = {}) => db.tables.follow_up_logs.push({ id: `n${++seq}`, lead_id: "l1", user_id: "staff-1", contact_type: "note", summary, contact_time: new Date(at).toISOString(), ...over });
  return { db, sent, run, say, note, event: () => db.tables.whatsapp_capi_events[0] };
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
test("scenario 4b: the customer sends a drawing (image or file) -> held until a member of staff confirms it, then sent once", async () => {
  // corrected 12-22 (second review): this used to assert that a stage answer after the attachment released the event. A stage answer says
  // nothing about what the attachment is; only the staff note DRAWING_CONFIRMED written after the attachment does.
  for (const type of ["image", "document"]) {
    const s = scenario();
    assert.equal((await s.run(NOW)).held_unqualified, 1);
    s.say(NOW + MIN, type);
    assert.equal((await s.run(NOW + 2 * MIN)).held_unqualified, 1); // corrected 12-22: an attachment alone is not a drawing
    s.say(NOW + 3 * MIN, "interactive", "Design stage [stage_design]");
    assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1);
    assert.equal(s.sent.length, 0, type);
    s.note(NOW + 6 * MIN, "DRAWING_CONFIRMED");
    const summary = await s.run(NOW + 10 * MIN);
    assert.equal(summary.delivered, 1); assert.equal(summary.drawing_confirmed, 1);
    await s.run(NOW + 15 * MIN);
    assert.equal(s.sent.length, 1, type);
  }
});
test("scenario 5: after it was sent, more chat and more drawings never send it again", async () => {
  const s = scenario();
  s.say(NOW + MIN, "interactive", "Renovation [stage_renovation]");
  s.say(NOW + MIN + 1, "document");
  // corrected 12-22 (second review): stage + file no longer sends it; here the staff confirmation does
  assert.equal((await s.run(NOW + 3 * MIN)).held_unqualified, 1);
  s.note(NOW + 4 * MIN, "DRAWING_CONFIRMED");
  assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
  s.say(NOW + 6 * MIN, "text", "Here is the villa floor plan, full KNX please quote");
  s.say(NOW + 7 * MIN, "document"); s.say(NOW + 8 * MIN, "image");
  s.say(NOW + 9 * MIN, "interactive", "Design stage [stage_design]");
  s.note(NOW + 9 * MIN, "DRAWING_CONFIRMED"); // a second confirmation changes nothing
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
  s.say(NOW + 6 * 86400_000 - MIN, "interactive", "Moved in [stage_moved_in]");
  s.say(NOW + 6 * 86400_000, "image");
  // corrected 12-22 (second review): stage + image used to be enough; now the typed place is what qualifies on day 6
  assert.equal((await s.run(NOW + 6 * 86400_000 + MIN)).held_unqualified, 1);
  s.say(NOW + 6 * 86400_000 + 2 * MIN, "text", "Al Furjan");
  assert.equal((await s.run(NOW + 6 * 86400_000 + 3 * MIN)).delivered, 1);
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

// ---- 12-22 review: counter-examples. Each scenario is one conversation run through the sender several times. ----
const STAGE = ["interactive", "Under construction (can wire) [stage_construction]"];
/** Runs the sender after every message and twice more afterwards; returns how many LeadSubmitted events went out. */
async function sentCount(steps) {
  const s = scenario();
  let at = NOW;
  await s.run(at);
  // ["note", text] is a member of staff writing a lead note; everything else is a message from the customer.
  for (const [type, body] of steps) { at += 6 * MIN; if (type === "note") s.note(at, body); else s.say(at, type, body); at += MIN; await s.run(at); }
  for (const later of [at + 5 * MIN, at + 86400_000]) await s.run(later);
  return s.sent.length;
}
test("review scenarios 1-8: the eight cases the live version f23d330d got wrong", async () => {
  // a short place name after the stage answer -> exactly once
  assert.equal(await sentCount([STAGE, ["text", "JVC"]]), 1);
  assert.equal(await sentCount([STAGE, ["text", "Mirdif"]]), 1);
  assert.equal(await sentCount([STAGE, ["text", "دبي"]]), 1);
  // courtesy, a general price question, a refusal -> never
  assert.equal(await sentCount([STAGE, ["text", "Thank you"]]), 0);
  assert.equal(await sentCount([STAGE, ["text", "How much?"]]), 0);
  assert.equal(await sentCount([["text", "I don't need a quotation"]]), 0);
  assert.equal(await sentCount([STAGE, ["text", "No need for a quotation, thanks"]]), 0);
  // an unrelated photo, a job seeker's CV -> never
  assert.equal(await sentCount([["image", null]]), 0);
  assert.equal(await sentCount([["image", null], ["text", "Nice"]]), 0);
  assert.equal(await sentCount([["document", null]]), 0);
  assert.equal(await sentCount([["text", "Please find my CV, I am looking for a job in Dubai"], ["document", null]]), 0);
  assert.equal(await sentCount([STAGE, ["text", "أبحث عن وظيفة في دبي"], ["document", null]]), 0);
});
test("review scenarios 9-13: delayed answers and repeats", async () => {
  assert.equal(await sentCount([]), 0);                                              // 9 only the pre-filled sentence
  assert.equal(await sentCount([STAGE]), 0);                                         // 10 only the stage
  assert.equal(await sentCount([STAGE, ["text", "Dubai Hills Estate, Sidra 2"]]), 1); // 11 the place one sender run later
  assert.equal(await sentCount([STAGE, ["text", "JVC"], ["text", "JVC"], ["image", null], ["text", "Mirdif"], STAGE]), 1); // 12 repeats after it was sent
  assert.equal(await sentCount([["text", "Thank you"], ["text", "How much?"], STAGE, ["text", "Al Barsha"]]), 1); // 13 unqualified chat first, qualified later
});
test("a place without a stage answer never qualifies", async () => {
  for (const body of ["JVC", "Mirdif", "دبي", "Dubai Hills Estate, Sidra 2", "Abu Dhabi", "villa 12, street 4, Al Barsha South"]) {
    assert.deepEqual(q([first, text(body)]), { qualified: false, reason: "none" }, body);
    assert.equal(await sentCount([["text", body]]), 0, body);
  }
});
test("what counts as a place after the stage answer", () => {
  const yes = ["JVC", "Mirdif", "دبي", "in JVC", "Thank you, it is in Arabian Ranches", "Sobha Hartland", "plot 55", "شارع 12", "منطقة الورقاء", "Wasl Gate phase 4", "Khalifa City A", "abudhabi", "Sharja"];
  const no = ["Thank you", "Thanks a lot", "How much?", "How much is it", "What is the price", "price please", "ok", "Hello", "Hi good morning", "yes please", "I want smart home",
    "send details", "send me the catalogue please", "Not interested", "I don't need it", "No need, thanks", "wrong number", "شكرا", "كم السعر", "السلام عليكم", "لا أريد", "غير مهتم", "Can you call me?", "what areas do you cover?", "اين موقعكم", "Where is your showroom", "I will send later", "call me tomorrow", "ok thanks i will visit showroom"];
  for (const body of yes) { assert.equal(isPlaceText(body), true, body); assert.equal(q([first, stage(), text(body)]).qualified, true, body); }
  for (const body of no) { assert.equal(isPlaceText(body), false, body); assert.equal(q([first, stage(), text(body)]).qualified, false, body); }
});
test("a refusal is not a project need; a job seeker never qualifies", () => {
  for (const body of ["I don't need a quotation", "No need for a quotation", "not interested in a site visit", "we do not want any quotation now", "لا أريد عرض سعر", "مش محتاج عرض سعر", "I don't want KNX for my villa"]) {
    assert.equal(hasExplicitProjectNeed(body), false, body);
    assert.equal(q([text(NEW_PREFILL), text(body)]).qualified, false, body);
  }
  // only the declining sentence is left out
  assert.equal(hasExplicitProjectNeed("No thanks, wrong person. My brother needs KNX for his villa"), true);
  for (const body of ["I am looking for a job, I know KNX and villa automation", "Any vacancy? I do home automation for villas", "أبحث عن وظيفة فني KNX للفلل"]) {
    assert.equal(q([text(NEW_PREFILL), stage(), text(body), { direction: "inbound", message_type: "document", body: null }, text("Dubai")]).qualified, false, body);
  }
});
test("typed stage words are whole words", () => {
  assert.equal(q([first, text("I am an interior designer"), text("JVC")]).qualified, false);
  assert.equal(q([first, text("reconstruction company"), text("Mirdif")]).qualified, false);
  assert.equal(q([first, text("design stage"), text("JVC")]).qualified, true);
});

test("review follow-up: resume as a verb, an affirmative request after a declined option, requests split over two messages", () => {
  assert.equal(q([text(NEW_PREFILL), text("We will resume construction next month. Please quote full villa KNX")]).qualified, true);
  assert.equal(hasExplicitProjectNeed("We will resume next month. Please quote full villa KNX"), true);
  assert.equal(q([text(NEW_PREFILL), stage(), text("work will resume in March"), text("JVC")]).qualified, true);
  for (const body of ["Please find my resume attached", "sending my resume", "resume attached", "my CV"]) {
    assert.equal(q([text(NEW_PREFILL), stage(), text(body), { direction: "inbound", message_type: "document", body: null }, text("Dubai")]).qualified, false, body);
  }
  for (const body of ["I do not want a site visit but please send a quotation", "I do not need wireless switches but I need full villa KNX", "لا أريد زيارة لكن أريد عرض سعر"]) {
    assert.equal(hasExplicitProjectNeed(body), true, body);
  }
  assert.equal(hasExplicitProjectNeed("I do not want a quotation but thanks"), false);
  assert.equal(q([text(NEW_PREFILL), text("I need smart"), text("home for my villa")]).reason, "project_need");
  assert.equal(q([text(NEW_PREFILL), text("Can you arrange a site"), text("visit")]).reason, "project_need");
});

// ---- the second reviewer's 16 conversations (12-22 02:10), each run through the sender. The inputs are the reviewer's own, unchanged.
// Reviewer's wording of each row (customer sends -> times LeadSubmitted must go out):
//  1 只发广告预填句（Ref IB） 0 | 2 只选 Under construction 0 | 3 选施工阶段，6分钟后补 Dubai Hills Estate 1
//  4 My new villa needs whole-villa wired KNX. Please quote. 1 | 5 发真实别墅平面图，重复发送，再说 Thank you 1
//  6 选施工阶段后发 JVC 1 | 7 选施工阶段后发 Mirdif 1 | 8 选施工阶段后发 دبي 1 | 9 选施工阶段后发 Thank you 0
//  10 选施工阶段后发 How much? 0 | 11 No quote needed, thank you. 0 | 12 只发与工程无关的照片 0 | 13 只发求职简历 CV.pdf 0
//  14 只发 JVC 0 | 15 只发 Mirdif 0 | 16 只发 دبي 0
const PLAN = ["image", null];     // a floor plan arrives as an image: only the type is stored
const CONFIRM = ["note", "DRAWING_CONFIRMED"];
test("the reviewer's 16 conversations (inputs unchanged)", async () => {
  const cases = [
    [1, [], 0],
    [2, [STAGE], 0],
    [3, [STAGE, ["text", "Dubai Hills Estate"]], 1],                                     // the place 6 minutes (one sender run) later
    [4, [["text", "My new villa needs whole-villa wired KNX. Please quote."]], 1],
    // 5 is asserted in its own test below: the plan, the plan again, "Thank you" - nothing added to what the customer sends.
    [6, [STAGE, ["text", "JVC"]], 1],
    [7, [STAGE, ["text", "Mirdif"]], 1],
    [8, [STAGE, ["text", "دبي"]], 1],
    [9, [STAGE, ["text", "Thank you"]], 0],
    [10, [STAGE, ["text", "How much?"]], 0],
    [11, [["text", "No quote needed, thank you."]], 0],
    [12, [["image", null]], 0],                                                          // a photo, nothing else
    [13, [["document", null]], 0],                                                       // CV.pdf, nothing else (file names are not stored)
    [14, [["text", "JVC"]], 0],
    [15, [["text", "Mirdif"]], 0],
    [16, [["text", "دبي"]], 0],
  ];
  for (const [n, steps, want] of cases) assert.equal(await sentCount(steps), want, `conversation ${n}`);
});
test("reviewer's conversation 5 and 'only the floor plan, sent twice': 0 before a person confirms, exactly 1 after, still 1 after repeats", async () => {
  // 12-22: PR #636 had added the sentence "Here is the floor plan of my villa" to this conversation. That changed the reviewer's test and is
  // taken back: the customer sends only the plan, the plan again, and "Thank you". The program stores only that an image arrived, so it
  // cannot know it is a plan (conversation 12, an unrelated photo, looks the same). The reviewer's expected 1 is therefore reached in two
  // steps, as agreed with the reviewer (02:31): 0 until a member of staff confirms the drawing, exactly 1 after, never a second one.
  const s = scenario();
  let at = NOW;
  await s.run(at);
  for (const [type, body] of [PLAN, PLAN, ["text", "Thank you"]]) { at += 6 * MIN; s.say(at, type, body); at += MIN; await s.run(at); }
  for (const later of [at + 5 * MIN, at + 86400_000]) assert.equal((await s.run(later)).held_unqualified, 1);
  assert.equal(s.sent.length, 0, "before the confirmation");
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 0);
  at += 86400_000 + 30 * MIN;
  s.note(at, "DRAWING_CONFIRMED");
  const released = await s.run(at + MIN);
  assert.equal(released.delivered, 1); assert.equal(released.drawing_confirmed, 1);
  assert.equal(s.sent.length, 1, "after the confirmation"); assert.equal(s.sent[0].data[0].event_name, "LeadSubmitted");
  // the customer sends the plan again, says thanks again, staff confirm again: still one
  for (const [type, body] of [PLAN, ["text", "Thank you"], CONFIRM, PLAN]) { at += 6 * MIN; if (type === "note") s.note(at, body); else s.say(at, type, body); at += MIN; await s.run(at); }
  await s.run(at + 86400_000);
  assert.equal(s.sent.length, 1, "after repeats"); assert.equal(s.event().status, "delivered"); assert.equal(s.event().attempts, 1);
  // the same through the step helper: plan twice -> 0; plan twice then the confirmation -> 1; with more repeats after it -> 1
  assert.equal(await sentCount([PLAN, PLAN]), 0);
  assert.equal(await sentCount([PLAN, PLAN, ["text", "Thank you"]]), 0);
  assert.equal(await sentCount([PLAN, PLAN, CONFIRM]), 1);
  assert.equal(await sentCount([PLAN, PLAN, ["text", "Thank you"], CONFIRM, PLAN, PLAN, ["text", "Thank you"], CONFIRM]), 1);
});
test("the reviewer's 3 added counter-examples (02:21): after the stage answer an unrelated photo, a CV, a request for the company profile -> 0", async () => {
  assert.equal(await sentCount([STAGE, ["image", null]]), 0);      // 选施工阶段后发无关照片
  assert.equal(await sentCount([STAGE, ["document", null]]), 0);   // 选施工阶段后发简历
  // 选施工阶段后要求公司介绍 (the reviewer gave no exact sentence; several wordings, English and Arabic)
  for (const body of ["Please send me your company profile", "Company profile please", "Can you introduce your company?", "Send me the company introduction", "I want to know about your company",
    "Tell me more about NewMe", "share your portfolio and website", "أرسل لي ملف الشركة", "نبذة عن الشركة", "ممكن بروفايل الشركة"]) {
    assert.equal(await sentCount([STAGE, ["text", body]]), 0, body);
    assert.equal(isPlaceText(body), false, body);
  }
  // with the attachment as well, and in the other order
  assert.equal(await sentCount([STAGE, ["text", "Please send me your company profile"], ["document", null]]), 0);
  assert.equal(await sentCount([["image", null], STAGE]), 0);
  assert.equal(await sentCount([STAGE, ["image", null], ["image", null], ["text", "Thank you"]]), 0);
  assert.equal(await sentCount([["document", null], ["text", "CV.pdf"]]), 0);
  // a place after the request still qualifies through the words (rule 1), not through the attachment
  assert.equal(await sentCount([STAGE, ["text", "Please send me your company profile"], ["text", "JVC"]]), 1);
});
test("what does not count as a drawing confirmation -> 0", async () => {
  // the sales rating good, no confirmation
  for (const quality of ["good", "normal"]) {
    const s = scenario();
    s.db.tables.leads[0].quality = quality;
    s.say(NOW + MIN, "image"); s.say(NOW + 2 * MIN, "interactive", STAGE[1]);
    for (const at of [NOW + 5 * MIN, NOW + 86400_000]) assert.equal((await s.run(at)).held_unqualified, 1);
    assert.equal(s.sent.length, 0, quality);
  }
  // the customer types the word in the chat
  assert.equal(await sentCount([PLAN, ["text", "DRAWING_CONFIRMED"]]), 0);
  assert.equal(await sentCount([STAGE, PLAN, ["text", "DRAWING_CONFIRMED"], ["text", "drawing_confirmed"]]), 0);
  for (const body of ["DRAWING_CONFIRMED", "drawing confirmed", "Drawings confirmed!"]) assert.equal(isPlaceText(body), false, body); // not an unknown place name either
  // the confirmation was written before the attachment arrived
  assert.equal(await sentCount([CONFIRM, PLAN]), 0);
  assert.equal(await sentCount([CONFIRM, PLAN, PLAN, ["text", "Thank you"]]), 0);
  // a confirmation with no attachment in the conversation at all
  assert.equal(await sentCount([CONFIRM]), 0);
  assert.equal(await sentCount([STAGE, CONFIRM]), 0);
  // other words in the same note
  for (const body of ["DRAWING_CONFIRMED by Tanya", "ok DRAWING_CONFIRMED", "DRAWING_CONFIRMED.", "DRAWING CONFIRMED", "DRAWING_CONFIRMED\nvilla in JVC", "not DRAWING_CONFIRMED", "DRAWING_CONFIRMED?", "DRAWING_CONFIRMEDX", "drawing confirmed"]) {
    assert.equal(await sentCount([PLAN, ["note", body]]), 0, body);
  }
  // not a note (a logged call), a note with no author, a note on another lead, an outbound attachment, a video or voice message
  for (const over of [{ contact_type: "call" }, { contact_type: "import_note" }, { user_id: null }, { lead_id: "l2" }]) {
    const s = scenario();
    s.say(NOW + MIN, "image"); s.note(NOW + 2 * MIN, "DRAWING_CONFIRMED", over);
    assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1); assert.equal(s.sent.length, 0, JSON.stringify(over));
  }
  {
    const s = scenario();
    s.db.tables.whatsapp_message_events.push(msg(NOW + MIN, "image", null, "outbound"));
    s.note(NOW + 2 * MIN, "DRAWING_CONFIRMED");
    assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1); assert.equal(s.sent.length, 0);
  }
  for (const type of ["video", "audio", "sticker", "location"]) assert.equal(await sentCount([[type, null], CONFIRM]), 0, type);
  // a note written at the very second the attachment arrived is not "after"
  {
    const s = scenario();
    s.say(NOW + MIN, "document"); s.note(NOW + MIN, "DRAWING_CONFIRMED");
    assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1); assert.equal(s.sent.length, 0);
  }
});
test("what does count as a drawing confirmation -> exactly 1", async () => {
  for (const body of ["DRAWING_CONFIRMED", "drawing_confirmed", "Drawing_Confirmed", "  DRAWING_CONFIRMED  ", "DRAWING_CONFIRMED\n"]) assert.equal(await sentCount([PLAN, ["note", body]]), 1, body);
  assert.equal(await sentCount([["document", null], CONFIRM]), 1);
  // an early (invalid) confirmation, then the plan, then a valid one; and a plan before and after one confirmation
  assert.equal(await sentCount([CONFIRM, PLAN, CONFIRM]), 1);
  assert.equal(await sentCount([PLAN, CONFIRM, PLAN, CONFIRM, PLAN]), 1);
  // already sent through the words: a later plan and confirmation do not send a second one
  assert.equal(await sentCount([STAGE, ["text", "JVC"], PLAN, CONFIRM]), 1);
  // the confirmation stands even next to words that would not qualify
  assert.equal(await sentCount([STAGE, PLAN, ["text", "Thank you"], CONFIRM]), 1);
  assert.equal(isDrawingConfirmationNote({ contact_type: "note", user_id: "u", summary: "DRAWING_CONFIRMED", contact_time: "2026-12-22T00:00:00Z" }), true);
  assert.equal(isDrawingConfirmationNote({ contact_type: "note", user_id: "", summary: "DRAWING_CONFIRMED" }), false);
  const at = (t) => new Date(NOW + t).toISOString();
  const image = { direction: "inbound", message_type: "image", body: null, occurred_at: at(0) };
  const ok = { contact_type: "note", user_id: "u", summary: "DRAWING_CONFIRMED", contact_time: at(1) };
  assert.equal(hasConfirmedDrawing([image], [ok]), true);
  assert.equal(hasConfirmedDrawing([image], [{ ...ok, contact_time: at(-1) }]), false);
  assert.equal(hasConfirmedDrawing([image], [{ ...ok, contact_time: null }]), false);
  assert.equal(hasConfirmedDrawing([{ ...image, occurred_at: null }], [ok]), false); // no arrival time: cannot be "after"
  assert.deepEqual(evaluateLeadQualification({ messages: [first, image], notes: [ok] }), { qualified: true, reason: "drawing_confirmed" });
});
test("sender: an attachment never confirmed is parked after 7 days; a failed note read holds; notes are read only when there is an attachment", async () => {
  const s = scenario();
  s.say(NOW + MIN, "interactive", STAGE[1]); s.say(NOW + 2 * MIN, "image");
  assert.equal((await s.run(NOW + 6 * 86400_000)).held_unqualified, 1);
  const summary = await s.run(NOW + 7 * 86400_000 + MIN);
  assert.equal(summary.skipped_unqualified, 1); assert.equal(s.sent.length, 0);
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 5);
  s.note(NOW + 8 * 86400_000, "DRAWING_CONFIRMED"); // too late: a parked event is not revived
  await s.run(NOW + 8 * 86400_000 + MIN);
  assert.equal(s.sent.length, 0);
  // the note read fails: hold, even past 7 days (no send, no parking)
  const db = memoryDb({ events: [ev()], messages: [msg(NOW, "image")], notes: [{ id: "n", lead_id: "l1", user_id: "u", contact_type: "note", summary: "DRAWING_CONFIRMED", contact_time: new Date(NOW + MIN).toISOString() }], failNotes: true });
  const sent = [];
  for (const at of [NOW + 5 * MIN, NOW + 9 * 86400_000]) {
    const held = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => at });
    assert.equal(held.held_unqualified, 1);
  }
  assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
  // a conversation of words only never reads the notes
  const words = scenario();
  words.say(NOW + MIN, "interactive", STAGE[1]);
  await words.run(NOW + 5 * MIN);
  assert.equal(words.db.reads.includes("follow_up_logs"), false);
  words.say(NOW + 6 * MIN, "image");
  await words.run(NOW + 10 * MIN);
  assert.equal(words.db.reads.includes("follow_up_logs"), true);
});

test("review follow-up 2: a refusal that takes back the request before it; resume with words in between", () => {
  for (const body of ["I was interested in a quote but no longer need it", "I need a site visit but not now", "Please send a quotation, actually not needed anymore", "I wanted KNX for my villa but I don't need it anymore"]) {
    assert.equal(hasExplicitProjectNeed(body), false, body);
    assert.equal(q([text(NEW_PREFILL), text(body)]).qualified, false, body);
  }
  // a refusal of one thing still leaves the other request, and a refusal in an earlier message does not cancel a later request
  assert.equal(hasExplicitProjectNeed("I do not want a site visit but please send a quotation"), true);
  assert.equal(hasExplicitProjectNeed("I do not need wireless switches but I need full villa KNX"), true);
  assert.equal(q([text(NEW_PREFILL), text("Please send a quotation for my villa KNX"), text("not now")]).reason, "project_need");
  const file = { direction: "inbound", message_type: "document", body: null };
  for (const body of ["Please see the attached updated resume for my experience in home automation.", "sending you my latest resume, I install KNX in villas", "my updated resume"]) {
    assert.equal(q([text(NEW_PREFILL), text(body), file]).qualified, false, body);
  }
  // corrected 12-22 (second review): this asserted reason "media" (words + file). The file no longer counts without a staff confirmation;
  // the sentence still qualifies, through its own words (villa + KNX = rule 3), and "resume" as a verb does not make it a job seeker.
  assert.equal(q([text(NEW_PREFILL), text("We will resume the villa KNX works, here is the floor plan"), file]).reason, "project_need");
  assert.equal(q([text(NEW_PREFILL), text("We will resume the works, here is the floor plan"), file]).qualified, false);
  assert.equal(q([text(NEW_PREFILL), stage(), text("We will resume the villa KNX works, here is the floor plan"), file, text("JVC")]).reason, "stage_and_text");
});
