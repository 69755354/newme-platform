// Feeds verified WhatsApp events to the one database writer. Idempotent end to end: a
// replayed webhook, a retry after a partial failure and concurrent deliveries all leave
// one lead per customer phone (see record_whatsapp_ad_event in the S18 migration).
import { notifyNewLead } from "./lead-intake-notify.mjs";
import { MEDIA_PENDING, normalizeWhatsAppPhoneKey, VOICE_PENDING_PREFIX } from "./whatsapp-ctwa.mjs";
import { recordWhatsAppSalesEvents, recordWhatsAppSalesHistory } from "./whatsapp-sales.mjs";

export function organicLeadsEnabled(env = process.env) {
  return env.WHATSAPP_ORGANIC_LEADS_ENABLED !== "false";
}

/**
 * S45: staff and personal chats on the company number. NEWME_WA_INTERNAL_NUMBERS is a comma-separated list of E.164 numbers
 * (empty or unset = nobody excluded, behaviour unchanged). Returns the set of phone keys (same key as the database uses).
 */
export function internalNumberKeys(env = process.env) {
  const keys = new Set();
  for (const part of String(env.NEWME_WA_INTERNAL_NUMBERS ?? "").split(",")) {
    const key = normalizeWhatsAppPhoneKey(part.trim());
    if (key) keys.add(key);
  }
  return keys;
}

// Company staff are people with a phone number on their OS profile. Their chats are never leads, with no list to maintain in
// the repository: adding a number to a profile is enough. Cached for 5 minutes per database client; a failed read keeps the
// last good set (or none), so intake is never blocked by this check.
const STAFF_TTL_MS = 5 * 60_000;
const staffCache = new WeakMap();
export async function staffPhoneKeys(db, now = Date.now()) {
  if (!db || typeof db.from !== "function") return new Set();
  const hit = staffCache.get(db);
  if (hit && now - hit.at < STAFF_TTL_MS) return hit.keys;
  try {
    const { data, error } = await db.from("profiles").select("phone").not("phone", "is", null);
    if (error) throw new Error("profiles_read_failed");
    const keys = new Set();
    for (const row of Array.isArray(data) ? data : []) { const key = normalizeWhatsAppPhoneKey(row?.phone); if (key) keys.add(key); }
    staffCache.set(db, { at: now, keys });
    return keys;
  } catch {
    return hit?.keys ?? new Set();
  }
}

export function adLeadsEnabled(env = process.env) {
  return env.WHATSAPP_AD_LEADS_ENABLED !== "false";
}

// S35: tell the dispatchers about a lead this message just created. A replayed delivery (duplicate) repairs a lost
// notification for a lead that is still unassigned; the per-person event key keeps it to one notification. Never throws.
async function pingNewLead(db, result) {
  try {
    if (!result?.lead_id || !(result.lead_created || result.duplicate)) return true;
    const { data: lead, error } = await db.from("leads").select("id, customer_name, assigned_to, created_at").eq("id", result.lead_id).maybeSingle();
    if (error || !lead) return false;
    if (!result.lead_created && lead.assigned_to) return true;
    await notifyNewLead(db, lead);
    return true;
  } catch {
    return false;
  }
}

// Voice notes: leave the media id on the stored row for the host job that converts it to text. Only an empty audio row is
// touched, so a replayed delivery can never overwrite finished text. Best effort: a failure costs the text of one voice note
// (staff still hear it on the phone) and must never fail or repeat lead intake. Returns false on failure.
// Customer files (document / image / video, media_body set) work the same way: the row gets its readable pending line with
// the media id, for the host job that saves the file (tools/wa_media).
async function markMedia(db, event) {
  if (!event?.media_id) return true;
  const file = typeof event.media_body === "string" && event.media_body && Object.hasOwn(MEDIA_PENDING, event.message_type);
  const body = file ? event.media_body : `${VOICE_PENDING_PREFIX}${event.media_id}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { error } = await db.from("whatsapp_message_events").update({ body })
        .eq("waba_id", event.waba_id).eq("message_id", event.message_id).eq("message_type", file ? event.message_type : "audio").is("body", null);
      if (!error) return true;
    } catch { /* one more try */ }
  }
  return false;
}

export async function recordWhatsAppAdEvents(db, events, { createOrganic = true, internalKeys } = {}) {
  // Default: the server's NEWME_WA_INTERNAL_NUMBERS list plus every staff phone on an OS profile. An explicit set (tests) is used as given.
  if (!internalKeys) { internalKeys = new Set(internalNumberKeys()); for (const k of await staffPhoneKeys(db)) internalKeys.add(k); }
  const summary = { recorded: 0, duplicate: 0, leads_created: 0, attributed: 0, queued: 0, failed: 0 };
  for (const original of events) {
    try {
      // An internal number's chat is stored like any other, but can never create a lead or carry a click id (so no Meta event):
      // organic creation is off for it and its referral is dropped (the writer only creates an ad lead from a referral).
      const internal = internalKeys.size > 0 && internalKeys.has(normalizeWhatsAppPhoneKey(original?.customer_phone));
      const { media_id: mediaId, media_body: mediaBody, ...stored } = original;
      const event = internal ? { ...stored, referral: null } : stored;
      const { data, error } = await db.rpc("record_whatsapp_ad_event", { p_event: event, p_create_organic: internal ? false : createOrganic });
      if (error) throw new Error("rpc_failed");
      summary.recorded++;
      if (data?.duplicate) summary.duplicate++;
      if (data?.lead_created) summary.leads_created++;
      if (data?.attributed) summary.attributed++;
      if (data?.queued) summary.queued++;
      if (!(await pingNewLead(db, data))) summary.notify_failed = (summary.notify_failed ?? 0) + 1;
      if (!(await markMedia(db, { ...event, media_id: mediaId, media_body: mediaBody }))) {
        if (mediaBody) summary.media_failed = (summary.media_failed ?? 0) + 1; else summary.voice_failed = (summary.voice_failed ?? 0) + 1;
      }
    } catch {
      summary.failed++;
    }
  }
  return summary;
}

// Salesperson numbers (purpose 'sales'): the route calls these two; the intake writer above is not involved.
export { extractWhatsAppSalesEvents, extractWhatsAppSalesHistory, partitionChannelsByPurpose, salesChannelsEnabled } from "./whatsapp-sales.mjs";
export async function recordSalesEventsForRoute(db, events) {
  const internalKeys = new Set(internalNumberKeys());
  for (const k of await staffPhoneKeys(db)) internalKeys.add(k);
  return recordWhatsAppSalesEvents(db, events, { internalKeys, normalizeKey: normalizeWhatsAppPhoneKey });
}
export async function recordSalesHistoryForRoute(db, messages) {
  const internalKeys = new Set(internalNumberKeys());
  for (const k of await staffPhoneKeys(db)) internalKeys.add(k);
  return recordWhatsAppSalesHistory(db, messages, { internalKeys, normalizeKey: normalizeWhatsAppPhoneKey });
}
