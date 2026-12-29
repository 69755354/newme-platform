// External authorization: Meta App Secret HMAC, exact opt-in channel allowlist.
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { extractWhatsAppEvents, isWhatsAppEventFresh, verifyWhatsAppSignature, type PilotChannel } from "@/lib/whatsapp-pilot.mjs";
import { extractWhatsAppAdEvents } from "@/lib/whatsapp-ctwa.mjs";
import { extractWhatsAppHistory, hasHistorySyncFields, historySyncEnabled, recordWhatsAppHistory, MAX_HISTORY_WEBHOOK_BYTES } from "@/lib/whatsapp-history.mjs";
import { logger } from "@/lib/logger";
import { markIntakeDegraded } from "@/lib/intake-degraded.mjs";
import { adLeadsEnabled, extractWhatsAppSalesEvents, extractWhatsAppSalesHistory, organicLeadsEnabled, partitionChannelsByPurpose, recordSalesEventsForRoute, recordSalesHistoryForRoute, recordWhatsAppAdEvents, salesChannelsEnabled } from "@/lib/whatsapp-ctwa-ingest.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// History chunks are larger than ordinary messages; the signature is still checked before anything is parsed.
const MAX_BODY_BYTES = MAX_HISTORY_WEBHOOK_BYTES;
const reply = (body: Record<string, unknown>, status = 200) => NextResponse.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});

export async function GET(request: Request) {
  const token = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (!token || process.env.WHATSAPP_PILOT_ENABLED !== "true") return reply({ error: "pilot_disabled" }, 503);
  const query = new URL(request.url).searchParams;
  if (query.get("hub.mode") !== "subscribe" || query.get("hub.verify_token") !== token) return reply({ error: "forbidden" }, 403);
  const challenge = query.get("hub.challenge");
  if (!challenge || !/^\d{1,128}$/.test(challenge)) return reply({ error: "invalid_challenge" }, 400);
  return new Response(challenge, { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  // The Meta app that owns the WABA subscription signs with META_APP_SECRET; WHATSAPP_APP_SECRET is
  // accepted too. Either one matching is enough.
  const secrets = [process.env.WHATSAPP_APP_SECRET, process.env.META_APP_SECRET].filter((v): v is string => Boolean(v));
  const salt = process.env.WHATSAPP_PILOT_CONTACT_SALT;
  if (process.env.WHATSAPP_PILOT_ENABLED !== "true" || secrets.length === 0 || !salt) return reply({ error: "pilot_disabled" }, 503);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply({ error: "unsupported_media_type" }, 415);
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return reply({ error: "payload_too_large" }, 413);
  const reader = request.body?.getReader();
  if (!reader) return reply({ error: "invalid_body" }, 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        return reply({ error: "payload_too_large" }, 413);
      }
      chunks.push(chunk.value);
    }
  } catch {
    return reply({ error: "invalid_body" }, 400);
  }
  const bytes = Buffer.concat(chunks);
  if (!verifyWhatsAppSignature(bytes, request.headers.get("x-hub-signature-256"), secrets)) return reply({ error: "invalid_signature" }, 403);
  let payload: unknown;
  try { payload = JSON.parse(bytes.toString("utf8")); }
  catch { return reply({ error: "invalid_json" }, 400); }
  try {
    const { data: channels, error } = await supabaseAdmin.from("whatsapp_pilot_channels").select("*").eq("enabled", true);
    if (error) return reply({ error: "channel_lookup_failed" }, 503);
    // Channels are split by purpose first. Salesperson numbers ('sales') never reach the intake parsers below; a purpose that
    // is neither intake nor sales is written nowhere. Intake and follow_up rows pass through exactly as before.
    const split = partitionChannelsByPurpose(channels ?? []);
    const intakeChannels = split.intake as PilotChannel[];
    if (split.rejected) logger.error({ operation: "whatsapp_webhook", code: "channel_purpose_unknown" }, "enabled whatsapp channel with an unknown purpose is ignored");
    if (split.missing) logger.warn({ operation: "whatsapp_webhook", code: "channel_purpose_missing" }, "whatsapp channel row without a purpose handled as intake");
    let events;
    try { events = extractWhatsAppEvents(payload, intakeChannels, salt); }
    catch { return reply({ error: "invalid_payload" }, 400); }
    // Parsing a bounded batch may cross the age boundary. Recheck just before
    // dispatch. Database admission independently enforces expiry, maintenance
    // health and deletion cutoffs under its transaction lock.
    const writeTime = Date.now();
    events = events.filter(event => isWhatsAppEventFresh(Date.parse(event.occurred_at), writeTime));
    let pilotFailed = false;
    if (events.length) {
      // A single statement is atomic. Existing rows are never updated; surviving
      // keys deduplicate retries. The database suppresses deleted-customer retries.
      const { error: writeError } = await supabaseAdmin.from("whatsapp_pilot_events").upsert(events, {
        onConflict: "channel_id,message_id", ignoreDuplicates: true,
      });
      pilotFailed = Boolean(writeError);
      if (writeError) {
        // Error level on purpose (S35 B5): this is how a stale privacy-maintenance heartbeat shows up in Sentry. Code only.
        logger.error({ operation: "whatsapp_webhook", code: `pilot_write_refused_${String(writeError.code ?? "unknown").slice(0, 20)}` },
          "whatsapp pilot write refused (privacy gate closed or stale): leads are still taken without message text");
        markIntakeDegraded("whatsapp");
      }
    }
    // S35 B5: the database privacy admission (stale maintenance, expiry, deletion cutoff) guards the pilot table only. It
    // used to answer 503 here BEFORE the ad path, so a stalled maintenance job silently rejected every new ad lead. The lead
    // path no longer depends on the pilot table: it runs either way. While the gate is closed message TEXT is not stored
    // (body removed, only the kind marker stays), so privacy rules hold and the lead is still created with its minimal
    // fields. The delivery then still answers 503 so Meta re-sends it once the gate reopens and the pilot rows are not lost;
    // the lead path is idempotent per message id and customer phone, so the re-send creates nothing twice.
    // Click-to-WhatsApp attribution: match or create the lead and keep the ad click id. It runs
    // for the same verified body, is idempotent per message id and customer phone, and a failure
    // makes Meta retry the whole delivery, so no ad lead is lost. Ids, times and the text of text messages are
    // stored (S21), plus a voice note's media id until it is converted to text and a customer file's media id, name and caption; media links and ad body text never are.
    let adFailed = false;
    let intakeEventCount = events.length;
    if (adLeadsEnabled()) {
      try {
        const adEvents = extractWhatsAppAdEvents(payload, intakeChannels, writeTime)
          .filter(event => isWhatsAppEventFresh(Date.parse(event.occurred_at), writeTime))
          .map(event => (pilotFailed ? { ...event, body: null, media_id: undefined, media_body: undefined } : event));
        intakeEventCount += adEvents.length;
        if (adEvents.length) {
          const summary = await recordWhatsAppAdEvents(supabaseAdmin, adEvents, { createOrganic: organicLeadsEnabled() });
          adFailed = summary.failed > 0;
          if (summary.voice_failed) logger.error({ operation: "whatsapp_webhook", code: "voice_media_id_not_stored" }, "voice note will not be converted to text");
          if (summary.media_failed) logger.error({ operation: "whatsapp_webhook", code: "customer_media_id_not_stored" }, "customer file will not be saved");
        }
      } catch { adFailed = true; }
    }
    if (adFailed) return reply({ error: "ad_event_write_failed" }, 503);
    if (pilotFailed) return reply({ error: "event_write_failed" }, 503);
    // Salesperson numbers: own tables, existing lead linked by phone, nothing else (no lead, no dispatch notice, no Meta event,
    // no reply, no follow-up monitor). Runs after the intake path has succeeded, so an intake failure still answers 503 first
    // and the retry carries both. A failure here answers 503 (Meta re-sends; the writer is idempotent) only when this
    // delivery had no intake events, so an intake event is never replayed because of a sales failure; in a mixed delivery
    // the failure is logged by code only.
    if (split.sales.length && salesChannelsEnabled()) {
      let salesFailed = false;
      try {
        const salesEvents = extractWhatsAppSalesEvents(payload, split.sales as PilotChannel[], writeTime)
          .filter(event => isWhatsAppEventFresh(Date.parse(event.occurred_at), writeTime));
        if (salesEvents.length) salesFailed = (await recordSalesEventsForRoute(supabaseAdmin, salesEvents)).failed > 0;
      } catch { salesFailed = true; }
      if (salesFailed) {
        logger.error({ operation: "whatsapp_webhook", code: "sales_event_write_failed" }, "salesperson whatsapp message not stored");
        if (intakeEventCount === 0) return reply({ error: "sales_event_write_failed" }, 503);
      }
    }
    // History of salesperson numbers goes ONLY to the sales history writer (never to the intake history writer) and its
    // phone contacts are not stored at all. A failed batch answers 503 (after the intake history below has run) when this
    // delivery had no intake events, so Meta re-sends; the writer is idempotent. Logs carry codes and counts only.
    let salesHistoryFailed = false;
    if (split.sales.length && salesChannelsEnabled() && historySyncEnabled() && hasHistorySyncFields(payload)) {
      try {
        const parsed = extractWhatsAppSalesHistory(payload, split.sales, writeTime);
        if (parsed.declined) logger.warn({ operation: "whatsapp_webhook", code: "sales_history_declined", count: parsed.declined }, "salesperson number history sharing declined");
        if (parsed.no_phone) logger.warn({ operation: "whatsapp_webhook", code: "sales_history_no_phone", count: parsed.no_phone }, "salesperson history messages without a phone number skipped");
        if (parsed.messages.length) {
          const summary = await recordSalesHistoryForRoute(supabaseAdmin, parsed.messages);
          if (summary.rejected) logger.warn({ operation: "whatsapp_webhook", code: "sales_history_rejected", count: summary.rejected }, "salesperson history entries rejected");
          salesHistoryFailed = summary.failed > 0;
        }
      } catch { salesHistoryFailed = true; }
      if (salesHistoryFailed) logger.error({ operation: "whatsapp_webhook", code: "sales_history_write_failed" }, "salesperson whatsapp history not stored");
    }
    // One-time coexistence sync (S25): chat history and phone contacts are stored as backfilled rows only.
    // They never reach the lead writer, the follow-up monitor or Meta. A failed write answers 503 so Meta
    // retries the delivery; rows already stored are skipped by the database.
    if (historySyncEnabled() && hasHistorySyncFields(payload)) {
      try {
        const parsed = extractWhatsAppHistory(payload, intakeChannels, writeTime);
        if (parsed.messages.length || parsed.contacts.length) {
          const summary = await recordWhatsAppHistory(supabaseAdmin, parsed);
          if (summary.failed > 0) return reply({ error: "history_write_failed" }, 503);
        }
      } catch { return reply({ error: "history_write_failed" }, 503); }
    }
    if (salesHistoryFailed && intakeEventCount === 0) return reply({ error: "sales_history_write_failed" }, 503);
    return reply({ received: true });
  } catch {
    // Do not log raw bodies, customer identifiers, secrets or database errors.
    return reply({ error: "storage_unavailable" }, 503);
  }
}
