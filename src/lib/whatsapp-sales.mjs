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
