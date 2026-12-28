import assert from "node:assert/strict";
import test from "node:test";
import { extractWhatsAppAdEvents, voiceMediaId, VOICE_PENDING_PREFIX } from "../../src/lib/whatsapp-ctwa.mjs";
import { recordWhatsAppAdEvents } from "../../src/lib/whatsapp-ctwa-ingest.mjs";
import { evaluateLeadQualification } from "../../src/lib/whatsapp-capi-qualify.mjs";
import { selectQueue } from "../../src/lib/wa-ai-notes.mjs";

const channel = { id: "c", phone_number_id: "123456789", waba_id: "987654321", business_phone: "15551234567", enabled: true, accept_since: "2026-10-19T00:00:00.000Z" };
const now = Date.parse("2026-10-19T12:00:00Z");
const payload = (message) => ({ object: "whatsapp_business_account", entry: [{ id: channel.waba_id, changes: [{ field: "messages", value: {
  messaging_product: "whatsapp", metadata: { phone_number_id: channel.phone_number_id, display_phone_number: channel.business_phone },
  messages: [{ id: "w1", from: "971501234567", timestamp: String(now / 1000 - 60), ...message }] } }] }] });
const read = (message) => extractWhatsAppAdEvents(payload(message), [channel], now)[0];
const audio = { type: "audio", audio: { id: "1234567890123", mime_type: "audio/ogg; codecs=opus", sha256: "abc", voice: true, url: "https://lookaside.example/x" } };

function fakeDb({ updateError = null, rpcError = null } = {}) {
  const calls = { rpc: [], updates: [] };
  return { calls, rpc: async (_name, args) => { calls.rpc.push(args); return { data: rpcError ? null : { duplicate: false }, error: rpcError }; },
    from: (table) => ({ update: (values) => {
      const filters = {}; const q = { eq: (k, v) => { filters[k] = v; return q; }, is: (k, v) => { filters[`${k}:is`] = v; return q; },
        then: (ok) => { calls.updates.push({ table, values, filters }); return Promise.resolve({ error: updateError }).then(ok); } };
      return q; } }) };
}

test("a voice note keeps its media id and nothing else about the file", () => {
  const event = read(audio);
  assert.equal(event.media_id, "1234567890123");
  assert.equal(event.body, null);
  assert.equal(event.body_kind, "media");
  for (const leak of ["lookaside", "sha256", "abc", "audio/ogg"]) assert.equal(JSON.stringify(event).includes(leak), false, leak);
});

test("media that are not kept never carry a media id, and a malformed id is dropped", () => {
  assert.equal("media_id" in read({ type: "sticker", sticker: { id: "1234567890123" } }), false);
  assert.equal(voiceMediaId({ type: "document", document: { id: "1234567890123" } }), null);
  for (const id of [42, "", "12", "../1234567", "1234567 ", null]) assert.equal(voiceMediaId({ type: "audio", audio: { id } }), null);
});

test("the stored row gets the pending marker only while it is empty; the database writer never sees the id", async () => {
  const db = fakeDb();
  const summary = await recordWhatsAppAdEvents(db, [read(audio)], { internalKeys: new Set() });
  assert.equal(summary.recorded, 1);
  assert.equal("media_id" in db.calls.rpc[0].p_event, false);
  assert.deepEqual(db.calls.updates, [{ table: "whatsapp_message_events", values: { body: `${VOICE_PENDING_PREFIX}1234567890123` },
    filters: { waba_id: channel.waba_id, message_id: "w1", message_type: "audio", "body:is": null } }]);
});

test("a failed marker is reported but never fails lead intake; a failed lead write leaves no marker", async () => {
  const bad = await recordWhatsAppAdEvents(fakeDb({ updateError: { code: "x" } }), [read(audio)], { internalKeys: new Set() });
  assert.equal(bad.failed, 0); assert.equal(bad.recorded, 1); assert.equal(bad.voice_failed, 1);
  const db = fakeDb({ rpcError: { code: "x" } });
  assert.equal((await recordWhatsAppAdEvents(db, [read(audio)], { internalKeys: new Set() })).failed, 1);
  assert.equal(db.calls.updates.length, 0);
});

test("a text message causes no extra write", async () => {
  const db = fakeDb();
  await recordWhatsAppAdEvents(db, [read({ type: "text", text: { body: "Hi" } })], { internalKeys: new Set() });
  assert.equal(db.calls.updates.length, 0);
});

test("machine-made voice text never triggers a Meta signal by itself", () => {
  const words = "I have a villa under construction in Nad Al Sheba and need full KNX smart home";
  const qualified = (message_type, body) => evaluateLeadQualification({ messages: [{ direction: "inbound", message_type, body }] });
  assert.equal(qualified("text", words).qualified, true);
  assert.equal(qualified("audio", `[Voice message, English] ${words}`).qualified, false);
});

test("the AI note waits until every voice note has its text", () => {
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const args = { leads: [{ id: "11111111-1111-4111-8111-111111111111", created_at: at(100), archived: false }], conversations: [{ id: "k", lead_id: "11111111-1111-4111-8111-111111111111" }], now };
  const base = [{ conversation_id: "k", direction: "inbound", body: "Hello", occurred_at: at(90) }, { conversation_id: "k", direction: "inbound", body: "Villa", occurred_at: at(80) }];
  assert.equal(selectQueue({ ...args, events: [...base, { conversation_id: "k", direction: "inbound", body: `${VOICE_PENDING_PREFIX}123456`, occurred_at: at(70) }] }).length, 0);
  assert.equal(selectQueue({ ...args, events: [...base, { conversation_id: "k", direction: "inbound", body: `${VOICE_PENDING_PREFIX}123456`, occurred_at: at(1500) }] }).length, 1);
  assert.equal(selectQueue({ ...args, events: [...base, { conversation_id: "k", direction: "inbound", body: "[Voice message, Arabic] I need curtains", occurred_at: at(70) }] }).length, 1);
});
