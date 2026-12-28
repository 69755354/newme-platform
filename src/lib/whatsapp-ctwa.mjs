import { waPhoneKey } from "./lead-contact.mjs";
// Click-to-WhatsApp (CTWA) ad attribution parsing. Pure functions shared by the
// webhook route, the sender and node:test.
//
// What is kept: the customer's phone number (needed to match or create the lead, exactly as the
// CRM already stores it), the ad referral ids and, since S21, the text of text messages (`body`).
// Media, reactions and other message kinds keep only a kind marker (`body_kind`). Ad body text,
// and media links are never copied out of the webhook body. Exceptions: a voice note's media id (voiceMediaId) and, since
// 2026-12-28, a customer's document / image / video: its media id, file name and caption (customerMedia).
import { isWhatsAppEventFresh } from "./whatsapp-pilot.mjs";
import { adIdFromRefCode } from "./whatsapp-ref-codes.mjs";

const CTWA_CLID = /^[A-Za-z0-9_-]{10,512}$/;
const NUMERIC_ID = /^[0-9]{5,32}$/;
const digitsOf = (value) => typeof value === "string" && /^\+?\d{7,15}$/.test(value) ? value.replace(/^\+/, "") : null;
const clip = (value, max) => {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, max) : null;
};

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker", "location", "contacts"]);
export const MAX_MESSAGE_BODY = 4096;

const clean = (value) => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();

/**
 * The text of a text message, control characters removed (line breaks and tabs kept), at most 4096 characters.
 * A customer's answer to a list/button message (interactive list_reply / button_reply, or a template quick-reply button)
 * is kept as "<title> [<id>]" so the stage choice (stage_design ...) can be read back; this is the customer's own choice, not free text.
 */
export function messageBody(message) {
  let text = null;
  if (message?.type === "text" && typeof message?.text?.body === "string") text = clean(message.text.body);
  else if (message?.type === "interactive") {
    const reply = message.interactive?.list_reply ?? message.interactive?.button_reply;
    if (reply && typeof reply === "object") {
      const title = typeof reply.title === "string" ? clean(reply.title).slice(0, 200) : "";
      const id = typeof reply.id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(reply.id) ? reply.id : "";
      text = [title, id ? `[${id}]` : ""].filter(Boolean).join(" ");
    }
  } else if (message?.type === "button" && typeof message?.button?.text === "string") text = clean(message.button.text).slice(0, 200);
  return text ? text.slice(0, MAX_MESSAGE_BODY) : null;
}

/** text = body kept, media = marker only, other = marker only (reactions, buttons, orders and so on). */
export function messageBodyKind(type, body) {
  if ((type === "interactive" || type === "button") && typeof body === "string" && body) return "text";
  return type === "text" ? "text" : MEDIA_TYPES.has(type) ? "media" : "other";
}

/**
 * A voice note's media id (digits only), so the host job can fetch the recording once and turn it into text. Owner decision
 * 2026-12-22: customers' voice notes are converted to text. Audio only; every other media kind still keeps a marker and nothing else.
 */
export function voiceMediaId(message) {
  const id = message?.type === "audio" ? message.audio?.id : null;
  return typeof id === "string" && /^[0-9]{5,32}$/.test(id) ? id : null;
}
/** What the row shows until the host job (newme-wa-voice) replaces it with the text. That job matches this exact prefix. */
export const VOICE_PENDING_PREFIX = "[Voice message, converting to text] #";

/**
 * A file the customer sent (document, image or video): its media id (digits only), file name and caption. Owner decision
 * 2026-12-28: files customers send (drawings above all) are kept. Stickers, locations and contacts still keep a marker only.
 * The file itself is fetched by a host job (tools/wa_media); no link is ever stored. Null when there is no usable id.
 */
export const MEDIA_PENDING = Object.freeze({ document: "[Document, saving a copy]", image: "[Image, saving a copy]", video: "[Video, saving a copy]" });
// One line, no control or text-direction characters: the name is shown to staff as it is.
const oneLine = (value, max) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
export function customerMedia(message) {
  const type = message?.type;
  if (!Object.hasOwn(MEDIA_PENDING, type)) return null;
  const part = message[type];
  const id = part?.id;
  if (typeof id !== "string" || !/^[0-9]{5,32}$/.test(id)) return null;
  const caption = typeof part.caption === "string" ? clean(part.caption).slice(0, 1000) : "";
  return { id, filename: type === "document" ? oneLine(part.filename, 200) : "", caption };
}
/**
 * What the row shows until the host job has saved the file: "[Document, saving a copy] plan.pdf #<media id>", the customer's
 * caption on the following lines. The job matches these exact prefixes and the trailing "#<digits>" of the first line, then
 * rewrites the first line ("[Document] plan.pdf (PDF, 3 pages, 1.2 MB)"); the caption stays as the customer wrote it.
 */
export function mediaPendingBody(type, media) {
  if (!media || !Object.hasOwn(MEDIA_PENDING, type)) return null;
  const first = [MEDIA_PENDING[type], media.filename, `#${media.id}`].filter(Boolean).join(" ");
  return (media.caption ? `${first}\n${media.caption}` : first).slice(0, MAX_MESSAGE_BODY);
}

/** Meta's click id is a url-safe token; anything else is treated as absent. */
export function normalizeCtwaClid(raw) {
  return typeof raw === "string" && CTWA_CLID.test(raw) ? raw : null;
}

/**
 * One key per UAE-or-international number, mirroring public.wa_phone_key() in the
 * database: digits only, "00" prefix dropped, local UAE spellings given 971, a
 * stray trunk 0 after 971 removed. Null when the input is not a plausible number.
 */
export function normalizeWhatsAppPhoneKey(raw) {
  // S39: the very rule of public.wa_phone_key(), kept in one place (lead-contact.mjs) for every entry point.
  return waPhoneKey(raw);
}

function cleanReferral(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sourceType = typeof raw.source_type === "string" && /^[a-z_]{1,20}$/.test(raw.source_type) ? raw.source_type : null;
  const sourceId = typeof raw.source_id === "string" && NUMERIC_ID.test(raw.source_id) ? raw.source_id : null;
  const url = clip(raw.source_url, 500);
  return {
    source_type: sourceType,
    // Only an ad id is an ad id; a post id is kept apart so it never lands in leads.ad_id.
    source_id: sourceId,
    source_url: url && /^https:\/\/[^\s]+$/i.test(url) ? url : null,
    headline: clip(raw.headline, 200),
    ctwa_clid: normalizeCtwaClid(raw.ctwa_clid),
  };
}

/**
 * Read every approved-channel message from a verified webhook body.
 * Fields: waba_id, phone_number_id, channel_id, customer_phone (digits), direction,
 * source, message_id, message_type, body, body_kind, occurred_at, profile_name, referral.
 */
export function extractWhatsAppAdEvents(payload, channels, now = Date.now()) {
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) throw new Error("invalid_whatsapp_payload");
  const configured = new Map(channels.filter((c) => c.enabled).map((c) => [c.phone_number_id, c]));
  const events = new Map();
  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (!["messages", "smb_message_echoes"].includes(change?.field)) continue;
      const value = change.value;
      const channel = configured.get(value?.metadata?.phone_number_id);
      if (!channel || entry.id !== channel.waba_id || value.messaging_product !== "whatsapp") continue;
      const business = digitsOf(channel.business_phone);
      const display = typeof value.metadata.display_phone_number === "string" ? value.metadata.display_phone_number.replace(/[ ()+.-]/g, "") : null;
      if (!business || digitsOf(display) !== business) continue;
      const inbound = change.field === "messages";
      const messages = inbound ? value.messages : value.message_echoes;
      const names = new Map();
      for (const contact of Array.isArray(value.contacts) ? value.contacts : []) {
        const id = digitsOf(contact?.wa_id);
        const name = clip(contact?.profile?.name, 200);
        if (id && name) names.set(id, name);
      }
      const acceptSince = Date.parse(channel.accept_since);
      for (const message of Array.isArray(messages) ? messages : []) {
        const customer = digitsOf(inbound ? message?.from : message?.to);
        const time = Number(message?.timestamp) * 1000;
        if (!customer || customer === business || typeof message?.id !== "string" || !message.id || message.id.length > 256) continue;
        if (typeof message.type !== "string" || !/^[a-z_]{1,40}$/.test(message.type)) continue;
        if (["unsupported", "unknown", "system", "call"].includes(message.type) || message.errors) continue;
        if (!inbound && digitsOf(message.from) !== business) continue;
        if (!isWhatsAppEventFresh(time, now) || !Number.isFinite(acceptSince) || time < acceptSince) continue;
        const key = `${channel.waba_id}:${message.id}`;
        const previous = events.get(key);
        const body = messageBody(message);
        let referral = inbound ? cleanReferral(message.referral) : null;
        // No referral from Meta: an ad code in the pre-filled first message still names the ad (no click id, so no Meta event).
        if (inbound && !referral) {
          const adId = adIdFromRefCode(body);
          if (adId) referral = { source_type: "ad", source_id: adId, source_url: null, headline: null, ctwa_clid: null };
        }
        // A replay of the same message keeps the first copy's click id.
        if (previous && (previous.referral || !referral)) continue;
        const media = inbound ? customerMedia(message) : null;
        events.set(key, {
          waba_id: channel.waba_id,
          phone_number_id: channel.phone_number_id,
          channel_id: channel.id,
          customer_phone: customer,
          direction: inbound ? "inbound" : "outbound",
          source: change.field,
          message_id: message.id,
          message_type: message.type,
          body,
          body_kind: messageBodyKind(message.type, body),
          ...(voiceMediaId(message) ? { media_id: voiceMediaId(message) } : {}),
          ...(media ? { media_id: media.id, media_body: mediaPendingBody(message.type, media) } : {}),
          occurred_at: new Date(time).toISOString(),
          profile_name: inbound ? names.get(customer) ?? null : null,
          referral,
        });
      }
    }
  }
  return [...events.values()];
}
