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
import { decideLeadSubmitted, evaluateLeadQualification, planQualifiedSend, salesFeedbackVerdict } from "../src/lib/whatsapp-capi-qualify.mjs";
import { buildWhatsAppCapiPayload, sendWhatsAppCapiPayload, WA_CAPI_EVENT_MAX_AGE_SECONDS } from "../src/lib/whatsapp-capi.mjs";

const WA_CAPI_TABLE = "whatsapp_capi_events";
const MAX_ATTEMPTS = 5;
// A LeadSubmitted event that will not be sent is parked by setting attempts to the maximum while the status stays pending (the
// status CHECK has no value for it, so no migration). The number also records why: 5 = held for another reason (before 12-28: the customer's words never
// qualified; since then: the words said "not a customer"), 6 = sales said the lead is invalid. To release one by hand: set attempts back to 0.
const PARKED_UNQUALIFIED = MAX_ATTEMPTS;
const PARKED_SALES_INVALID = MAX_ATTEMPTS + 1;
// Rows read per run. Only `limit` of them are processed; the rest of the window lets events for leads rated poor (skipped, left
// in the queue) be passed over so they never block newer events.
const SCAN_ROWS = 500;
const COLUMNS = "id, lead_id, waba_id, ctwa_clid, event_name, event_time, value, currency, status, attempts, lease_id, lease_until, created_at";

export async function sendWhatsAppCapiEvents(db, { execute = false, limit = 50, clock = () => Date.now(),
  send = sendWhatsAppCapiPayload, env = process.env } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid send limit");
  // Way back to the rule of 12-22 without a release: WA_CAPI_LEADSUBMITTED_RULE=qualified_only. Any other value: the 12-28 rule.
  const qualifiedOnly = env.WA_CAPI_LEADSUBMITTED_RULE === "qualified_only";
  const queue = await db.from("whatsapp_capi_events").select(COLUMNS)
    .in("status", ["pending", "failed", "sending"]).lt("attempts", MAX_ATTEMPTS)
    .order("created_at", { ascending: true }).limit(SCAN_ROWS);
  if (queue.error) throw new Error("WhatsApp CAPI queue unavailable");
  const summary = { mode: execute ? "execute" : "dry_run", examined: 0, delivered: 0, failed: 0, busy: 0,
    review_required: 0, errors: 0, exhausted: 0, review_pending: 0, skipped_rated_bad: 0, held_unqualified: 0, skipped_unqualified: 0, skip_mark_failed: 0, sales_valid: 0, held_sales_invalid: 0, skipped_sales_invalid: 0, held_not_customer: 0, released_ad_conversation: 0 };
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
    // Queued but unsent and sales have since said the lead is invalid (poor / fake / job seeker / duplicate; Sam 12-22: an invalid lead's
    // unsent events are not sent): leave it in the queue untouched (no send, no alert), and do not let it use up this run's batch.
    // When the rating cannot be read the event waits for the next run instead of being sent blind.
    if (row.event_name === "QualifiedLead" && row.lead_id) {
      let rated = null; let unread = false;
      try { const read = await db.from("leads").select("quality, stage").eq("id", row.lead_id).maybeSingle(); if (read?.error) unread = true; else rated = read?.data ?? null; } catch { unread = true; }
      if (unread) { summary.busy++; continue; }
      // the same reading of "sales said invalid" as for LeadSubmitted (rating, or the stage marked fake while unrated)
      if (salesFeedbackVerdict({ lead: { quality: rated?.quality, stage: rated?.stage } }).verdict === "invalid") { summary.skipped_rated_bad++; continue; }
    }
    // Sam 12-28: a LeadSubmitted event (ad conversation with a click id) is sent on the next run unless the lead is clearly invalid:
    // sales said invalid, or - while sales have said nothing - the customer's own words say "not a customer" (job seeker, supplier,
    // no project, by accident). Sales saying valid always sends. See src/lib/whatsapp-capi-qualify.mjs. An event that may not be
    // sent stays pending untouched and is judged again on every run, so later feedback still releases it. Once 7 days old it is
    // parked: status stays pending but attempts is set to the maximum (5 = the words said not a customer, 6 = sales said invalid),
    // which takes it out of the queue query and out of the alerts (exhausted counts only failed/sending). 7 days is also the age
    // Meta accepts for the click time. Events held under the earlier "qualified only" rule were left untouched (attempts unchanged),
    // so they go out on the first run of this version while younger than 7 days. Other events are unaffected.
    // With WA_CAPI_LEADSUBMITTED_RULE=qualified_only the rule of 12-22 applies instead (sales valid, or the customer's words qualify).
    if (row.event_name === "LeadSubmitted") {
      let action = "hold"; let reason = "none";
      try {
        // Any read error holds the event: never send and never park on incomplete information.
        const lead = await db.from("leads").select("quality, stage, final_status, quotation_value").eq("id", row.lead_id).maybeSingle();
        if (lead.error) throw new Error("lead");
        let sales = salesFeedbackVerdict({ lead: lead.data });
        if (sales.verdict === "none") {
          // No rating, amount or stage: a QualifiedLead event for the same lead also comes only from sales actions (see the gate's header).
          const qualified = await db.from(WA_CAPI_TABLE).select("id").eq("lead_id", row.lead_id).eq("event_name", "QualifiedLead").limit(1);
          if (qualified.error) throw new Error("qualified");
          sales = salesFeedbackVerdict({ lead: lead.data, hasQualifiedEvent: (qualified.data || []).length > 0 });
        }
        let qualification = null;
        if (sales.verdict === "none") {
          const conversations = await db.from("whatsapp_conversations").select("id").eq("lead_id", row.lead_id).eq("waba_id", row.waba_id).limit(20);
          if (conversations.error) throw new Error("conversation");
          const ids = (conversations.data || []).map((c) => c.id).filter(Boolean);
          let history = [];
          if (ids.length) {
            // Newest first, so a long conversation is still judged on its latest messages.
            const read = await db.from("whatsapp_message_events").select("direction, message_type, body").in("conversation_id", ids)
              .eq("direction", "inbound").order("occurred_at", { ascending: false }).limit(300);
            if (read.error) throw new Error("messages");
            history = (read.data || []).slice().reverse();
          }
          qualification = evaluateLeadQualification({ messages: history });
        }
        const decision = decideLeadSubmitted({ sales, qualification, qualifiedOnly });
        reason = decision.reason;
        action = planQualifiedSend({ eventName: row.event_name, createdAtMs: Date.parse(row.created_at || ""), eventTimeSec: Number(row.event_time),
          nowMs: clock(), qualification: decision });
      } catch { action = "hold"; reason = "none"; }
      // A pending row, or one whose earlier send failed, is parked (back to pending, so it raises no alert); a row being sent just waits.
      // A row left in "sending" by a run that stopped is parked too once its lease is over.
      const stale = row.status === "sending" && !(Date.parse(row.lease_until || "") > clock());
      if (action === "hold" || (action === "skip" && row.status !== "pending" && row.status !== "failed" && !stale)) {
        summary.held_unqualified++; if (reason === "sales_invalid") summary.held_sales_invalid++; if (reason === "not_a_customer") summary.held_not_customer++;
        continue;
      }
      if (action === "skip") {
        const count = () => { summary.skipped_unqualified++; if (reason === "sales_invalid") summary.skipped_sales_invalid++; };
        if (execute) {
          try {
            const marked = await db.from(WA_CAPI_TABLE).update({ status: "pending", attempts: reason === "sales_invalid" ? PARKED_SALES_INVALID : PARKED_UNQUALIFIED })
              .eq("id", row.id).eq("status", row.status).eq("attempts", row.attempts).select("id").maybeSingle();
            // no row back = somebody else changed it in between: not parked, judged again next run
            if (marked.error) summary.skip_mark_failed++; else if (marked.data) count();
          } catch { summary.skip_mark_failed++; }
        } else count();
        continue;
      }
      // Counted when the event is released for sending by the sales feedback (also in a dry run); delivery is reported by `delivered`.
      if (reason === "sales_valid" && summary.examined < limit) summary.sales_valid++;
      // Released only because it is an ad conversation (no sales feedback, words neither qualify nor say "not a customer").
      if (reason === "ad_conversation" && summary.examined < limit) summary.released_ad_conversation++;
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
