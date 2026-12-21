import assert from "node:assert/strict";
import test from "node:test";
import { extractWhatsAppAdEvents } from "../../src/lib/whatsapp-ctwa.mjs";
import { adIdFromRefCode, WHATSAPP_REF_CODES } from "../../src/lib/whatsapp-ref-codes.mjs";

const channel = { id: "channel-intake", phone_number_id: "123456789", waba_id: "987654321", business_phone: "15551234567", enabled: true, accept_since: "2026-10-19T00:00:00.000Z" };
const now = Date.parse("2026-10-19T12:00:00Z");
const seconds = (time) => String(Date.parse(time) / 1000);
const text = (id, body, extra = {}) => ({ id, from: "971501234567", timestamp: seconds("2026-10-19T01:00:00Z"), type: "text", text: { body }, ...extra });
const envelope = (field, list) => ({ object: "whatsapp_business_account", entry: [{ id: channel.waba_id, changes: [{ field, value: {
  messaging_product: "whatsapp", metadata: { phone_number_id: channel.phone_number_id, display_phone_number: channel.business_phone },
  [field === "messages" ? "messages" : "message_echoes"]: list } }] }] });
const PREFILL = "Hi NewMe, I'd like to know more about smart home for my villa. (Ref R13)";

test("every code maps to a numeric ad id", () => {
  assert.ok(Object.keys(WHATSAPP_REF_CODES).length >= 16);
  for (const [code, id] of Object.entries(WHATSAPP_REF_CODES)) {
    assert.match(code, /^[A-Z0-9]{2,4}$/);
    assert.match(id, /^[0-9]{5,32}$/);
  }
  assert.equal(new Set(Object.values(WHATSAPP_REF_CODES)).size, Object.keys(WHATSAPP_REF_CODES).length);
});

test("a code in the text names its ad; unknown codes, plain text and non-strings name nothing", () => {
  assert.equal(adIdFromRefCode(PREFILL), WHATSAPP_REF_CODES.R13);
  assert.equal(adIdFromRefCode("hello (ref r13) thanks"), WHATSAPP_REF_CODES.R13);
  assert.equal(adIdFromRefCode("Hi NewMe, I'd like to know more about smart home for my villa. (Ref IB)"), "120250997103890743");
  assert.equal(adIdFromRefCode("Hi NewMe, I'd like to know more about smart home for my villa. (Ref IK)"), "120250997104050743");
  assert.equal(adIdFromRefCode("Hi (Ref ZZ9)"), null);
  assert.equal(adIdFromRefCode("Ref R13"), null);
  assert.equal(adIdFromRefCode(null), null);
  assert.equal(adIdFromRefCode(42), null);
});

test("a pre-filled message without a Meta referral is attributed to the ad, with no click id", () => {
  const [event] = extractWhatsAppAdEvents(envelope("messages", [text("wamid.1", PREFILL)]), [channel], now);
  assert.deepEqual(event.referral, { source_type: "ad", source_id: WHATSAPP_REF_CODES.R13, source_url: null, headline: null, ctwa_clid: null });
  assert.equal(event.body, PREFILL);
});

test("Meta's own referral always wins over the code", () => {
  const referral = { source_type: "ad", source_id: "120210000000001", ctwa_clid: "AfcT3sTcLiCkId_abc-123XYZ" };
  const [event] = extractWhatsAppAdEvents(envelope("messages", [text("wamid.1", PREFILL, { referral })]), [channel], now);
  assert.equal(event.referral.source_id, "120210000000001");
  assert.equal(event.referral.ctwa_clid, "AfcT3sTcLiCkId_abc-123XYZ");
});

test("plain messages and our own outbound messages never get a referral from a code", () => {
  const [plain] = extractWhatsAppAdEvents(envelope("messages", [text("wamid.1", "Hi, price please")]), [channel], now);
  assert.equal(plain.referral, null);
  const echo = { id: "wamid.2", from: channel.business_phone, to: "971501234567", timestamp: seconds("2026-10-19T01:00:00Z"), type: "text", text: { body: PREFILL } };
  const [out] = extractWhatsAppAdEvents(envelope("smb_message_echoes", [echo]), [channel], now);
  assert.equal(out.direction, "outbound");
  assert.equal(out.referral, null);
});
