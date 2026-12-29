// Salesperson WhatsApp numbers (whatsapp_pilot_channels.purpose = 'sales'). Pure parsing, channel routing and a small writer.
//
// Rules this module guarantees:
//  - A sales channel is never handed to the intake parsers (pilot events, ad / lead writer, history sync): the webhook splits
//    the channel list first (partitionChannelsByPurpose), so the intake path sees exactly the rows it saw before.
//  - Sales messages are written only through record_whatsapp_sales_message(): own tables, existing lead linked by phone,
//    no lead created, no dispatch notice, no Meta event, no auto reply, no follow-up monitor input.
//  - Referral / click ids, media ids and voice or file markers are never read here (nothing hosts a job for them).
import { messageBody, messageBodyKind } from "./whatsapp-ctwa.mjs";
import { isWhatsAppEventFresh } from "./whatsapp-pilot.mjs";

const digitsOf = (value) => typeof value === "string" && /^\+?\d{7,15}$/.test(value) ? value.replace(/^\+/, "") : null;

export function salesChannelsEnabled(env = process.env) {
  return env.WHATSAPP_SALES_CHANNELS_ENABLED !== "false";
}

/**
 * Split enabled channels by purpose.
 *  intake: 'intake' and 'follow_up' (the webhook never told them apart; unchanged), plus a row object that has no `purpose`
 *          property at all (a pre-purpose fixture shape; the database column is NOT NULL, so a real row always has it).
 *          Those are counted in `missing` so the route can say so loudly.
 *  sales:  'sales'.
 *  rejected: anything else (null, empty, other text, other types). It is written NOWHERE: not as intake, not as sales.
 * The intake list keeps the input order and the very same row objects.
 */
export function partitionChannelsByPurpose(channels) {
  const out = { intake: [], sales: [], rejected: 0, missing: 0 };
  for (const channel of Array.isArray(channels) ? channels : []) {
    if (!channel || typeof channel !== "object") { out.rejected++; continue; }
    if (!Object.hasOwn(channel, "purpose")) { out.intake.push(channel); out.missing++; continue; }
    if (channel.purpose === "intake" || channel.purpose === "follow_up") out.intake.push(channel);
    else if (channel.purpose === "sales") out.sales.push(channel);
    else out.rejected++;
  }
  return out;
}

/**
 * Read every message of an enabled sales channel from a verified webhook body (the same channel, display number, age and
 * accept_since checks as the intake parser). Fields: channel_id, waba_id, phone_number_id, customer_phone (digits),
 * direction, source, message_id, message_type, body, body_kind, occurred_at. No referral and no media id by design.
 */
export function extractWhatsAppSalesEvents(payload, salesChannels, now = Date.now()) {
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) throw new Error("invalid_whatsapp_payload");
  const configured = new Map((Array.isArray(salesChannels) ? salesChannels : []).filter((c) => c?.enabled && c.purpose === "sales").map((c) => [c.phone_number_id, c]));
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
      const acceptSince = Date.parse(channel.accept_since);
      for (const message of Array.isArray(messages) ? messages : []) {
        const customer = digitsOf(inbound ? message?.from : message?.to);
        const time = Number(message?.timestamp) * 1000;
        if (!customer || customer === business || typeof message?.id !== "string" || !message.id || message.id.length > 256) continue;
        if (typeof message.type !== "string" || !/^[a-z_]{1,40}$/.test(message.type)) continue;
        if (["unsupported", "unknown", "system", "call"].includes(message.type) || message.errors) continue;
        if (!inbound && digitsOf(message.from) !== business) continue;
        if (!isWhatsAppEventFresh(time, now) || !Number.isFinite(acceptSince) || time < acceptSince) continue;
        const key = `${channel.id}:${message.id}`;
        if (events.has(key)) continue;
        const body = messageBody(message);
        events.set(key, {
          channel_id: channel.id,
          waba_id: channel.waba_id,
          phone_number_id: channel.phone_number_id,
          customer_phone: customer,
          direction: inbound ? "inbound" : "outbound",
          source: change.field,
          message_id: message.id,
          message_type: message.type,
          body,
          body_kind: messageBodyKind(message.type, body),
          occurred_at: new Date(time).toISOString(),
        });
      }
    }
  }
  return [...events.values()];
}

/**
 * Write sales events one by one through the single writer. `internalKeys` is the set of staff / personal phone keys (the
 * route passes the server list plus profile phones): their text is never stored. Each event gets one retry; a failure is
 * counted, never thrown, so the caller decides what to answer. Idempotent: a replayed message is a `duplicate`.
 */
export async function recordWhatsAppSalesEvents(db, events, { internalKeys, normalizeKey } = {}) {
  const summary = { recorded: 0, duplicate: 0, linked: 0, internal: 0, rejected: 0, failed: 0 };
  for (const original of events) {
    const key = normalizeKey ? normalizeKey(original?.customer_phone) : null;
    const internal = Boolean(key && internalKeys?.has(key));
    // Text never leaves this function for a staff phone (the database drops it again as a second line of defence).
    const event = internal ? { ...original, body: null, body_kind: "other", internal: true } : { ...original, internal: false };
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const { data, error } = await db.rpc("record_whatsapp_sales_message", { p_event: event });
        if (error) throw new Error("rpc_failed");
        done = true;
        if (data?.rejected) { summary.rejected++; continue; }
        summary.recorded++;
        if (data?.duplicate) summary.duplicate++;
        if (data?.linked) summary.linked++;
        if (data?.internal) summary.internal++;
      } catch { /* one more try, then counted */ }
    }
    if (!done) summary.failed++;
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------------------------------
// One-time coexistence history of a sales number. A separate parser from the intake one (whose results must not change):
// Meta may omit `thread.id` and `from` (phone number unavailable), so the customer phone is taken from the thread id, then
// thread.context.wa_id, then from / to. A user message without `from` but with `from_user_id` is inbound. A message with no
// phone anywhere is counted, never guessed. No accept_since limit for history, but the age must be sane.
// ---------------------------------------------------------------------------------------------------------------------
export const SALES_HISTORY_BATCH = 500;
export const SALES_HISTORY_MAX_AGE_DAYS = 200;
const SKIP_TYPES = new Set(["unsupported", "unknown", "system", "call"]);

export function extractWhatsAppSalesHistory(payload, salesChannels, now = Date.now()) {
  const out = { messages: [], declined: 0, no_phone: 0, skipped_group: 0 };
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) return out;
  const configured = new Map((Array.isArray(salesChannels) ? salesChannels : []).filter((c) => c?.enabled && c.purpose === "sales").map((c) => [c.phone_number_id, c]));
  const seen = new Set();
  const oldest = now - SALES_HISTORY_MAX_AGE_DAYS * 86_400_000;
  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== "history") continue;
      const value = change.value;
      const channel = configured.get(value?.metadata?.phone_number_id);
      if (!channel || entry.id !== channel.waba_id || value.messaging_product !== "whatsapp") continue;
      const business = digitsOf(channel.business_phone);
      const display = typeof value.metadata.display_phone_number === "string" ? value.metadata.display_phone_number.replace(/[ ()+.-]/g, "") : null;
      if (!business || digitsOf(display) !== business) continue;
      for (const chunk of Array.isArray(value.history) ? value.history : []) {
        if (Array.isArray(chunk?.errors) && chunk.errors.length) out.declined += 1;
        for (const thread of Array.isArray(chunk?.threads) ? chunk.threads : []) {
          if (typeof thread?.id === "string" && thread.id.includes("@")) { out.skipped_group += 1; continue; }
          const threadPhone = digitsOf(thread?.id) ?? digitsOf(thread?.context?.wa_id);
          for (const message of Array.isArray(thread?.messages) ? thread.messages : []) {
            if (typeof message?.id !== "string" || !message.id || message.id.length > 256) continue;
            if (typeof message.type !== "string" || !/^[a-z_]{1,40}$/.test(message.type) || SKIP_TYPES.has(message.type) || message.errors) continue;
            const from = digitsOf(message.from);
            const outbound = from === business;
            // No `from` and no `from_user_id`: direction unknown, so nothing is invented.
            if (!outbound && !from && typeof message.from_user_id !== "string") { out.no_phone += 1; continue; }
            const customer = threadPhone ?? (outbound ? digitsOf(message.to) : from);
            const time = Number(message.timestamp) * 1000;
            if (!customer) { out.no_phone += 1; continue; }
            if (customer === business || !Number.isSafeInteger(time) || time < oldest || time > now + 300_000) continue;
            const key = `${channel.id}:${message.id}`;
            if (seen.has(key)) continue; // the repeat of a media message in the same body
            seen.add(key);
            const body = messageBody(message);
            out.messages.push({
              waba_id: channel.waba_id, phone_number_id: channel.phone_number_id, customer_phone: customer,
              direction: outbound ? "outbound" : "inbound", message_id: message.id, message_type: message.type,
              body, body_kind: messageBodyKind(message.type, body), occurred_at: new Date(time).toISOString(),
            });
          }
        }
      }
    }
  }
  return out;
}

/**
 * Write parsed sales history through record_whatsapp_sales_history in batches of 500. Staff phones lose their text before
 * the call. A batch gets one retry; a failed batch is counted (the route answers 503 so Meta re-sends; the writer is
 * idempotent, so already stored rows are `duplicate`).
 */
export async function recordWhatsAppSalesHistory(db, messages, { internalKeys, normalizeKey } = {}) {
  const summary = { messages: messages.length, inserted: 0, duplicate: 0, rejected: 0, failed: 0 };
  for (let i = 0; i < messages.length; i += SALES_HISTORY_BATCH) {
    const batch = messages.slice(i, i + SALES_HISTORY_BATCH).map((original) => {
      const key = normalizeKey ? normalizeKey(original?.customer_phone) : null;
      const internal = Boolean(key && internalKeys?.has(key));
      return internal ? { ...original, body: null, body_kind: "other", internal: true } : { ...original, internal: false };
    });
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const { data, error } = await db.rpc("record_whatsapp_sales_history", { p_events: batch });
        if (error) throw new Error("rpc_failed");
        done = true;
        summary.inserted += Number(data?.inserted ?? 0);
        summary.duplicate += Number(data?.duplicate ?? 0);
        summary.rejected += Number(data?.rejected ?? 0);
      } catch { /* one more try, then counted */ }
    }
    if (!done) summary.failed++;
  }
  return summary;
}
