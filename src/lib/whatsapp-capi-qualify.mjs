// "Qualified only" gate for the WhatsApp CAPI LeadSubmitted event (Sam 2026-12-21).
// Pure functions: no database access, shared by scripts/whatsapp-capi-send.mjs and node:test.
//
// A LeadSubmitted event is sent only when ANY of these holds for the conversation:
//   1. the customer answered the construction-stage question (list/button option stage_* or the words
//      design / construction / renovation / moved in, English or Arabic) AND wrote at least one more hand-typed
//      message of >= 8 characters after the pre-filled ad sentence is removed;
//   2. the customer sent an image or a document;
//   3. sales rated the lead good or normal.
// Otherwise the event stays pending; once it is 7 days old it is marked skipped_unqualified.

export const QUALIFY_MIN_TEXT_CHARS = 8;
export const UNQUALIFIED_EXPIRY_SECONDS = 7 * 86_400;
export const SKIPPED_UNQUALIFIED = "skipped_unqualified";
export const GATED_EVENTS = Object.freeze(["LeadSubmitted"]);
export const QUALIFYING_RATINGS = Object.freeze(["good", "normal"]);
export const QUALIFYING_MEDIA_TYPES = Object.freeze(["image", "document"]);

const STAGE_ID = /\bstage_(design|construction|renovation|moved_in|other)\b/i;
// Titles of the list/button options and free-typed equivalents. "other" is only accepted through its option id/title.
const STAGE_WORDS = [
  /design(?:\s*stage)?/i, /under\s*construction/i, /construction/i, /can\s*wire/i, /renovat\w*/i, /refurb\w*/i,
  /moved\s*in/i, /already\s*(?:live|living)/i, /adding\s*features/i,
  /تصميم/, /مرحلة\s*التصميم/, /قيد\s*(?:الإنشاء|الانشاء|البناء)/, /تحت\s*(?:الإنشاء|الانشاء|البناء)/, /إنشاء|انشاء/, /تجديد|ترميم/,
  /سكنت|أسكن|اسكن|مقيم|انتقلت|تم\s*السكن/,
];

/** Strip the ad's pre-filled sentence(s): any line/sentence with a "(Ref XX)" code, and anything equal to a known template. */
export function stripPrefill(text, templates = []) {
  if (typeof text !== "string") return "";
  const normalize = (v) => v.toLowerCase().replace(/\s+/g, " ").trim();
  const known = new Set(templates.filter((t) => typeof t === "string" && t.trim()).map(normalize));
  // The pre-filled message is one sentence ending in "(Ref XX)": drop everything up to and including that code, keep what follows.
  const withoutRef = text.replace(/^[^\n]*?\(\s*ref\s*[A-Za-z0-9]{1,8}\s*\)[.!]?/gim, " ");
  const kept = withoutRef.split(/\n+/).filter((part) => !known.has(normalize(part)));
  let joined = kept.join(" ").trim();
  if (known.has(normalize(joined))) joined = "";
  return joined;
}

const isInbound = (m) => m && m.direction === "inbound";

/** True when this inbound message answers the stage question (option id/title or typed keyword). */
export function isStageAnswer(message) {
  if (!isInbound(message)) return false;
  const body = typeof message.body === "string" ? message.body : "";
  if (!body && !(message.message_type === "interactive" || message.message_type === "button")) return false;
  if (message.message_type === "interactive" || message.message_type === "button") {
    // The only interactive message the auto-reply sends is the stage list, so any list/button answer counts as the stage answer.
    return true;
  }
  if (message.message_type !== "text") return false;
  if (/\(\s*ref\s*[A-Za-z0-9]{1,8}\s*\)/i.test(body)) return false; // the pre-filled ad sentence is never an answer
  if (STAGE_ID.test(body)) return true;
  return STAGE_WORDS.some((re) => re.test(body));
}

/** Typed text of a customer's message after removing the pre-filled sentence (empty for non-text messages). */
export function handwrittenText(message, templates = []) {
  if (!isInbound(message) || message.message_type !== "text" || typeof message.body !== "string") return "";
  return stripPrefill(message.body, templates);
}

/**
 * Decide whether a LeadSubmitted event is qualified.
 * messages: [{direction, message_type, body}] for the lead's conversation; rating: leads.quality; templates: pre-filled sentences.
 * Returns { qualified, reason } where reason is stage_and_text | media | rating | none.
 */
export function evaluateLeadQualification({ messages = [], rating = null, templates = [] } = {}) {
  if (QUALIFYING_RATINGS.includes(rating)) return { qualified: true, reason: "rating" };
  const inbound = (messages || []).filter(isInbound);
  if (inbound.some((m) => QUALIFYING_MEDIA_TYPES.includes(m.message_type))) return { qualified: true, reason: "media" };
  const stageMessages = inbound.filter(isStageAnswer);
  if (stageMessages.length) {
    for (const m of inbound) {
      const typed = handwrittenText(m, templates);
      if (!typed) continue;
      if (stageMessages.includes(m)) {
        // One message carrying both the stage and the place: the text left after the stage words must still be long enough.
        let rest = typed;
        for (const re of STAGE_WORDS) rest = rest.replace(new RegExp(re.source, `${re.flags.replace("g", "")}g`), " ");
        rest = rest.replace(/\bstage_[a-z_]+\b/gi, " ").replace(/[\s,.;:!?\-–—،؛]+/g, " ").trim();
        if (rest.length >= QUALIFY_MIN_TEXT_CHARS) return { qualified: true, reason: "stage_and_text" };
      } else if (typed.length >= QUALIFY_MIN_TEXT_CHARS) return { qualified: true, reason: "stage_and_text" };
    }
  }
  return { qualified: false, reason: "none" };
}

/**
 * Action for one queued event: "send" (not gated or qualified), "hold" (unqualified, younger than 7 days), "skip" (unqualified, 7 days old).
 * createdAtMs: when the event was queued; nowMs: current time.
 */
export function planQualifiedSend({ eventName, createdAtMs, nowMs, qualification }) {
  if (!GATED_EVENTS.includes(eventName)) return "send";
  if (qualification?.qualified) return "send";
  if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= UNQUALIFIED_EXPIRY_SECONDS * 1000) return "skip";
  return "hold";
}
