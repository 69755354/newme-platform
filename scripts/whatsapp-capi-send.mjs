#!/usr/bin/env node
// Prepared operator tool. Default is read-only; no scheduler is installed here.
// Sends queued click-to-WhatsApp events (LeadSubmitted, QualifiedLead, Purchase) to the Meta
// Conversions API for Business Messaging. Credentials come only from the server environment.
// Without META_WA_DATASET_ID the tool never sends: the queue just keeps filling.
import { randomUUID } from "node:crypto";
import { realpathSync as realpathOf } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { hashedContactKeys } from "../src/lib/meta-crm-events.ts";
import { DRAWING_CONFIRMED_NOTE, QUALIFYING_MEDIA_TYPES, evaluateLeadQualification, planQualifiedSend } from "../src/lib/whatsapp-capi-qualify.mjs";
import { buildWhatsAppCapiPayload, sendWhatsAppCapiPayload, WA_CAPI_EVENT_MAX_AGE_SECONDS } from "../src/lib/whatsapp-capi.mjs";

const WA_CAPI_TABLE = "whatsapp_capi_events";
const MAX_ATTEMPTS = 5;
// Rows read per run. Only `limit` of them are processed; the rest of the window lets events for leads rated poor (skipped, left
// in the queue) be passed over so they never block newer events.
const SCAN_ROWS = 500;
const COLUMNS = "id, lead_id, waba_id, ctwa_clid, event_name, event_time, value, currency, status, attempts, lease_id, lease_until, created_at";

export async function sendWhatsAppCapiEvents(db, { execute = false, limit = 50, clock = () => Date.now(),
  send = sendWhatsAppCapiPayload, env = process.env } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid send limit");
  const queue = await db.from("whatsapp_capi_events").select(COLUMNS)
    .in("status", ["pending", "failed", "sending"]).lt("attempts", MAX_ATTEMPTS)
    .order("created_at", { ascending: true }).limit(SCAN_ROWS);
  if (queue.error) throw new Error("WhatsApp CAPI queue unavailable");
  const summary = { mode: execute ? "execute" : "dry_run", examined: 0, delivered: 0, failed: 0, busy: 0,
    review_required: 0, errors: 0, exhausted: 0, review_pending: 0, skipped_rated_bad: 0, held_unqualified: 0, skipped_unqualified: 0, skip_mark_failed: 0, drawing_confirmed: 0 };
  // A failed event that used every attempt is never picked up again: surface it so the operator sees it.
  const exhausted = await db.from("whatsapp_capi_events").select("id").in("status", ["failed", "sending"]).gte("attempts", MAX_ATTEMPTS).limit(100);
  if (exhausted.error) throw new Error("WhatsApp CAPI queue unavailable");
  summary.exhausted = (exhausted.data || []).length;
  // Events already moved to review_required are outside the queue query but still undelivered:
  // count them so the read-only check and the exit status stay non-zero until an operator resolves them.
  const parked = await db.from("whatsapp_capi_events").select("id").eq("status", "review_required").limit(100);
  if (parked.error) throw new Error("WhatsApp CAPI queue unavailable");
  summary.review_pending = (parked.data || []).length;
  for (const row of queue.data || []) {
    // Queued but unsent and the lead has since been rated poor: leave it in the queue untouched (no send, no alert), and do not
    // let it use up this run's batch.
    if (row.event_name === "QualifiedLead" && row.lead_id) {
      let rated = null;
      try { rated = (await db.from("leads").select("quality").eq("id", row.lead_id).maybeSingle())?.data?.quality ?? null; } catch { /* lookup failure: treat as not rated */ }
      if (rated === "poor") { summary.skipped_rated_bad++; continue; }
    }
    // Sam 12-21: LeadSubmitted goes out only for a qualified conversation (stage answer + typed place, an explicit project need, or an
    // image/file that a member of staff confirmed as a project drawing with a lead note DRAWING_CONFIRMED written after it arrived;
    // the sales rating is not part of it). Otherwise it stays pending untouched and is judged again on every run with the
    // customer's latest messages, so a later answer still releases it. Once 7 days old it is parked as skipped_unqualified: status stays
    // pending but attempts is set to the maximum, which takes it out of the queue query without a migration (the status CHECK has no such
    // value) and out of the alerts (exhausted counts only failed/sending). To release one: set attempts back to 0. Other events are unaffected.
    if (row.event_name === "LeadSubmitted") {
      let action = "hold"; let reason = "none";
      try {
        // Any read error holds the event: never send and never expire on incomplete information.
        const conversations = await db.from("whatsapp_conversations").select("id").eq("lead_id", row.lead_id).eq("waba_id", row.waba_id).limit(20);
        if (conversations.error) throw new Error("conversation");
        const ids = (conversations.data || []).map((c) => c.id).filter(Boolean);
        let history = [];
        if (ids.length) {
          // Newest first, so a long conversation is still judged on its latest messages.
          const read = await db.from("whatsapp_message_events").select("direction, message_type, body, occurred_at").in("conversation_id", ids)
            .eq("direction", "inbound").order("occurred_at", { ascending: false }).limit(300);
          if (read.error) throw new Error("messages");
          history = (read.data || []).slice().reverse();
        }
        // The lead's notes are read only when the customer sent an image or a file: a staff note DRAWING_CONFIRMED written after it is
        // the confirmation that it is a project drawing. The exact-match test is in evaluateLeadQualification; this only narrows the read.
        let notes = [];
        if (history.some((m) => QUALIFYING_MEDIA_TYPES.includes(m.message_type))) {
          const noted = await db.from("follow_up_logs").select("user_id, contact_type, summary, contact_time").eq("lead_id", row.lead_id)
            .eq("contact_type", "note").ilike("summary", `%${DRAWING_CONFIRMED_NOTE}%`).order("contact_time", { ascending: false }).limit(50);
          if (noted.error) throw new Error("notes");
          notes = noted.data || [];
        }
        const qualification = evaluateLeadQualification({ messages: history, notes });
        reason = qualification.reason;
        action = planQualifiedSend({ eventName: row.event_name, createdAtMs: Date.parse(row.created_at || ""), eventTimeSec: Number(row.event_time),
          nowMs: clock(), qualification });
      } catch { action = "hold"; }
      // Only an untouched pending row is ever parked; anything else just waits.
      if (action === "hold" || (action === "skip" && row.status !== "pending")) { summary.held_unqualified++; continue; }
      if (action === "skip") {
        if (execute) {
          try {
            const marked = await db.from(WA_CAPI_TABLE).update({ attempts: MAX_ATTEMPTS }).eq("id", row.id).eq("status", row.status).eq("attempts", row.attempts).select("id").maybeSingle();
            if (marked.error) summary.skip_mark_failed++; else summary.skipped_unqualified++;
          } catch { summary.skip_mark_failed++; }
        } else summary.skipped_unqualified++;
        continue;
      }
      if (reason === "drawing_confirmed" && summary.examined < limit) summary.drawing_confirmed++;
    }
    if (summary.examined >= limit) break;
    summary.examined++;
    if (!execute) continue;
    try {
      const nowMs = clock();
      if (row.status === "sending" && Date.parse(row.lease_until || "") > nowMs) { summary.busy++; continue; }
      const ageSeconds = Math.floor(nowMs / 1000) - row.event_time;
      if (ageSeconds < 0) { summary.busy++; continue; }
      let payload;
      try {
        if (ageSeconds > WA_CAPI_EVENT_MAX_AGE_SECONDS) throw new Error("age");
        // Opt-in (WA_CAPI_SEND_HASHED_PHONE=true): Meta documents hashed ph next to ctwa_clid only loosely; verify with a test event first.
        let hashedPhone = null;
        if (env.WA_CAPI_SEND_HASHED_PHONE === "true") {
          try {
            const { data } = await db.from("leads").select("phone").eq("id", row.lead_id).maybeSingle();
            hashedPhone = data ? hashedContactKeys({ phone: data.phone }).ph ?? null : null;
          } catch { /* send without it */ }
        }
        payload = buildWhatsAppCapiPayload({ hashedPhone, eventId: row.id, wabaId: row.waba_id, ctwaClid: row.ctwa_clid,
          eventName: row.event_name, eventTime: row.event_time, value: row.value === null ? null : Number(row.value), currency: row.currency });
      } catch {
        await db.from("whatsapp_capi_events").update({ status: "review_required" })
          .eq("id", row.id).eq("status", row.status).eq("attempts", row.attempts);
        summary.review_required++;
        continue;
      }
      const leaseId = randomUUID();
      const claimed = await db.from("whatsapp_capi_events").update({
        status: "sending", attempts: row.attempts + 1, lease_id: leaseId,
        lease_until: new Date(clock() + 60_000).toISOString(),
      }).eq("id", row.id).eq("status", row.status).eq("attempts", row.attempts).select("id").maybeSingle();
      if (claimed.error) throw new Error("claim");
      if (!claimed.data) { summary.busy++; continue; }
      let outcome = "delivered";
      try { await send(payload); } catch { outcome = "failed"; }
      const done = await db.from("whatsapp_capi_events").update({
        status: outcome, ...(outcome === "delivered" ? { delivered_at: new Date().toISOString() } : {}),
      }).eq("id", row.id).eq("lease_id", leaseId).eq("status", "sending").select("id").maybeSingle();
      if (done.error || !done.data) throw new Error("receipt");
      summary[outcome]++;
    } catch { summary.errors++; }
  }
  // Only aggregate counts leave this tool; no lead ids, click ids, payloads or credentials.
  return summary;
}

// Main-module test by real path: systemd, cron and the Hermes scripts start this by the /opt/newme/current symlink, and Node
// reports import.meta.url as the resolved release directory, so comparing the unresolved argv[1] never matched there.
const isMainModule = () => { try { return Boolean(process.argv[1]) && realpathOf(process.argv[1]) === realpathOf(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMainModule()) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--execute")) {
    console.error("Usage: node scripts/whatsapp-capi-send.mjs [--execute] (default: read-only)");
    process.exitCode = 2;
  } else {
    try {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!url || !key) throw new Error("database configuration unavailable");
      const configured = Boolean(process.env.META_WA_DATASET_ID && (process.env.META_WA_CAPI_ACCESS_TOKEN || process.env.META_CAPI_ACCESS_TOKEN));
      const execute = args.includes("--execute") && configured;
      const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
      const summary = await sendWhatsAppCapiEvents(db, { execute });
      console.log(JSON.stringify({ ...summary, ...(args.includes("--execute") && !configured ? { queue_only: "META_WA_DATASET_ID or token not set" } : {}) }));
      if (summary.errors || summary.failed || summary.review_required || summary.exhausted || summary.review_pending) process.exitCode = 1;
    } catch {
      console.error("WhatsApp CAPI send did not complete; inspect aggregate queue health before retrying.");
      process.exitCode = 1;
    }
  }
}
