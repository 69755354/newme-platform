import assert from "node:assert/strict";
import test from "node:test";
import { customerMedia, extractWhatsAppAdEvents, mediaPendingBody, MEDIA_PENDING, messageBodyKind, VOICE_PENDING_PREFIX } from "../../src/lib/whatsapp-ctwa.mjs";
import { recordWhatsAppAdEvents } from "../../src/lib/whatsapp-ctwa-ingest.mjs";
import { extractWhatsAppHistory } from "../../src/lib/whatsapp-history.mjs";
import { evaluateLeadQualification, isStageAnswer } from "../../src/lib/whatsapp-capi-qualify.mjs";
import { selectQueue } from "../../src/lib/wa-ai-notes.mjs";

const channel = { id: "c", phone_number_id: "123456789", waba_id: "987654321", business_phone: "15551234567", enabled: true, accept_since: "2026-10-19T00:00:00.000Z" };
const now = Date.parse("2026-10-19T12:00:00Z");
const payload = (message, field = "messages") => ({ object: "whatsapp_business_account", entry: [{ id: channel.waba_id, changes: [{ field, value: {
  messaging_product: "whatsapp", metadata: { phone_number_id: channel.phone_number_id, display_phone_number: channel.business_phone },
  [field === "messages" ? "messages" : "message_echoes"]: [{ id: "w1", from: field === "messages" ? "971501234567" : channel.business_phone, to: "971501234567", timestamp: String(now / 1000 - 60), ...message }] } }] }] });
const read = (message, field) => extractWhatsAppAdEvents(payload(message, field), [channel], now)[0];
const doc = { type: "document", document: { id: "1234567890123", filename: "Ground floor plan.pdf", caption: "Our villa drawing\nplease quote", mime_type: "application/pdf", sha256: "abc", url: "https://lookaside.example/x" } };

function fakeDb({ updateError = null } = {}) {
  const calls = { rpc: [], updates: [] };
  return { calls, rpc: async (_name, args) => { calls.rpc.push(args); return { data: { duplicate: false }, error: null }; },
    from: (table) => ({ update: (values) => {
      const filters = {}; const q = { eq: (k, v) => { filters[k] = v; return q; }, is: (k, v) => { filters[`${k}:is`] = v; return q; },
        then: (ok) => { calls.updates.push({ table, values, filters }); return Promise.resolve({ error: updateError }).then(ok); } };
      return q; } }) };
}

test("a customer's document keeps its media id, file name and caption in one readable text; no link, hash or type", () => {
  const event = read(doc);
  assert.equal(event.media_id, "1234567890123");
  assert.equal(event.media_body, "[Document, saving a copy] Ground floor plan.pdf #1234567890123\nOur villa drawing\nplease quote");
  assert.equal(event.body, null);
  assert.equal(event.body_kind, "media");
  for (const leak of ["lookaside", "sha256", "abc", "application/pdf"]) assert.equal(JSON.stringify(event).includes(leak), false, leak);
});

test("an image and a video are kept the same way; without a caption the text is one line", () => {
  assert.equal(read({ type: "image", image: { id: "55555", caption: " site photo " } }).media_body, "[Image, saving a copy] #55555\nsite photo");
  assert.equal(read({ type: "video", video: { id: "66666" } }).media_body, "[Video, saving a copy] #66666");
  assert.equal(read({ type: "document", document: { id: "77777" } }).media_body, "[Document, saving a copy] #77777");
});

test("the first line always ends with the media id, whatever the file is called", () => {
  for (const filename of ["a\nb #999999.pdf", "\u202Efdp.exe", "x".repeat(500), "plan #12345", "مخطط الفيلا.pdf"]) {
    const body = read({ type: "document", document: { id: "1234567890123", filename, caption: "#424242 second line" } }).media_body;
    const [first, ...rest] = body.split("\n");
    assert.match(first, /^\[Document, saving a copy\] .{1,200} #1234567890123$/u);
    assert.equal(/[\u0000-\u001f\u202e]/.test(first), false);
    assert.deepEqual(rest, ["#424242 second line"]);
  }
  assert.ok(mediaPendingBody("document", { id: "12345", filename: "", caption: "y".repeat(5000) }).length <= 4096);
});

test("no usable id, other kinds and our own outgoing files keep the marker only", () => {
  for (const id of [42, "", "12", "../1234567", "1234567 ", null]) assert.equal(customerMedia({ type: "document", document: { id, filename: "a.pdf" } }), null);
  for (const type of ["sticker", "audio", "location", "contacts", "text", "__proto__", "constructor"]) assert.equal(customerMedia({ type, [type]: { id: "1234567890123" } }), null);
  assert.equal(mediaPendingBody("sticker", { id: "12345", filename: "", caption: "" }), null);
  const echo = read(doc, "smb_message_echoes");
  assert.equal(echo.direction, "outbound");
  assert.equal("media_id" in echo, false); assert.equal("media_body" in echo, false);
  assert.equal(messageBodyKind("document", null), "media");
});

test("the stored row gets the text only while it is empty; the database writer never sees the id or the file name", async () => {
  const db = fakeDb();
  const summary = await recordWhatsAppAdEvents(db, [read(doc)], { internalKeys: new Set() });
  assert.equal(summary.recorded, 1);
  assert.deepEqual(Object.keys(db.calls.rpc[0].p_event).filter((k) => k.startsWith("media")), []);
  assert.equal(db.calls.rpc[0].p_event.body, null);
  assert.deepEqual(db.calls.updates, [{ table: "whatsapp_message_events", values: { body: read(doc).media_body },
    filters: { waba_id: channel.waba_id, message_id: "w1", message_type: "document", "body:is": null } }]);
});

test("a failed write is reported apart from voice notes and never fails lead intake; with the privacy gate closed nothing is written", async () => {
  const bad = await recordWhatsAppAdEvents(fakeDb({ updateError: { code: "x" } }), [read(doc)], { internalKeys: new Set() });
  assert.equal(bad.failed, 0); assert.equal(bad.recorded, 1); assert.equal(bad.media_failed, 1); assert.equal(bad.voice_failed, undefined);
  const db = fakeDb();
  await recordWhatsAppAdEvents(db, [{ ...read(doc), body: null, media_id: undefined, media_body: undefined }], { internalKeys: new Set() });
  assert.equal(db.calls.updates.length, 0);
});

test("a voice note is still marked exactly as before", async () => {
  const db = fakeDb();
  await recordWhatsAppAdEvents(db, [read({ type: "audio", audio: { id: "1234567890123" } })], { internalKeys: new Set() });
  assert.deepEqual(db.calls.updates[0].values, { body: `${VOICE_PENDING_PREFIX}1234567890123` });
  assert.equal(db.calls.updates[0].filters.message_type, "audio");
});

test("a file, its name and its caption never count for a Meta signal or as a stage answer", () => {
  const words = "I have a villa under construction in Nad Al Sheba and need full KNX smart home";
  const stage = { direction: "inbound", message_type: "interactive", body: "Design stage [stage_design]" };
  for (const message_type of ["document", "image", "video"]) {
    for (const body of [`${MEDIA_PENDING[message_type]} KNX villa Nad Al Sheba.pdf #12345\n${words}`, `[Document] KNX villa.pdf (PDF, 3 pages, 1.2 MB)\n${words}`, "Design stage [stage_design]", "Nad Al Sheba"]) {
      const m = { direction: "inbound", message_type, body };
      assert.equal(evaluateLeadQualification({ messages: [m] }).qualified, false);
      assert.equal(evaluateLeadQualification({ messages: [stage, m] }).qualified, false);
      assert.equal(isStageAnswer(m), false);
    }
  }
  assert.equal(evaluateLeadQualification({ messages: [{ direction: "inbound", message_type: "text", body: words }] }).qualified, true);
});

test("history import is unchanged: old files keep the marker only", () => {
  const out = extractWhatsAppHistory({ object: "whatsapp_business_account", entry: [{ id: channel.waba_id, changes: [{ field: "history", value: {
    messaging_product: "whatsapp", metadata: { phone_number_id: channel.phone_number_id, display_phone_number: channel.business_phone },
    history: [{ threads: [{ id: "971501234567", messages: [{ id: "h1", from: "971501234567", timestamp: String(now / 1000 - 3600), ...doc }] }] }] } }] }] }, [channel], now);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].body, null);
  assert.equal(out.messages[0].body_kind, "media");
  assert.equal(JSON.stringify(out.messages[0]).includes("floor plan"), false);
  assert.deepEqual(Object.keys(out.messages[0]).filter((k) => k.startsWith("media")), []);
});

test("a file row does not hold back the AI note", () => {
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const lead = "11111111-1111-4111-8111-111111111111";
  const events = [{ conversation_id: "k", direction: "inbound", body: "Hello", occurred_at: at(90) }, { conversation_id: "k", direction: "inbound", body: "Villa", occurred_at: at(80) },
    { conversation_id: "k", direction: "inbound", body: "[Document, saving a copy] plan.pdf #123456", occurred_at: at(70) }];
  assert.equal(selectQueue({ leads: [{ id: lead, created_at: at(100), archived: false }], conversations: [{ id: "k", lead_id: lead }], events, now }).length, 1);
});
