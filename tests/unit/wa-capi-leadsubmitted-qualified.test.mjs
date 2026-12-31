import assert from "node:assert/strict";
import test from "node:test";
import { decideLeadSubmitted, evaluateLeadQualification, hasExplicitProjectNeed, isPlaceText, planQualifiedSend, salesFeedbackVerdict, stripPrefill } from "../../src/lib/whatsapp-capi-qualify.mjs";
import { messageBody, messageBodyKind } from "../../src/lib/whatsapp-ctwa.mjs";
import { sendWhatsAppCapiEvents } from "../../scripts/whatsapp-capi-send.mjs";

// Since 12-28 the sender's default rule is "an ad conversation is sent unless clearly invalid" (tests at the end of
// this file). Everything before them exercises the rule of 12-22, which stays in the code
// behind WA_CAPI_LEADSUBMITTED_RULE=qualified_only as the way back, and whose reading of the customer's words still names the reason.
const QUALIFIED_ONLY = { WA_CAPI_LEADSUBMITTED_RULE: "qualified_only" };
const sendQualifiedOnly = (db, options = {}) => sendWhatsAppCapiEvents(db, { ...options, env: { ...QUALIFIED_ONLY, ...(options.env || {}) } });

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
  // "media"). Only the type of an attachment is stored, so a floor plan cannot be told from an unrelated photo: an attachment
  // never counts. Sam 12-22: such a conversation waits for words that qualify or for sales to say the lead is valid (tests further down).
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
test("the judgement of the customer's words takes no rating; sales feedback is a separate, earlier step (salesFeedbackVerdict)", () => {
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
function memoryDb({ events, messages = [], notes = [], failMessages = false, failNotes = false, failLeads = false }) {
  const tables = { whatsapp_capi_events: events, whatsapp_conversations: [{ id: "c1", lead_id: "l1", waba_id: "987654321" }], whatsapp_message_events: messages, follow_up_logs: notes, leads: [{ id: "l1", quality: "pending", stage: "new", final_status: null, quotation_value: null, phone: null }] };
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
      if (table === "leads" && failLeads && !patch) return { data: null, error: { message: "down" } };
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
  const run = (at) => sendQualifiedOnly(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => at });
  const say = (at, type, body) => db.tables.whatsapp_message_events.push(msg(at, type, body));
  // Sales feedback as it reaches the OS row: the rating (OS page or the sheets' "Lead quality" dropdown through the drive sync), a stage, a quotation amount.
  const sales = (fields) => Object.assign(db.tables.leads[0], fields);
  // A QualifiedLead event for the same lead (queued only from sales actions); already delivered, so it is not itself in the send queue.
  const qualifiedEvent = () => db.tables.whatsapp_capi_events.push(ev({ id: `q${++seq}`, event_name: "QualifiedLead", status: "delivered", attempts: 1 }));
  const submitted = () => sent.filter((p) => p.data[0].event_name === "LeadSubmitted").length;
  return { db, sent, run, say, sales, qualifiedEvent, submitted, event: () => db.tables.whatsapp_capi_events[0] };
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
test("scenario 4b: the customer sends a drawing (image or file) -> held; sales say the lead is valid -> sent once", async () => {
  // corrected 12-22 (second review): a stage answer after the attachment no longer releases the event (it says nothing about what the
  // attachment is). Sam 12-22: sales feedback comes first - the rating written by sales (here Qualified -> good) releases it.
  for (const type of ["image", "document"]) {
    const s = scenario();
    assert.equal((await s.run(NOW)).held_unqualified, 1);
    s.say(NOW + MIN, type);
    assert.equal((await s.run(NOW + 2 * MIN)).held_unqualified, 1);
    s.say(NOW + 3 * MIN, "interactive", "Design stage [stage_design]");
    assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1);
    assert.equal(s.sent.length, 0, type);
    s.sales({ quality: "good" });
    const summary = await s.run(NOW + 10 * MIN);
    assert.equal(summary.delivered, 1); assert.equal(summary.sales_valid, 1);
    await s.run(NOW + 15 * MIN);
    assert.equal(s.sent.length, 1, type);
  }
});
test("scenario 5: after it was sent, more chat, more drawings and more sales feedback never send it again", async () => {
  const s = scenario();
  s.say(NOW + MIN, "interactive", "Renovation [stage_renovation]");
  s.say(NOW + MIN + 1, "document");
  // corrected 12-22 (second review): stage + file no longer sends it; Sam 12-22: the sales feedback does
  assert.equal((await s.run(NOW + 3 * MIN)).held_unqualified, 1);
  s.sales({ quality: "normal" });
  assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
  s.say(NOW + 6 * MIN, "text", "Here is the villa floor plan, full KNX please quote");
  s.say(NOW + 7 * MIN, "document"); s.say(NOW + 8 * MIN, "image");
  s.say(NOW + 9 * MIN, "interactive", "Design stage [stage_design]");
  s.sales({ quality: "good", stage: "quotation_submitted", quotation_value: 42000 }); // more feedback changes nothing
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
  const summary = await sendQualifiedOnly(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => NOW + 9 * 86400_000 });
  assert.equal(summary.held_unqualified, 1); assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
});
test("sender: a sales rating alone releases LeadSubmitted; the default rating does not", async () => {
  // changed by Sam 12-22 ("leads serve sales"): this used to assert that the rating good did NOT release the event.
  const s = scenario();
  assert.equal((await s.run(NOW + 5 * MIN)).held_unqualified, 1); // quality 'pending' = default = no feedback yet
  assert.equal(s.sent.length, 0);
  s.sales({ quality: "good" });
  assert.equal((await s.run(NOW + 10 * MIN)).delivered, 1);
  assert.equal(s.sent.length, 1);
});
test("sender: dry run never writes", async () => {
  const db = memoryDb({ events: [ev({ created_at: new Date(NOW - 8 * 86400_000).toISOString() })], messages: [msg(NOW, "text", NEW_PREFILL)] });
  const summary = await sendQualifiedOnly(db, { clock: () => NOW });
  assert.equal(summary.skipped_unqualified, 1); assert.equal(db.updates.length, 0);
});
test("sender: QualifiedLead and Purchase behave as before even with an empty conversation, and held events do not use up the batch", async () => {
  const sent = [];
  // Sam 12-22: a QualifiedLead event for the SAME lead now releases its LeadSubmitted (sales feedback first), so the other events here
  // belong to another lead; the same-lead case is asserted right below.
  const db = memoryDb({ events: [ev(), ev({ id: "e2", lead_id: "l2", event_name: "QualifiedLead" }), ev({ id: "e3", lead_id: "l2", event_name: "Purchase", value: "100", currency: "AED" })], messages: [] });
  const s = await sendQualifiedOnly(db, { execute: true, limit: 2, send: async (p) => { sent.push(p); }, clock: () => NOW });
  assert.equal(s.delivered, 2); assert.equal(s.held_unqualified, 1);
  assert.deepEqual(sent.map((p) => p.data[0].event_name).sort(), ["Purchase", "QualifiedLead"]);
  const same = memoryDb({ events: [ev(), ev({ id: "e2", event_name: "QualifiedLead" })], messages: [] });
  const both = [];
  const r = await sendQualifiedOnly(same, { execute: true, send: async (p) => { both.push(p); }, clock: () => NOW });
  assert.equal(r.delivered, 2); assert.equal(r.sales_valid, 1); assert.equal(r.held_unqualified, 0);
  assert.deepEqual(both.map((p) => p.data[0].event_name).sort(), ["LeadSubmitted", "QualifiedLead"]);
});

// ---- 12-22 review: counter-examples. Each scenario is one conversation run through the sender several times. ----
const STAGE = ["interactive", "Under construction (can wire) [stage_construction]"];
/** Runs the sender after every message and twice more afterwards; returns how many LeadSubmitted events went out. */
async function sentCount(steps) {
  const s = scenario();
  let at = NOW;
  await s.run(at);
  // ["sales", fields] is sales feedback reaching the OS row; ["qualified_event"] a QualifiedLead event; everything else a customer message.
  for (const [type, body] of steps) {
    at += 6 * MIN;
    if (type === "sales") s.sales(body); else if (type === "qualified_event") s.qualifiedEvent(); else s.say(at, type, body);
    at += MIN; await s.run(at);
  }
  for (const later of [at + 5 * MIN, at + 86400_000]) await s.run(later);
  return s.submitted();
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
const VALID = ["sales", { quality: "good" }];       // sales chose "Qualified" in their sheet (synced to leads.quality good)
const INVALID = ["sales", { quality: "poor" }];     // sales chose "Not fit"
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
test("reviewer's conversation 5 and 'only the floor plan, sent twice': 0 while sales have not said anything, exactly 1 once sales say valid, still 1 after repeats", async () => {
  // 12-22: PR #636 had added the sentence "Here is the floor plan of my villa" to this conversation. That changed the reviewer's test and is
  // taken back: the customer sends only the plan, the plan again, and "Thank you". The program stores only that an image arrived, so it
  // cannot know it is a plan (conversation 12, an unrelated photo, looks the same). Sam 12-22 (sales feedback first): 0 until sales say
  // the lead is valid, exactly 1 after, never a second one.
  const s = scenario();
  let at = NOW;
  await s.run(at);
  for (const [type, body] of [PLAN, PLAN, ["text", "Thank you"]]) { at += 6 * MIN; s.say(at, type, body); at += MIN; await s.run(at); }
  for (const later of [at + 5 * MIN, at + 86400_000]) assert.equal((await s.run(later)).held_unqualified, 1);
  assert.equal(s.sent.length, 0, "before sales feedback");
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 0);
  at += 86400_000 + 30 * MIN;
  s.sales({ quality: "good" });
  const released = await s.run(at + MIN);
  assert.equal(released.delivered, 1); assert.equal(released.sales_valid, 1);
  assert.equal(s.sent.length, 1, "after sales said valid"); assert.equal(s.sent[0].data[0].event_name, "LeadSubmitted");
  // the customer sends the plan again and says thanks again: still one
  for (const [type, body] of [PLAN, ["text", "Thank you"], PLAN]) { at += 6 * MIN; s.say(at, type, body); at += MIN; await s.run(at); }
  await s.run(at + 86400_000);
  assert.equal(s.sent.length, 1, "after repeats"); assert.equal(s.event().status, "delivered"); assert.equal(s.event().attempts, 1);
  // the same through the step helper
  assert.equal(await sentCount([PLAN, PLAN]), 0);
  assert.equal(await sentCount([PLAN, PLAN, ["text", "Thank you"]]), 0);
  assert.equal(await sentCount([PLAN, PLAN, VALID]), 1);
  assert.equal(await sentCount([PLAN, PLAN, ["text", "Thank you"], VALID, PLAN, PLAN, ["text", "Thank you"]]), 1);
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
// ---- Sam 12-22: sales feedback first ----
test("sales first: only the pre-filled sentence, sales say valid -> exactly 1", async () => {
  for (const fields of [{ quality: "good" }, { quality: "normal" }, { quality: "valid" }, { quality: " Good " }]) assert.equal(await sentCount([["sales", fields]]), 1, JSON.stringify(fields));
  // the softer signs, while the rating is still the default
  for (const fields of [{ quotation_value: 42094 }, { quotation_value: "25500.00" }, { stage: "requirement_confirmed" }, { stage: "quotation_submitted" }, { stage: "won" }, { final_status: "won" }]) {
    assert.equal(await sentCount([["sales", fields]]), 1, JSON.stringify(fields));
  }
  assert.equal(await sentCount([["qualified_event"]]), 1); // e.g. the daily read of the Lead Register found "site visit done, drawings shared"
  // even a conversation the words would never pass: a job seeker's wording, a refusal, an unrelated photo
  assert.equal(await sentCount([["text", "I am looking for a job"], VALID]), 1);
  assert.equal(await sentCount([["text", "No quote needed, thank you."], VALID]), 1);
  assert.equal(await sentCount([["image", null], VALID]), 1);
});
test("sales first: stage + place written, but sales said invalid before it was sent -> 0", async () => {
  for (const quality of ["poor", "fake", "job_seeker", "duplicate"]) {
    assert.equal(await sentCount([["sales", { quality }], STAGE, ["text", "JVC"]]), 0, quality);
    assert.equal(await sentCount([["sales", { quality }], ["text", "My new villa needs whole-villa wired KNX. Please quote."]]), 0, quality);
  }
  // the counters say why it is held, and after 7 days it is parked with the reason in the attempts number (6)
  const s = scenario();
  s.sales({ quality: "poor" });
  s.say(NOW + MIN, "interactive", STAGE[1]); s.say(NOW + 2 * MIN, "text", "Dubai Hills Estate");
  const held = await s.run(NOW + 5 * MIN);
  assert.equal(held.held_unqualified, 1); assert.equal(held.held_sales_invalid, 1); assert.equal(s.event().attempts, 0);
  const parked = await s.run(NOW + 7 * 86400_000 + MIN);
  assert.equal(parked.skipped_unqualified, 1); assert.equal(parked.skipped_sales_invalid, 1);
  assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 6);
  const after = await s.run(NOW + 8 * 86400_000);
  assert.equal(after.exhausted, 0); assert.equal(after.held_unqualified, 0); assert.equal(s.sent.length, 0);
});
test("sales first: sent first, sales say invalid afterwards -> still exactly 1, nothing repeated, nothing taken back", async () => {
  assert.equal(await sentCount([STAGE, ["text", "JVC"], INVALID]), 1);
  assert.equal(await sentCount([VALID, INVALID, VALID]), 1);
  const s = scenario();
  s.say(NOW + MIN, "interactive", STAGE[1]); s.say(NOW + 2 * MIN, "text", "JVC");
  assert.equal((await s.run(NOW + 5 * MIN)).delivered, 1);
  s.sales({ quality: "fake" });
  for (const at of [NOW + 10 * MIN, NOW + 86400_000, NOW + 8 * 86400_000]) { const r = await s.run(at); assert.equal(r.examined, 0); assert.equal(r.held_sales_invalid, 0); }
  assert.equal(s.sent.length, 1); assert.equal(s.event().status, "delivered"); assert.equal(s.event().attempts, 1);
  assert.equal(s.db.updates.filter((u) => u.table === "whatsapp_capi_events").length, 2); // the claim and the receipt, nothing after
});
test("sales first: default, empty and system-written values are 'no feedback yet' -> the customer's words decide", async () => {
  for (const fields of [{ quality: "pending" }, { quality: null }, { quality: "" }, { quality: "Not assessed" }, { quality: "something else" },
    { stage: "new" }, { stage: "contacted" }, { stage: "no_answered" }, { stage: "lost" }, { final_status: "lost" }, { quotation_value: 0 }, { quotation_value: "0.00" }, { quotation_value: "TBD" }, { quotation_value: null }]) {
    assert.equal(await sentCount([["sales", fields]]), 0, `prefill only ${JSON.stringify(fields)}`);
    assert.equal(await sentCount([["sales", fields], PLAN, PLAN, ["text", "Thank you"]]), 0, `plan ${JSON.stringify(fields)}`);
    assert.equal(await sentCount([["sales", fields], STAGE, ["text", "JVC"]]), 1, `stage+place ${JSON.stringify(fields)}`);
    assert.equal(salesFeedbackVerdict({ lead: { quality: "pending", stage: "new", final_status: null, quotation_value: null, ...fields } }).verdict, "none", JSON.stringify(fields));
  }
  assert.equal(salesFeedbackVerdict().verdict, "none"); assert.equal(salesFeedbackVerdict({ lead: null }).verdict, "none");
  assert.equal(salesFeedbackVerdict({ lead: {}, hasQualifiedEvent: "yes" }).verdict, "none"); // only a real true counts
});
test("sales first: an explicit rating wins over the softer signs; the latest feedback decides while unsent", async () => {
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "poor", quotation_value: 5000, stage: "quotation_submitted" }, hasQualifiedEvent: true }), { verdict: "invalid", reason: "quality_poor" });
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "normal", stage: "fake" } }), { verdict: "valid", reason: "quality_normal" });
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "pending", stage: "fake" }, hasQualifiedEvent: true }), { verdict: "invalid", reason: "stage_fake" });
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "pending", quotation_value: "42094.00" } }), { verdict: "valid", reason: "quotation" });
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "pending", stage: "negotiation" } }), { verdict: "valid", reason: "stage" });
  assert.deepEqual(salesFeedbackVerdict({ lead: { quality: "pending", stage: "new" }, hasQualifiedEvent: true }), { verdict: "valid", reason: "qualified_event" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "invalid" }, qualification: { qualified: true, reason: "project_need" } }), { send: false, reason: "sales_invalid" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "valid" }, qualification: { qualified: false, reason: "none" } }), { send: true, reason: "sales_valid" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "none" }, qualification: { qualified: true, reason: "stage_and_text" } }), { send: true, reason: "stage_and_text" });
  assert.deepEqual(decideLeadSubmitted({ qualifiedOnly: true }), { send: false, reason: "none" });
  // invalid first, corrected to valid before it was parked -> 1; valid corrected to invalid before the next run -> 0
  assert.equal(await sentCount([INVALID, VALID]), 1);
  assert.equal(await sentCount([INVALID, STAGE, ["text", "JVC"], VALID, INVALID]), 1);
  const s = scenario();
  s.sales({ quality: "good" }); s.sales({ quality: "poor" });
  await s.run(NOW + 5 * MIN);
  assert.equal(s.sent.length, 0);
});
test("sales first: the 7-day limit - valid on day 6 is sent; valid on day 8 is not (parked on day 7, and Meta no longer accepts the click time)", async () => {
  const day6 = scenario();
  await day6.run(NOW + 86400_000);
  day6.sales({ quality: "good" });
  assert.equal((await day6.run(NOW + 6 * 86400_000)).delivered, 1);
  const day8 = scenario();
  for (const at of [NOW + 5 * MIN, NOW + 6 * 86400_000]) assert.equal((await day8.run(at)).held_unqualified, 1);
  const parked = await day8.run(NOW + 7 * 86400_000 + MIN);
  assert.equal(parked.skipped_unqualified, 1); assert.equal(parked.skipped_sales_invalid, 0); assert.equal(day8.event().attempts, 5);
  day8.sales({ quality: "good" });
  const late = await day8.run(NOW + 8 * 86400_000);
  assert.equal(late.delivered, 0); assert.equal(late.review_required, 0); assert.equal(day8.sent.length, 0);
});
test("sender: a failed read of the lead or of the QualifiedLead events holds the event (no send, no parking), even past 7 days", async () => {
  const db = memoryDb({ events: [ev()], messages: [msg(NOW, "interactive", STAGE[1]), msg(NOW + MIN, "text", "JVC")], failLeads: true });
  const sent = [];
  for (const at of [NOW + 5 * MIN, NOW + 9 * 86400_000]) {
    const held = await sendQualifiedOnly(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => at });
    assert.equal(held.held_unqualified, 1);
  }
  assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
  // sales said valid: the conversation is not even read; no feedback: it is
  const valid = scenario(); valid.sales({ quality: "good" });
  await valid.run(NOW + 5 * MIN);
  assert.equal(valid.db.reads.includes("whatsapp_message_events"), false); assert.equal(valid.sent.length, 1);
  const none = scenario();
  await none.run(NOW + 5 * MIN);
  assert.equal(none.db.reads.includes("whatsapp_message_events"), true);
  // a dry run counts the release but writes and sends nothing
  const dry = scenario(); dry.sales({ quality: "good" });
  const summary = await sendQualifiedOnly(dry.db, { execute: false, clock: () => NOW + 5 * MIN });
  assert.equal(summary.sales_valid, 1); assert.equal(summary.examined, 1); assert.equal(dry.db.updates.length, 0);
});
test("an attachment never qualifies without sales feedback, whatever surrounds it; other media types neither", async () => {
  assert.equal(await sentCount([STAGE, PLAN, ["text", "Thank you"]]), 0);
  for (const type of ["video", "audio", "sticker", "location"]) assert.equal(await sentCount([[type, null]]), 0, type);
  // already sent through the words: a later plan and later feedback do not send a second one
  assert.equal(await sentCount([STAGE, ["text", "JVC"], PLAN, VALID]), 1);
  // an attachment conversation never rated is parked after 7 days
  const s = scenario();
  s.say(NOW + MIN, "interactive", STAGE[1]); s.say(NOW + 2 * MIN, "image");
  assert.equal((await s.run(NOW + 6 * 86400_000)).held_unqualified, 1);
  assert.equal((await s.run(NOW + 7 * 86400_000 + MIN)).skipped_unqualified, 1);
  assert.equal(s.sent.length, 0); assert.equal(s.event().attempts, 5);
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
  // corrected 12-22 (second review): this asserted reason "media" (words + file). The file no longer counts;
  // the sentence still qualifies, through its own words (villa + KNX = rule 3), and "resume" as a verb does not make it a job seeker.
  assert.equal(q([text(NEW_PREFILL), text("We will resume the villa KNX works, here is the floor plan"), file]).reason, "project_need");
  assert.equal(q([text(NEW_PREFILL), text("We will resume the works, here is the floor plan"), file]).qualified, false);
  assert.equal(q([text(NEW_PREFILL), stage(), text("We will resume the villa KNX works, here is the floor plan"), file, text("JVC")]).reason, "stage_and_text");
});

// ---- 12-22 pre-release review: everyday sentences after the stage answer. The old rule "an unknown text of 8+ characters is a place name"
// let 107 of these 161 through; that rule is gone (a place is a name from the list or a numbered address). ----
test("after the stage answer, everyday sentences are not a place (independent review's list)", async () => {
  const no = [
    "Thank you very much brother", "Appreciate your response", "I will get back to you", "Let me discuss with my wife", "I am busy right now",
    "Talk to you later", "Waiting for your response", "My husband will decide", "Not decided yet", "Just browsing", "Maybe next year",
    "We are still thinking", "Give me a call back", "English please", "Arabic please", "Do you speak Hindi", "Who is this",
    "I got your number from Instagram", "Saw your advertisement", "I saw your ad on Facebook", "Very expensive", "Too expensive for me",
    "What is included", "Any discount available", "Any offers for Ramadan", "Is it compatible with Alexa", "Assalamu alaikum brother",
    "Good evening everyone", "Hello anybody there", "Nobody answered me", "Please respond quickly", "Answer me please", "I am a contractor",
    "I am an electrician", "I am interior designer", "We are a supplier of cables", "I sell marble and tiles", "We offer marketing services",
    "Looking for partnership", "Business proposal for collaboration", "I am from India", "I live in Saudi Arabia", "My project is in Riyadh Saudi",
    "Project in Muscat Oman", "Doha Qatar", "Cairo Egypt", "London United Kingdom", "Karachi Pakistan", "Three bedrooms upstairs",
    "Five bedroom with basement", "Ground plus one", "G+1 villa 5000 sqft", "Lights and curtains only", "Only air conditioning control",
    "Security cameras", "Speakers and music", "Kitchen and living room", "Bedroom", "Bathroom mirror", "Samsung", "Something else", "Nothing",
    "Whatever", "Unsubscribe me", "Stop", "Spam", "Wrong chat sorry", "Test test test", "asdfghjkl", "hahahahaha", "😂😂😂😂😂😂😂😂", "........", "👍",
    "Mohammed Abdullah", "My name is Ahmed Khan", "Ahmed", "This is Fatima speaking", "0501234567", "ahmed.khan@gmail.com",
    "https://maps.app.goo.gl/abc123", "Next week", "After Ramadan", "January", "In two months", "Handover is next year", "Monday morning",
    "Tomorrow evening inshallah", "Opening hours", "Working hours today", "Showroom timing", "Do you have showroom in Dubai?", "How much in Dubai",
    "What is the price in Abu Dhabi", "Send me your company profile, are you based in Dubai?", "Are you the best company in UAE", "I fly Emirates",
    "Company profile Dubai", "Is your office in Business Bay?", "The views are nice", "Thank you DRAWING_CONFIRMED", "Budget is limited",
    "Approximately 200k", "Between 50 and 100 thousand", "Yes I am the owner", "Owner", "Tenant", "I am renting", "Landlord approval pending",
    "Already have Control4", "Using Lutron currently", "Competitor gave better", "Schneider or ABB", "Consultant will contact", "Architect is Ahmed",
    "Main contractor is Arabtec", "شكرا جزيلا يا اخي", "ان شاء الله بكرة", "بتواصل معكم لاحقا", "انتظر ردكم", "مشغول الحين", "بعدين اكلمك",
    "خلني افكر", "استشير زوجتي", "غالي جدا", "عندكم خصم", "هل يوجد تقسيط", "انا مقاول", "انا كهربائي", "اسمي محمد عبدالله", "من السعودية",
    "المشروع في الرياض", "ثلاث غرف نوم", "اضاءة وستائر فقط", "كاميرات مراقبة", "الاسبوع القادم", "بعد رمضان", "تكلم عربي", "مين معي", "شفت اعلانكم",
    "ما فهمت", "وش تقصد", "يعطيك العافية اخوي", "تسلم يا غالي", "الله يبارك فيك", "لا شي", "مافي شي", "اوقات الدوام", "عندكم معرض في دبي؟",
    "كم السعر في دبي", "ابغى اعرف عن شركتكم", "محتاج اعرف اكثر", "وين مكانكم بالضبط", "رقم المهندس لو سمحت", "اتصل علي بعد المغرب", "صاحب الفيلا",
    "مستأجر",
  ];
  for (const body of no) assert.equal(q([text(NEW_PREFILL), stage(), text(body)]).qualified, false, body);
  // through the sender as well, for the variants of the reviewer's conversations 9, 10 and the company-profile counter-example
  for (const body of ["شكرا جزيلا يا اخي", "Appreciate your response", "Very expensive", "Any discount available", "غالي جدا", "I need more information regarding yourselves",
    "Background of the firm please", "Previous projects photos please", "ممكن اعرف من انتم", "Send me your company profile, are you based in Dubai?", "Company profile Dubai",
    "How much in Dubai", "كم السعر في دبي", "Do you have showroom in Dubai?", "عندكم معرض في دبي؟", "Is your office in Business Bay?", "Let me discuss with my wife", "Mohammed Abdullah"]) {
    assert.equal(await sentCount([STAGE, ["text", body]]), 0, body);
  }
  // a place name that is also an everyday word counts only as a short answer or after in / at / near / from
  for (const body of ["The views are nice", "I fly Emirates", "nice marina pictures on your page", "downtown is too far for me"]) assert.equal(isPlaceText(body), false, body);
  for (const body of ["Marina", "Springs 4", "The Springs", "villa in Marina", "it is at the Palm", "Downtown", "Emirates Hills"]) assert.equal(isPlaceText(body), true, body);
  // a size or a count is not an address; a numbered address is
  for (const body of ["G+1 villa 5000 sqft", "villa 6 bedrooms", "building 3 floors"]) assert.equal(isPlaceText(body), false, body);
  for (const body of ["villa 44", "plot 55", "street 12", "Villa no. 7, cluster 3", "شارع 12"]) assert.equal(isPlaceText(body), true, body);
  // the customer labels the place (a real conversation of 12-13: "Location Nad Al Shiba" / "Under construction")
  for (const body of ["Location Nad Al Shiba", "Location: Wadi Al Amardi", "area - Seih Al Salam", "located in Al Lisaili farms", "community is Ghaf Woods"]) assert.equal(isPlaceText(body), true, body);
  for (const body of ["location please", "Location?", "send location", "area", "what is your location", "your location please", "location not yet decided", "I will share location later"]) assert.equal(isPlaceText(body), false, body);
  assert.equal(await sentCount([["text", "Hello! Can I get more info on this?"], ["text", "Location Nad Al Shiba"], ["text", "Under construction"]]), 1);
  // a sales pitch is not a request for a quotation
  assert.equal(hasExplicitProjectNeed("Business proposal for collaboration"), false);
  assert.equal(hasExplicitProjectNeed("Please send me a proposal"), true);
});
test("after the stage answer, real places still qualify (independent review's list of 84, one non-place removed)", () => {
  const yes = [
    "Dubai Hills Estate", "Tilal Al Ghaf", "Nad Al Sheba 3", "Al Khawaneej 2", "Jumeirah Golf Estates", "Meydan", "District One", "DAMAC Hills 2",
    "Akoya", "Al Barsha 3", "Barsha", "Zabeel", "The Villa project", "Living Legends", "Al Warqa 4", "Mohammed Bin Rashid City", "Khalifa City",
    "Saadiyat", "Yas Island", "Al Zahia Sharjah", "Hoshi", "Al Rahmaniya", "Ajman", "RAK", "Al Ain", "Umm Suqeim", "Jumeirah 3", "Al Safa 2",
    "Nadd Al Hamar", "Pearl Jumeira", "Dubai South", "Emaar South", "The Oasis", "Athlon", "Grand Polo", "Palmiera", "Haven", "Mira", "Reem", "Elan",
    "Sobha Reserve", "Sobha Elwood", "Al Yelayiss", "Al Khail Heights", "Nshama", "Al Twar 3", "Shakhbout", "MBZ", "Al Shamkha",
    "Riyadh City Abu Dhabi", "Al Reef", "Zayed City", "Al Jurf", "Ghantoot", "It's in Mudon", "my villa is in Arabian Ranches 3",
    "Villa in Al Mizhar", "near Global Village", "behind Mirdif City Centre", "Where? In JVC", "Is JVC ok?", "الخوانيج", "ند الشبا", "البرشاء جنوب",
    "المزهر", "الورقاء 4", "مردف", "ابوظبي", "مدينة خليفة", "الشارقة الرحمانية", "عجمان الزاهية", "العوير", "ند الحمر", "الطي", "حوشي",
    "الخوانيج الثانية", "في العين", "فيلتي في جميرا", "ند الشبا الرابعة", "المرموم", "اللسيلي", "سيح شعيب", "الروية",
  ];
  assert.equal(yes.length, 83);
  for (const body of yes) assert.deepEqual(q([text(NEW_PREFILL), stage(), text(body)]), { qualified: true, reason: "stage_and_text" }, body);
  // the customer's own place, said next to a question or a request, still counts; a place inside a question to us does not
  assert.equal(q([text(NEW_PREFILL), stage(), text("My villa is in JVC, can you call me?")]).qualified, true);
  assert.equal(q([text(NEW_PREFILL), stage(), text("Send me your company profile. The villa is in JVC")]).qualified, true);
  assert.equal(q([text(NEW_PREFILL), stage(), text("Is JVC ok?")]).qualified, true);
  assert.equal(q([text(NEW_PREFILL), stage(), text("Do you cover JVC?")]).qualified, false);
});
test("sender: a long conversation is judged on its latest messages; sales feedback still releases it", async () => {
  const s = scenario();
  s.say(NOW + MIN, "image");
  for (let n = 0; n < 320; n++) s.say(NOW + 2 * MIN + n * 1000, "text", "ok");
  assert.equal((await s.run(NOW + 20 * MIN)).held_unqualified, 1);
  s.sales({ quality: "good" });
  assert.equal((await s.run(NOW + 35 * MIN)).delivered, 1);
  await s.run(NOW + 40 * MIN);
  assert.equal(s.sent.length, 1);
});

// ---- 12-22 adversarial corpus (fixes/ig-launch-1222/ADVERSARIAL-CORPUS.json in the ops folder): the conversations the program got
// wrong, inputs unchanged. No sales feedback in any of them, so the customer's words decide. ----
test("corpus: real projects that were held now qualify (Arabizi, Arabic variants, short names, words before the pre-filled sentence)", async () => {
  const T = (body) => ["text", body];
  const cases = [
    ["R03", [T("salam, el villa lessa ta7t el insha2 fi 3ajman")]],
    ["R11", [T("房子在阿治曼"), ["interactive", "Under construction"], T("谢谢")]],
    ["R46", [["interactive", "Design stage"], T("Ranches 3")]],
    ["R47", [["interactive", "Under construction"], T("دبی")]],
    ["R48", [T("الفيلا حاليا تشطيب"), T("الخوانيج")]],
    ["R51", [T("We are hiring a contractor this month for our new villa. I need full wired KNX for the whole house, please send a quotation.")]],
    ["A01", [T("marhaba, b3dna bl tasmeem lessa"), T("el villa b shar8a, mante2et el ra7maniya")]],
    ["A02", [T("السلام عليكم الفيلا في مرحله التشطيب"), T("البرشا جنوب ٣")]],
    ["A03", [T("تحت الإنشــاء"), T("الشّامخة، ابوظبي")]],
    ["A04", [T("hala2 3am n3ammer el villa bl khawaneej 2, bt5allas ba3d 6 shhour")]],
  ];
  for (const [id, steps] of cases) assert.equal(await sentCount(steps), 1, id);
  // R53: the need typed in front of the pre-filled sentence, on the same line
  const s = scenario([msg(NOW - 60_000, "text", "Salam, I need a KNX quotation for my new villa in Al Barsha South. Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)")]);
  await s.run(NOW); assert.equal(s.sent.length, 1, "R53");
  assert.equal(stripPrefill("Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)"), "");
  assert.equal(stripPrefill("Hello! Can I get more info on this? (Ref IB)"), ""); // an unknown pre-filled wording still goes by its code
});
test("corpus: conversations that are not a project no longer qualify (our address, where the customer is, trade and suppliers, job seekers, refusals)", async () => {
  const T = (body) => ["text", body];
  const cases = [
    ["R07", [["interactive", "Under construction"], T("I'm in Abu Dhabi now for work, call me after 6 pm")]],
    ["R08", [["interactive", "Renovation"], T("Where is your showroom? Al Quoz or Sheikh Zayed Road?"), T("ok I'll pass by Saturday inshallah")]],
    ["R19", [["interactive", "Moved in"], T("Where is your showroom? Al Quoz or Sheikh Zayed Road side? What time you open on Friday?"), T("Send location pin and company profile pls, also trade license copy"), T("Ok Al Quoz noted. Will pass by Saturday inshallah")]],
    ["R22", [T("Hi dear, I'm also in home automation field here in Sharjah. Which KNX brand you install, ABB or Schneider?"), T("What is your rate per point for full villa wired system? Not for any project, just checking market rates."), T("Can you send sample quotation of any villa you did so I compare with ours")]],
    ["R44", [T("دبي"), T("انشاء الله بكرة اتصل فيكم")]],
    ["R49", [T("Hello dear, we are a KNX panel manufacturer from Shenzhen. We supply switches for villa projects at factory price."), T("Can I send you our catalog and quotation?")]],
    ["R50", [T("Good morning sir. I am a KNX programmer with 6 years experience in villa and building automation projects in UAE. Any opening with you?")]],
    ["R52", [T("Quotation? No thanks, just looking around."), T("لا مابي عرض سعر الحين، شكرا")]],
    ["R54", [T("Can you send me your company profile?"), T("Where is your office?"), T("Are you a certified KNX partner?")]],
    ["A08", [["interactive", "Renovation"], T("على العين والراس اخوي"), T("بس الحين مشغول اوصل بنتي بالروضة، بكلمكم بعدين")]],
  ];
  for (const [id, steps] of cases) assert.equal(await sentCount(steps), 0, id);
  // the same names still count when they are said about the project
  assert.equal(await sentCount([STAGE, T("الفيلا في العين")]), 1);
  assert.equal(await sentCount([STAGE, T("العين")]), 1);
  assert.equal(await sentCount([STAGE, T("Al Quoz")]), 1);
  assert.equal(await sentCount([STAGE, T("My villa is in Abu Dhabi")]), 1);
});
test("corpus (white-box review): everyday sentences that carried a stage, scope or request word no longer qualify", async () => {
  const T = (body) => ["text", body];
  const cases = [
    ["W01", [T("Hello from Dubai, nice design!")]],
    ["W02", [T("I'm at home the whole day, you can call anytime")]],
    ["W03", [T("I am an electrician with experience in KNX villa projects, looking for opportunities")]],
    ["W04", [T("أبحث عن فرصة عمل في دبي، خبرة في أنظمة البيت الذكي للفلل")]],
    ["W05", [T("I have no villa, just curious about KNX")]],
    ["W06", [STAGE, T("No project, I live outside UAE, not Dubai")]],
    ["W08", [T("I want to cancel my request for villa automation")]],
    ["W12", [T("Can you estimate the cost?")]],
    ["x1", [T("Whole day I am at office, call after 6")]],
    ["x2", [T("I am an interior design student in Ajman")]],
    ["x3", [T("We do construction work in Dubai if you need")]],
    ["x4", [T("Already got quotation from another company")]],
    ["x5", [T("Your quotation was too expensive last year")]],
    ["x6", [T("Please stop, I am not the owner of any villa and have no automation interest")]],
    ["x7", [STAGE, T("Sorry I clicked by accident, I am in Dubai")]],
    ["x8", [["interactive", "Stop promotions"], T("Dubai")]],   // a button of some other template is not the stage answer
  ];
  for (const [id, steps] of cases) assert.equal(await sentCount(steps), 0, id);
  // W07: the pre-filled sentence with a word changed and no Ref code is still not the customer's own words
  for (const body of ["Hi NewMe, I'd like to know about smart home for my villa", "Hi NewMe, I'd like to know more about smart homes for my villa", "Hi NewMe, I'd like to know more about smart home for my home"]) {
    const s = scenario([msg(NOW - 60_000, "text", body)]);
    await s.run(NOW); assert.equal(s.sent.length, 0, body);
  }
});
test("corpus (white-box review): real needs that were dropped now qualify", async () => {
  const T = (body) => ["text", body];
  const cases = [
    ["W09", [T("I do not want wireless I want wired KNX for my villa")]],
    ["W10", [T("ما ابي لاسلكي ابي سلكي KNX للفيلا")]],
    ["W11", [STAGE, T("Al Warqaa 3")]],
    ["W13", [STAGE, T("i need your services for my villa in Mirdif")]],
    ["A05", [T("فيلا في JVC مرحلة design")]],
    ["y1", [T("Don't call me please send quotation on WhatsApp")]],
    ["y2", [T("انا ساكن في الفيلا في مردف")]],
    ["y3", [STAGE, T("Al Awir")]],
    ["y4", [["text", "Design"], T("JVC")]],                    // the stage typed as a one-word answer
    ["y5", [T("I need lighting control and curtain motors for my new villa")]],
  ];
  for (const [id, steps] of cases) assert.equal(await sentCount(steps), 1, id);
});
test("sender (white-box review): past the click-time window nothing is sent or left to alert; failed rows are parked; invalid leads' QualifiedLead waits", async () => {
  // W15: sales say valid between day 7 and the next run -> parked, not review_required
  const late = scenario();
  await late.run(NOW + 6 * 86400_000);
  late.sales({ quality: "good" });
  const r = await late.run(NOW + 7 * 86400_000 + MIN);
  assert.equal(r.review_required, 0); assert.equal(r.skipped_unqualified, 1); assert.equal(r.sales_valid, 0);
  assert.equal(late.sent.length, 0); assert.equal(late.event().status, "pending"); assert.equal(late.event().attempts, 5);
  assert.equal((await late.run(NOW + 8 * 86400_000)).review_pending, 0);
  assert.equal(planQualifiedSend({ eventName: "LeadSubmitted", createdAtMs: NOW, eventTimeSec: NOW / 1000 - 8 * 86400, nowMs: NOW, qualification: { send: true } }), "skip");
  assert.equal(planQualifiedSend({ eventName: "QualifiedLead", createdAtMs: NOW, eventTimeSec: NOW / 1000 - 8 * 86400, nowMs: NOW, qualification: null }), "send"); // other events unchanged
  // an event whose earlier send failed, sales say invalid: held, then parked on day 7 as pending with the reason (6); no exhausted alert
  const db = memoryDb({ events: [ev({ status: "failed", attempts: 2 })], messages: [] });
  db.tables.leads[0].quality = "fake";
  const run = (at) => sendQualifiedOnly(db, { execute: true, send: async () => { throw new Error("must not send"); }, clock: () => at });
  assert.equal((await run(NOW + 5 * MIN)).held_sales_invalid, 1);
  const parked = await run(NOW + 8 * 86400_000);
  assert.equal(parked.skipped_sales_invalid, 1); assert.equal(db.tables.whatsapp_capi_events[0].status, "pending"); assert.equal(db.tables.whatsapp_capi_events[0].attempts, 6);
  const after = await run(NOW + 9 * 86400_000);
  assert.equal(after.exhausted, 0); assert.equal(after.held_unqualified, 0);
  // QualifiedLead of a lead sales rated fake / job seeker / duplicate / poor is not sent; an unreadable rating waits
  for (const quality of ["poor", "fake", "job_seeker", "duplicate"]) {
    const q2 = memoryDb({ events: [ev({ event_name: "QualifiedLead" })], messages: [] });
    q2.tables.leads[0].quality = quality; const out = [];
    const s2 = await sendQualifiedOnly(q2, { execute: true, send: async (p) => { out.push(p); }, clock: () => NOW });
    assert.equal(s2.skipped_rated_bad, 1, quality); assert.equal(out.length, 0, quality);
  }
  const unread = memoryDb({ events: [ev({ event_name: "QualifiedLead" })], messages: [], failLeads: true }); const out = [];
  const s3 = await sendQualifiedOnly(unread, { execute: true, send: async (p) => { out.push(p); }, clock: () => NOW });
  assert.equal(s3.busy, 1); assert.equal(out.length, 0);
});
test("review of #639: requests with 'your', questions about our experience, a need still governed by a refusal, a stale sending row", async () => {
  for (const body of ["Please send your quotation", "Can you send me your proposal?", "Please arrange a site visit with your engineer", "Do you have experience in KNX? I need a quotation.", "هل عندكم خبرة في KNX؟ أريد عرض سعر للفيلا"]) {
    assert.equal(hasExplicitProjectNeed(body), true, body);
    assert.equal(await sentCount([["text", body]]), 1, body);
  }
  for (const body of ["I got a new villa and need a quotation", "I already have drawings, please arrange a site visit"]) assert.equal(hasExplicitProjectNeed(body), true, body);
  assert.equal(hasExplicitProjectNeed("Already got quotation from another company"), false);
  for (const body of ["I don't think I need a quotation", "I do not think we need a site visit", "Your quotation was too expensive last year", "no project now, I live in Dubai"]) {
    assert.equal(hasExplicitProjectNeed(body), false, body);
    assert.equal(await sentCount([STAGE, ["text", body]]), 0, body);
  }
  // a row left in "sending" by a run that stopped: parked once past 7 days and the lease is over; an active lease is left alone
  const db = memoryDb({ events: [ev({ status: "sending", attempts: 1, lease_id: "x", lease_until: new Date(NOW + MIN).toISOString() })], messages: [] });
  const run = (at) => sendQualifiedOnly(db, { execute: true, send: async () => { throw new Error("must not send"); }, clock: () => at });
  assert.equal((await run(NOW + 30_000)).held_unqualified, 1); assert.equal(db.tables.whatsapp_capi_events[0].status, "sending");
  assert.equal((await run(NOW + 8 * 86400_000)).skipped_unqualified, 1);
  assert.equal(db.tables.whatsapp_capi_events[0].status, "pending"); assert.equal(db.tables.whatsapp_capi_events[0].attempts, 5);
  // QualifiedLead of a lead whose stage sales marked fake (rating still the default) waits like its LeadSubmitted
  const q2 = memoryDb({ events: [ev({ event_name: "QualifiedLead" })], messages: [] }); q2.tables.leads[0].stage = "fake"; const out = [];
  const r = await sendQualifiedOnly(q2, { execute: true, send: async (p) => { out.push(p); }, clock: () => NOW });
  assert.equal(r.skipped_rated_bad, 1); assert.equal(out.length, 0);
});
test("second corpus (97 conversations written by a parallel review): Gulf and Egyptian words for the structure stage and 'still on the plan'; an Arabic supplier's pitch", async () => {
  const T = (body) => ["text", body];
  assert.equal(await sentCount([T("الفيلا لسا عظم، في الخوانيج")]), 1, "ADV-070");
  assert.equal(await sentCount([T("el villa lessa 3adm"), T("fi Nad al Sheba 3, dubai")]), 1, "ADV-071");
  assert.equal(await sentCount([T("الفيلا بعدها ع المخطط، ما بدينا بناء"), T("الأرض في الشامخة")]), 1, "ADV-072");
  assert.equal(await sentCount([T("نحن مصنع مفاتيح ولوحات KNX في الشارقة، نورّد لمشاريع الفلل قيد الإنشاء بأفضل الأسعار"), T("ممكن نرسل لكم عرض سعر وكتالوج المنتجات؟"), ["document", null]]), 0, "ADV-080");
  assert.equal(await sentCount([T("el villa lessa 3adm")]), 0); // the stage alone is still not enough
});
test("final review 12-22: withdrawn enquiry, a single device, a general price question; the stage in the customer's own words", async () => {
  const T = (body) => ["text", body];
  const no = [
    ["withdrawn", [T("Please send quotation"), T("Sorry actually no need, my husband already signed with another company for the villa automation. Thank you")]],
    ["withdrawn", [T("I need a KNX quotation for my villa in JVC"), T("Not interested anymore")]],
    ["withdrawn", [STAGE, T("Mirdif"), T("we went with another company, thanks")]],
    ["withdrawn", [T("أريد عرض سعر للفيلا"), T("خلاص ما ابي، تعاقدنا مع شركة ثانية")]],
    ["device", [T("Hi, not looking for full villa wiring or KNX. Just want 1 wifi video doorbell and 2 smart plugs for my villa in Arabian Ranches."), T("Quote please with delivery. No installation needed, I will fix myself.")]],
    ["device", [["interactive", "Moved in"], T("Arabian Ranches 2. Only need one wifi smart lock for main door, no wiring work, no full system. Price?")]],
    ["price", [T("What is the price of smart home for villa")]],
    ["price", [T("How much does a smart home cost for a 5 bedroom villa?")]],
    ["price", [T("كم سعر البيت الذكي للفيلا؟")]],
    ["stage only", [T("handover next month inshallah")]],
  ];
  // judged once all messages are in (the sender runs every 5 minutes); an event sent before the withdrawal is not taken back
  const judge = (steps) => evaluateLeadQualification({ messages: steps.map(([message_type, body]) => ({ direction: "inbound", message_type, body })) }).qualified;
  for (const [id, steps] of no) assert.equal(judge(steps), false, `${id}: ${steps.at(-1)[1]}`);
  const yes = [
    [T("handover next month inshallah"), T("MBR city")],
    [T("عندي ارض في الشامخة وناوي ابني السنة الجاية ان شاء الله")],
    [T("we have been living there for 2 years"), T("Al Barsha")],
    [T("We plan to build next year"), T("Al Khawaneej")],
    [T("How much for full KNX wiring for my new villa?")],
    [T("I have a villa in JVC. How much is full automation?")],
    [T("I need a KNX quotation for my villa"), T("don't call me, WhatsApp only please")],
    [T("I need a quotation for my villa"), T("I don't want wireless")],
    [T("I need a quotation for my villa"), T("no need to call, just send it here")],
    [T("Not interested"), T("Sorry wrong chat. I need a KNX quotation for my villa")],
    [T("I need full villa KNX and also a smart lock"), T("just add the camera price too")],
    [T("Only need KNX switches and cameras for the whole villa")],
  ];
  for (const steps of yes) { assert.equal(judge(steps), true, JSON.stringify(steps)); assert.equal(await sentCount(steps), 1, JSON.stringify(steps)); }
});
test("independent review 12-22: dropping one item, a system with cameras in it, or a stated need with a budget is still a customer", () => {
  const judge = (bodies) => evaluateLeadQualification({ messages: bodies.map((body) => ({ direction: "inbound", message_type: /^\[stage_/.test(body) ? "interactive" : "text", body })) }).qualified;
  for (const bodies of [
    ["I need KNX for my villa in JVC", "Curtains not required"], ["[stage_design]", "Al Barsha South", "Audio not needed"],
    ["[stage_moved_in]", "Arabian Ranches 2", "Cameras not required, I have already"], ["I need KNX for my villa in JVC", "Not interested in audio, only lights and AC"],
    ["Need full home automation for my villa", "I don't want it wireless"], ["Need quotation for KNX villa Dubai Hills", "Don't need it urgently"],
    ["Please send quotation for my villa automation", "I don't need the visit, drawings are enough"], ["[stage_construction]", "Villa in Mirdif", "No need call, whatsapp only"],
    ["ابي نظام سمارت كامل للفيلا", "ما ابي شي ثاني"], ["I want full automation for my villa", "غير مهتم بالستائر"],
    ["[stage_construction]", "I just need lights, curtains, AC and cameras for my villa in JVC"], ["I just want smart home system with cameras for my new villa"],
    ["[stage_construction]", "just want smart switches and sockets for my new villa in Al Barsha"], ["[stage_moved_in]", "Villa in Jumeirah Park. Just lighting, curtains and thermostat control"],
    ["Need smart home for my villa. Only question, do you do cameras too?"], ["Quotation for smart home villa please, not only cameras"],
    ["Only need a quotation for smart home villa, cameras included"], ["ابي سمارت هوم للفيلا مو بس كاميرات"],
    ["I need full home automation for villa, my budget is 100k"], ["Need KNX for a villa under construction, budget around 150k"], ["I want smart home for villa, how much?"],
    ["Looking for cost effective wired system for villa"], ["ابغى نظام ذكي للفيلا كم التكلفة"], ["I'm building a villa and want to know cost of smart home"],
    ["We're building a new villa, how much is KNX?"], ["I just bought a villa, what's the price for automation"], ["I am constructing a house and need rates for KNX"],
  ]) assert.equal(judge(bodies), true, bodies.join(" / "));
  for (const bodies of [
    ["I need KNX for my villa in JVC", "no need anymore, signed with another company"], ["I need KNX for my villa in JVC", "Not interested thanks"], ["I need KNX for my villa in JVC", "Cancel my request"],
    ["I need KNX for my villa in JVC", "we went with another company"], ["ابي نظام سمارت كامل للفيلا", "خلاص ما ابي"],
    ["I only need a smart lock for my apartment"], ["just one camera"], ["Just a doorbell for my villa in Mirdif, quotation please"], ["ابي بس قفل ذكي للشقة"], ["one smart plug only"],
    ["What is the price of smart home for villa?"], ["How much smart home villa"], ["كم سعر السمارت هوم للفيلا"],
  ]) assert.equal(judge(bodies), false, bodies.join(" / "));
});
test("retest 12-22: more ways to take an enquiry back; what must not count as one", () => {
  const judge = (bodies) => evaluateLeadQualification({ messages: bodies.map((body) => ({ direction: "inbound", message_type: /^\[stage_/.test(body) ? "interactive" : "text", body })) }).qualified;
  for (const bodies of [
    ["We need complete wired smart home for our new villa, lights AC and curtains in all rooms. Please send someone to check and quote.", "Sorry please ignore, no quote needed. Owner cancelled the plan. Thanks"],
    ["My new villa needs whole-villa wired KNX. Please quote.", "No quote needed, thank you."],
    ["Please send quotation for my villa", "No need, my villa in JVC is already done"],
    ["[stage_construction]", "JVC", "Cancel my request", "Mirdif"],
    ["Only need one KNX thermostat. Please quote."],
    ["نحن مصنع مفاتيح KNX في الشارقة، ممكن نرسل لكم عرض سعر وكتالوج المنتجات؟"],
  ]) assert.equal(judge(bodies), false, bodies.join(" / "));
  for (const bodies of [
    ["Please send a quotation for my villa automation", "Site visit not needed, I can send drawings"],
    ["أريد كتالوج المنتجات وعرض سعر للفيلا"],
    ["We need full KNX for a villa with a budget of AED 100000"],
    ["Please send a quotation for my villa. Only question: can you also install cameras?"],
    ["Cancel my request", "Sorry, I need a KNX quotation for my villa"],
    ["[stage_construction]", "JVC", "please ignore the last photo"],
    ["[stage_construction]", "Al Barsha. Full wired KNX for the whole villa, and also just one smart lock for the gate"],
  ]) assert.equal(judge(bodies), true, bodies.join(" / "));
});

// ---- Sam 12-28: an ad conversation with a click id is sent on the next run; only a clearly invalid lead is held back. ----
// These run the sender with its default rule (no WA_CAPI_LEADSUBMITTED_RULE).
function looseScenario({ events = [ev()], messages = [msg(NOW - 60_000, "text", NEW_PREFILL)], lead = {}, options = {} } = {}) {
  const db = memoryDb({ events, messages: [...messages] });
  Object.assign(db.tables.leads[0], lead);
  const sent = [];
  const run = (at, more = {}) => sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => at, env: {}, ...options, ...more });
  return { db, sent, run, say: (at, type, body) => db.tables.whatsapp_message_events.push(msg(at, type, body)), sales: (fields) => Object.assign(db.tables.leads[0], fields), event: (i = 0) => db.tables.whatsapp_capi_events[i] };
}
test("12-28 rule, pure decision: sent unless sales said invalid or the words say not a customer; sales valid overrides the words", () => {
  assert.deepEqual(decideLeadSubmitted({}), { send: true, reason: "ad_conversation" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "none" }, qualification: { qualified: false, reason: "none" } }), { send: true, reason: "ad_conversation" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "none" }, qualification: { qualified: true, reason: "project_need" } }), { send: true, reason: "project_need" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "none" }, qualification: { qualified: false, reason: "none", notCustomer: true } }), { send: false, reason: "not_a_customer" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "invalid" }, qualification: { qualified: true, reason: "project_need" } }), { send: false, reason: "sales_invalid" });
  assert.deepEqual(decideLeadSubmitted({ sales: { verdict: "valid" }, qualification: { qualified: false, reason: "none", notCustomer: true } }), { send: true, reason: "sales_valid" });
  assert.equal(q([first, text("Please find my CV, I am looking for a job in Dubai")]).notCustomer, true);
  assert.equal(q([first, text("We are a manufacturer of smart switches, factory price")]).notCustomer, true);
  assert.equal(q([first]).notCustomer, undefined);
  assert.equal(q([first, text("How much?")]).notCustomer, undefined);
});
test("12-28 rule: only the pre-filled sentence -> sent on the first run, exactly once", async () => {
  const s = looseScenario();
  const summary = await s.run(NOW);
  assert.equal(summary.delivered, 1); assert.equal(summary.released_ad_conversation, 1); assert.equal(summary.held_unqualified, 0); assert.equal(summary.errors, 0);
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].data[0].event_name, "LeadSubmitted");
  assert.equal(s.event().status, "delivered"); assert.equal(s.event().attempts, 1);
  s.say(NOW + MIN, "text", "How much?"); s.sales({ quality: "poor" });
  for (const at of [NOW + 5 * MIN, NOW + 10 * MIN, NOW + 86400_000]) assert.equal((await s.run(at)).delivered, 0);
  assert.equal(s.sent.length, 1); // a sent event is never repeated and never taken back
});
test("12-28 rule: a conversation with no stored messages, an image only, or a refusal is still sent", async () => {
  for (const messages of [[], [msg(NOW, "image")], [msg(NOW, "text", "I don't need a quotation")], [msg(NOW, "text", "Thank you")]]) {
    const s = looseScenario({ messages });
    assert.equal((await s.run(NOW + MIN)).delivered, 1);
    assert.equal(s.sent.length, 1);
  }
});
test("12-28 rule: sales said invalid before it was sent -> never sent; parked after 7 days with the sales mark", async () => {
  for (const lead of [{ quality: "poor" }, { quality: "fake" }, { quality: "job_seeker" }, { quality: "duplicate" }, { stage: "fake" }]) {
    const s = looseScenario({ lead, messages: [msg(NOW, "text", "My new villa needs wired KNX for the whole house, please quote")] });
    const held = await s.run(NOW + MIN);
    assert.equal(held.held_sales_invalid, 1, JSON.stringify(lead)); assert.equal(held.examined, 0); assert.equal(s.db.updates.length, 0);
    const parked = await s.run(NOW + 7 * 86400_000 + MIN);
    assert.equal(parked.skipped_sales_invalid, 1); assert.equal(s.event().status, "pending"); assert.equal(s.event().attempts, 6);
    assert.equal(s.sent.length, 0);
  }
  // sales change their mind while it is still held -> released
  const s = looseScenario({ lead: { quality: "poor" } });
  assert.equal((await s.run(NOW)).held_sales_invalid, 1);
  s.sales({ quality: "normal" });
  const summary = await s.run(NOW + 5 * MIN);
  assert.equal(summary.delivered, 1); assert.equal(summary.sales_valid, 1);
});
test("12-28 rule: the customer's own words say not a customer (job seeker, supplier, no project) -> held; sales valid releases it", async () => {
  for (const body of ["Please find my CV, I am looking for a job in Dubai", "أبحث عن وظيفة في دبي", "We are a manufacturer of smart switches, factory price", "Sorry, sent by mistake"]) {
    const s = looseScenario({ messages: [msg(NOW - MIN, "text", NEW_PREFILL), msg(NOW, "text", body)] });
    const held = await s.run(NOW + MIN);
    assert.equal(held.held_not_customer, 1, body); assert.equal(held.held_unqualified, 1); assert.equal(held.examined, 0); assert.equal(s.sent.length, 0);
    const parked = await s.run(NOW + 7 * 86400_000 + MIN);
    assert.equal(parked.skipped_unqualified, 1); assert.equal(s.event().attempts, 5); assert.equal(s.sent.length, 0);
  }
  const s = looseScenario({ messages: [msg(NOW, "text", "any jobs? I have 5 years experience in KNX")] });
  assert.equal((await s.run(NOW + MIN)).held_not_customer, 1);
  s.sales({ quality: "good" });
  assert.equal((await s.run(NOW + 6 * MIN)).delivered, 1);
});
test("12-28 rule: events held under the earlier rule go out on the first run while younger than 7 days; older ones are parked, parked ones stay parked", async () => {
  const age = (days) => ({ created_at: new Date(NOW - days * 86400_000).toISOString(), event_time: Math.floor(NOW / 1000) - days * 86400 });
  const events = [
    ev({ id: "young", lead_id: "l1", ...age(1) }),
    ev({ id: "six", lead_id: "l1", ...age(6.9) }),
    ev({ id: "old", lead_id: "l1", ...age(7.1) }),
    ev({ id: "parked5", lead_id: "l1", ...age(2), attempts: 5 }),
    ev({ id: "parked6", lead_id: "l1", ...age(2), attempts: 6 }),
    ev({ id: "retry", lead_id: "l1", ...age(1), status: "failed", attempts: 2 }),
  ];
  const s = looseScenario({ events });
  const summary = await s.run(NOW);
  assert.equal(summary.delivered, 3); assert.equal(summary.skipped_unqualified, 1); assert.equal(summary.errors, 0); assert.equal(summary.review_required, 0);
  const state = Object.fromEntries(s.db.tables.whatsapp_capi_events.map((e) => [e.id, [e.status, e.attempts]]));
  assert.deepEqual(state, { young: ["delivered", 1], six: ["delivered", 1], old: ["pending", 5], parked5: ["pending", 5], parked6: ["pending", 6], retry: ["delivered", 3] });
  assert.equal(s.sent.length, 3);
});
test("12-28 rule: QualifiedLead and Purchase are untouched (poor-rated QualifiedLead still waits), held events do not use up the batch", async () => {
  const bad = looseScenario({ lead: { quality: "poor" }, events: [ev(), ev({ id: "e2", event_name: "QualifiedLead" }), ev({ id: "e3", event_name: "Purchase", value: "100", currency: "AED" })] });
  const r1 = await bad.run(NOW, { limit: 1 });
  assert.equal(r1.held_sales_invalid, 1); assert.equal(r1.skipped_rated_bad, 1); assert.equal(r1.delivered, 1);
  assert.deepEqual(bad.sent.map((p) => p.data[0].event_name), ["Purchase"]);
  const ok = looseScenario({ events: [ev(), ev({ id: "e2", event_name: "QualifiedLead" }), ev({ id: "e3", event_name: "Purchase", value: "100", currency: "AED" })] });
  const r2 = await ok.run(NOW);
  assert.equal(r2.delivered, 3); assert.equal(r2.sales_valid, 1); // the QualifiedLead event itself is sales feedback
  assert.deepEqual(ok.sent.map((p) => p.data[0].event_name).sort(), ["LeadSubmitted", "Purchase", "QualifiedLead"]);
});
test("12-28 rule: unreadable lead or messages -> held, nothing sent blind; dry run counts without writing; the switch brings the 12-22 rule back", async () => {
  for (const fail of [{ failMessages: true }, { failLeads: true }]) {
    const db = memoryDb({ events: [ev()], messages: [msg(NOW, "text", NEW_PREFILL)], ...fail });
    const sent = [];
    const summary = await sendWhatsAppCapiEvents(db, { execute: true, send: async (p) => { sent.push(p); }, clock: () => NOW, env: {} });
    assert.equal(summary.held_unqualified, 1); assert.equal(sent.length, 0); assert.equal(db.updates.length, 0);
  }
  const dry = looseScenario();
  const d = await dry.run(NOW, { execute: false });
  assert.equal(d.mode, "dry_run"); assert.equal(d.examined, 1); assert.equal(d.released_ad_conversation, 1); assert.equal(dry.db.updates.length, 0); assert.equal(dry.sent.length, 0);
  const back = looseScenario();
  const b = await back.run(NOW, { env: { WA_CAPI_LEADSUBMITTED_RULE: "qualified_only" } });
  assert.equal(b.held_unqualified, 1); assert.equal(back.sent.length, 0);
  assert.equal((await back.run(NOW + 5 * MIN, { env: { WA_CAPI_LEADSUBMITTED_RULE: "something_else" } })).delivered, 1);
});
