// "Qualified only" gate for the WhatsApp CAPI LeadSubmitted event (Sam 2026-12-21).
// Pure functions: no database access, shared by scripts/whatsapp-capi-send.mjs and node:test.
//
// A LeadSubmitted event is sent only when ANY of these holds for the customer's (inbound) messages:
//   1. place + stage: the customer answered the construction-stage question (list/button option stage_* or the words
//      design / construction / renovation / moved in, English or Arabic) AND hand-typed at least 8 more characters
//      (the place) once the pre-filled ad sentence is removed;
//   2. drawings: the customer sent an image or a document;
//   3. explicit project need, in the hand-typed text with the pre-filled ad sentence removed:
//      a property word (villa, house, apartment, building, office, فيلا ...) together with a system/scope word
//      (KNX, wired, whole, full home, automation, smart home, سمارت ...), or a request for a quotation or a site visit.
// The sales rating is deliberately NOT part of this gate (it drives the separate QualifiedLead event only).
// Otherwise the event stays pending and is judged again on every run with the latest messages; once it is 7 days old
// it is parked (reported as skipped_unqualified; see the sender).

export const QUALIFY_MIN_TEXT_CHARS = 8;
export const UNQUALIFIED_EXPIRY_SECONDS = 7 * 86_400;
export const GATED_EVENTS = Object.freeze(["LeadSubmitted"]);
export const QUALIFYING_MEDIA_TYPES = Object.freeze(["image", "document"]);

// The ads' pre-filled sentence when the customer deleted the "(Ref XX)" tail but kept the wording (old and new ads).
const PREFILL_SENTENCES = [
  /(?:(?:hi|hello|hey)\b[\s,!.]*)?(?:newme\b[\s,!.]*)?i\s*(?:['’`]?d|\s+would)?\s+(?:like|want)\s+to\s+know\s+more\s+about\s+(?:an?\s+|the\s+)?(?:knx\s+)?smart\s+home\s+for\s+my\s+villa[\s.!]*/gi,
];

// Meta's own hand-off message after an instant form ("Hello! I filled out your form ... Full name: ... Phone number: ..."), in any
// language: it repeats the form answers, the customer typed none of it, and that lead is already reported through the form.
const FORM_HANDOFF = /\bfull\s+name\s*:/i;

const STAGE_ID = /\bstage_(design|construction|renovation|moved_in|other)\b/i;
// Titles of the list/button options and free-typed equivalents. "other" is only accepted through its option id/title.
const STAGE_WORDS = [
  /design(?:\s*stage)?/i, /under\s*construction/i, /construction/i, /can\s*wire/i, /renovat\w*/i, /refurb\w*/i,
  /moved\s*in/i, /already\s*(?:live|living)/i, /adding\s*features/i,
  // Longest phrase first: the place text is what is left after these are removed, so a whole stage phrase must go in one piece.
  /(?:في\s*)?مرحلة\s*(?:ال)?(?:تصميم|إنشاء|انشاء|بناء|تجديد|ترميم)/, /(?:قيد|تحت)\s*(?:الإنشاء|الانشاء|البناء|التجديد|الترميم)/,
  /(?:ال)?تصميم/, /(?:ال)?(?:إنشاء|انشاء)/, /(?:ال)?(?:تجديد|ترميم)/,
  /سكنت|أسكن|اسكن|مقيم|انتقلت|تم\s*السكن/,
];

// ---- explicit project need (rule 3) ----
const AR = "\\u0621-\\u064A"; // Arabic letters; \b does not work on them
const ar = (words, { prefix = "(?:و|ف)?(?:ال|لل|بال|ل|ب)?", suffix = "(?:ي|تي|نا|ك|كم|ه|ها|هم)?" } = {}) =>
  new RegExp(`(?<![${AR}])${prefix}(?:${words})${suffix}(?![${AR}])`, "g");
// System / scope words. They are blanked before the property words are looked up, so "smart home" alone is not a property.
const SCOPE_WORDS = [
  /\bknx\b/gi, /\b(?:hard[\s-]?)?wired\b/gi, /\bwiring\b/gi, /\bwhole\b/gi, /\bentire\b/gi,
  // "full house KNX" / "full villa automation": only "full" is the scope word, the property word after it must survive for the property lookup.
  /\bfull(?=\s+(?:home|house|villa|building|apartment|flat|office)s?\b)/gi, /\bfull\s+(?:automation|system)\b/gi, /\bfully\s+automated\b/gi,
  /\b(?:home\s+)?automation\b/gi, /\bsmart\s*(?:home|house|villa|building|apartment|office|system|lighting)s?\b/gi,
  // "smart home" in Arabic names the system, not a property: blank the whole phrase first.
  new RegExp(`(?<![${AR}])(?:ال)?(?:بيت|منزل|بيوت|منازل)\\s+(?:ال)?(?:ذكي|ذكية|ذكيه|سمارت)(?![${AR}])`, "g"), /سمارت\s*هوم/g,
  /كي\s*ان\s*اكس/g, ar("سمارت"), ar("ذكي|ذكية|ذكيه"), ar("أتمتة|اتمتة|اتمته|أتمته|اوتوميشن|أوتوميشن"), ar("كامل|كاملة|كامله|بالكامل", { suffix: "" }),
  new RegExp(`(?<![${AR}])(?:ال)?سلكي(?:ة|ه)?(?![${AR}])`, "g"), // wired; "لاسلكي" (wireless) is one word and does not match
];
const PROPERTY_WORDS = [
  /\b(?:villa|house|home|apartment|flat|penthouse|townhouse|duplex|building|office|mansion|palace|majlis)s?\b/i,
  ar("فيلا|فيلة|فيله|فيلت|فلة|فله|فلت|فلل|شقت|عمارت|بنايت|بيت|منزل|شقة|شقه|عمارة|عماره|مبنى|بناية|بنايه|مكتب|قصر|مجلس"),
];
// A request for a quotation or a site visit ("price" / "how much" alone is not one).
const REQUEST_WORDS = [
  /\bquot(?:e|es|ation|ations)\b/i, /\bestimate\b/i, /\bboq\b/i, /\bproposal\b/i,
  /\bsite\s+(?:visit|survey|inspection)\b/i, /\bvisit\s+(?:the\s+|my\s+|our\s+)?(?:site|villa|house|home|project|property|apartment|building|office)\b/i,
  /عرض\s*(?:ال)?(?:سعر|أسعار|اسعار)/, /تسعير(?:ة|ه)?/, /معاينة|معاينه/, /زيار(?:ة|ه)\s*(?:ال|لل)?(?:موقع|ميدانية|فيلا|بيت|منزل|مشروع)/,
];

/** Strip what the customer did not type: the ad's pre-filled sentence (with or without its "(Ref XX)" code), Meta's form hand-off message, and known templates. */
export function stripPrefill(text, templates = []) {
  if (typeof text !== "string" || FORM_HANDOFF.test(text)) return "";
  const normalize = (v) => v.toLowerCase().replace(/\s+/g, " ").trim();
  const known = new Set(templates.filter((t) => typeof t === "string" && t.trim()).map(normalize));
  // The pre-filled message is one sentence ending in "(Ref XX)": drop everything up to and including that code, keep what follows.
  let rest = text.replace(/^[^\n]*?\(\s*ref\s*[A-Za-z0-9]{1,8}\s*\)[.!]?/gim, " ");
  for (const re of PREFILL_SENTENCES) rest = rest.replace(re, " ");
  const kept = rest.split(/\n+/).filter((part) => !known.has(normalize(part)));
  let joined = kept.join(" ").replace(/[ \t]+/g, " ").trim();
  if (known.has(normalize(joined))) joined = "";
  return joined;
}

const isInbound = (m) => m && m.direction === "inbound";

/** True when this inbound message answers the stage question (option id/title or typed keyword). */
export function isStageAnswer(message) {
  if (!isInbound(message)) return false;
  if (message.message_type === "interactive" || message.message_type === "button") {
    // The only interactive message the auto-reply sends is the stage list, so any list/button answer counts as the stage answer.
    return true;
  }
  const body = typeof message.body === "string" ? message.body : "";
  if (message.message_type !== "text" || !body) return false;
  // The pre-filled ad sentence and the form hand-off are never an answer; what the customer typed after the pre-filled sentence in the same message can be.
  const typed = stripPrefill(body);
  if (!typed) return false;
  if (STAGE_ID.test(typed)) return true;
  return STAGE_WORDS.some((re) => re.test(typed));
}

/** Typed text of a customer's message after removing the pre-filled sentence (empty for non-text messages). */
export function handwrittenText(message, templates = []) {
  if (!isInbound(message) || message.message_type !== "text" || typeof message.body !== "string") return "";
  return stripPrefill(message.body, templates);
}

/** True when hand-typed text (pre-filled sentence already removed) states a concrete project need. */
export function hasExplicitProjectNeed(typed) {
  if (typeof typed !== "string" || !typed.trim()) return false;
  if (REQUEST_WORDS.some((re) => re.test(typed))) return true;
  let rest = typed; let scope = false;
  for (const re of SCOPE_WORDS) rest = rest.replace(re, () => { scope = true; return " "; });
  return scope && PROPERTY_WORDS.some((re) => { re.lastIndex = 0; return re.test(rest); });
}

/**
 * Decide whether a LeadSubmitted event is qualified.
 * messages: [{direction, message_type, body}] for the lead's conversation(s); templates: extra pre-filled sentences.
 * Returns { qualified, reason } where reason is stage_and_text | media | project_need | none.
 */
export function evaluateLeadQualification({ messages = [], templates = [] } = {}) {
  const inbound = (messages || []).filter(isInbound);
  if (inbound.some((m) => QUALIFYING_MEDIA_TYPES.includes(m.message_type))) return { qualified: true, reason: "media" };
  const stageMessages = inbound.filter(isStageAnswer);
  const typedParts = [];
  for (const m of inbound) {
    const typed = handwrittenText(m, templates);
    if (!typed) continue;
    typedParts.push(typed);
    if (!stageMessages.length) continue;
    if (stageMessages.includes(m)) {
      // One message carrying both the stage and the place: the text left after the stage words must still be long enough.
      let rest = typed;
      for (const re of STAGE_WORDS) rest = rest.replace(new RegExp(re.source, `${re.flags.replace("g", "")}g`), " ");
      rest = rest.replace(/\bstage_[a-z_]+\b/gi, " ").replace(/[\s,.;:!?\-–—،؛]+/g, " ").trim();
      if (rest.length >= QUALIFY_MIN_TEXT_CHARS) return { qualified: true, reason: "stage_and_text" };
    } else if (typed.length >= QUALIFY_MIN_TEXT_CHARS) return { qualified: true, reason: "stage_and_text" };
  }
  // The need may be spread over several short messages ("I have a villa" / "need full KNX"), so judge all typed text together.
  if (hasExplicitProjectNeed(typedParts.join(" \n "))) return { qualified: true, reason: "project_need" };
  return { qualified: false, reason: "none" };
}

/**
 * Action for one queued event: "send" (not gated or qualified), "hold" (unqualified, younger than 7 days), "skip" (unqualified, 7 days old).
 * createdAtMs: when the event was queued; eventTimeSec: the click time Meta will be told (Meta accepts 7 days); nowMs: current time.
 */
export function planQualifiedSend({ eventName, createdAtMs, eventTimeSec, nowMs, qualification }) {
  if (!GATED_EVENTS.includes(eventName)) return "send";
  if (qualification?.qualified) return "send";
  if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= UNQUALIFIED_EXPIRY_SECONDS * 1000) return "skip";
  if (Number.isFinite(eventTimeSec) && nowMs / 1000 - eventTimeSec >= UNQUALIFIED_EXPIRY_SECONDS) return "skip";
  return "hold";
}
