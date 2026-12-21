// "Qualified only" gate for the WhatsApp CAPI LeadSubmitted event (Sam 2026-12-21; corrected 2026-12-22 after the review's
// counter-examples). Pure functions: no database access, shared by scripts/whatsapp-capi-send.mjs and node:test.
//
// A LeadSubmitted event is sent only when ANY of these holds for the customer's (inbound) messages:
//   1. place + stage: the customer answered the construction-stage question (list/button option stage_* or the words
//      design / construction / renovation / moved in, English or Arabic) AND typed where the project is. A typed text is a
//      place when it names a UAE emirate, city or community from src/lib/uae-places.mjs (any length: "JVC", "Mirdif", "دبي"),
//      or carries an address word (plot, street, phase, tower, منطقة, شارع ...), or - for names the list does not know -
//      still has 8 or more characters once greetings, thanks, price questions and other everyday words are removed.
//      A question, a greeting, "thank you", "how much?", a refusal, or a request for information about the company ("send me your
//      company profile") is never a place. A place without a stage answer never
//      qualifies by itself.
//   2. drawings confirmed by a person: the customer sent an image or a document AND, after that attachment arrived, a member of
//      staff wrote a lead note whose whole text is DRAWING_CONFIRMED (public.follow_up_logs, contact_type 'note', written through
//      the lead page by a signed-in employee; who and when are user_id and contact_time). Only the type of an attachment is stored
//      (no file name, caption or link), so the program cannot tell a floor plan from an unrelated photo or a CV: an attachment
//      never counts by itself, and neither a stage answer nor project words next to it make it a drawing (12-22 second review).
//      A note written before the attachment, a note with other words in it, a note without an author, the sales rating, and the
//      customer typing the same word in the chat do not count.
//   3. explicit project need, in the hand-typed text with the pre-filled ad sentence removed:
//      a property word (villa, house, apartment, building, office, فيلا ...) together with a system/scope word
//      (KNX, wired, whole, full home, automation, smart home, سمارت ...), or a request for a quotation or a site visit.
//      Sentences that decline ("I don't need a quotation", "not interested", "لا أريد") are left out before this is judged;
//      "price" / "how much" alone is not a request.
// A conversation in which the customer is looking for a job (CV, vacancy, وظيفة ...) never qualifies through its words
// (rules 1 and 3); a person's confirmation of the drawings (rule 2) stands by itself.
// The sales rating is deliberately NOT part of this gate (it drives the separate QualifiedLead event only).
// Otherwise the event stays pending and is judged again on every run with the latest messages; once it is 7 days old
// it is parked (reported as skipped_unqualified; see the sender).

import { hasUaePlace, normalizePlaceText } from "./uae-places.mjs";

export const QUALIFY_MIN_TEXT_CHARS = 8;
export const UNQUALIFIED_EXPIRY_SECONDS = 7 * 86_400;
export const GATED_EVENTS = Object.freeze(["LeadSubmitted"]);
export const QUALIFYING_MEDIA_TYPES = Object.freeze(["image", "document"]);
export const DRAWING_CONFIRMED_NOTE = "DRAWING_CONFIRMED";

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
  /\bdesign(?:ing)?(?:\s*stage)?\b/i, /\bunder\s*construction\b/i, /\bconstruction\b/i, /\bcan\s*wire\b/i, /\brenovat\w*/i, /\brefurb\w*/i,
  /\bmoved\s*in\b/i, /\balready\s*(?:live|living)\b/i, /\badding\s*features\b/i,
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

// ---- what is never a place, a drawing or a need ----
// A sentence that declines. Judged per sentence (split on . ! ? , ; and line breaks), so "No, it is a new villa in JVC" keeps its second half.
const REFUSAL = [
  /\b(?:do\s*not|don['’`]?t|dont|does\s*not|doesn['’`]?t|did\s*not|didn['’`]?t|no\s+longer|never|not)\s+(?:\w+\s+){0,3}?(?:need|want|interested|require|looking|like|send|quot\w*|visit|call|contact)\b/i,
  /\bno\s+(?:need|thanks|thank\s+you|quot\w*|visit|interest)\b/i, /\bnot\s+(?:now|needed|required|necessary|for\s+me)\b/i,
  /\b(?:wrong\s+number|by\s+mistake|unsubscribe|stop\s+(?:messaging|sending|contacting)|remove\s+me)\b/i,
  /(?:^|[^\u0621-\u064A])(?:لا|ما|مو|مش|ماني|لست|مب)\s*(?:أريد|اريد|نريد|أحتاج|احتاج|نحتاج|ابغى|أبغى|ابي|أبي|بدي|عايز|عاوز|محتاج|مهتم|ابا|أبا)/,
  /غير\s*مهتم|لا\s*شكرا|بالغلط|بالخطأ|بالخطا|رقم\s*(?:غلط|خطأ|خطا)/,
];
// Looking for work: the whole conversation is not a customer.
const JOB_SEEKER = [
  // "resume" alone is also a verb ("we will resume construction"): it counts only next to my / attached / sending.
  /\b(?:my|attached|attaching|sending)\s+(?:(?:you|my|the|an?|updated|latest|new|current|detailed)\s+){0,3}resume\b|\bresume\s+(?:attached|is\s+attached|for\s+your)\b/i,
  /\b(?:cv|c\.v\.?|résumé|curriculum\s+vitae|vacanc(?:y|ies)|hiring|recruit\w*|internship|job\s+(?:opening|opportunit\w+|application)|apply(?:ing)?\s+for|looking\s+for\s+(?:a\s+|any\s+)?(?:job|work|position)|job\s+seeker|any\s+jobs?)\b/i,
  /وظيف(?:ة|ه)|وظائف|سيرت?ي?\s*(?:ال)?ذاتي(?:ة|ه)|(?:ال)?سيرة\s*(?:ال)?ذاتية|توظيف|شاغر|ابحث\s+عن\s+(?:عمل|شغل)|أبحث\s+عن\s+(?:عمل|شغل)/,
];
// Only asks the price / asks something: an answer to "which community?" is not a question.
const PRICE_QUESTION = [/\bhow\s+much\b/i, /\b(?:price|prices|pricing|cost|costs|rate|rates|budget)\b/i, /كم\s*(?:ال)?سعر|بكم|(?:ال)?(?:سعر|اسعار|أسعار|تكلفة|تكلفه)/];
const QUESTION_MARK = /[?؟]/;
const QUESTION_START = [/^\s*(?:where|what|when|how|why|who|which|can|could|do|does|is|are|will|would)\b/i, /(?:^|\s)(?:اين|أين|وين|متى|كيف|هل|شو|ايش|إيش|ليش|لماذا|ماذا)(?:\s|$)/];
// Asks us for something or talks about the company (12-22 second review: "send me your company profile" after the stage answer
// was read as an unknown place name). Such a text is a place only through a known place name or an address word.
const INFO_REQUEST = [
  /\b(?:send|share|give|show|tell|provide|introduce|explain|forward|email|mail|describe)\b/i,
  /\b(?:company|profile|introduction|intro|portfolio|catalog(?:ue)?s?|brochures?|website|web\s*site|instagram|facebook|tiktok|youtube|linkedin|e-?mail|presentation|references?|reviews?|experience|services?|products?|brands?|warranty|about\s+(?:you|your|u|newme))\b/i,
  /(?:^|[^\u0621-\u064A])(?:و|ف)?(?:ال|لل|بال|ل|ب)?(?:شرك(?:ة|ه|ت)|بروفايل|ملف|تعريف|نبذ(?:ة|ه)|كتالوج|كتالوغ|بروشور|موقعكم|انستقرام|انستغرام|انستا|فيسبوك|خدمات|منتجات|اعمال|أعمال|ضمان)(?:كم|ك|نا|كن)?(?:$|[^\u0621-\u064A])/,
  /(?:^|[^\u0621-\u064A])(?:ارسل|أرسل|ارسلوا|أرسلوا|ابعث|ابعثوا|عرفني|عرفوني|اعطني|أعطني|اعطوني|ورني|وروني)/,
];
// Address words: a text carrying one is a place even when the community is not in the list.
const PLACE_CUES = [
  /\b(?:plot|street|st\.|road|rd\.|phase|block|tower|cluster|sector|district|community|compound|zone)\b/i, /\bvilla\s*(?:no\.?|number|#)?\s*\d+/i,
  /(?:^|[^\u0621-\u064A])(?:منطق(?:ة|ه)|شارع|حي|قطع(?:ة|ه)|مجمع|برج|مخطط\s*رقم|بلوك)(?:$|[^\u0621-\u064A])/,
];
// Everyday words that are never part of a place name. What is left of a typed text after these (and the stage words) are
// removed is taken as an unknown place name when it is long enough.
const EVERYDAY = new Set((
  "hi hello hey hii helo dear sir madam mr mrs good morning afternoon evening night thanks thank you thx ty tnx ok okay okey k yes no yeah yep yup nope sure fine great nice cool perfect " +
  "please pls plz kindly i im me my mine we us our you your yours u ur it its is am are was were be been the a an and or but so to for of in on at by with from about this that these those there here " +
  "want wanna need like would will shall can could may do does did done have has had know more less info information details detail send sent share call called contact number phone " +
  "price prices pricing cost costs much many how what when where which who why quote quotation quotations offer offers catalog catalogue brochure brochures " +
  "smart home homes house villa villas apartment flat system systems automation knx wired wireless zigbee wifi panel panels switch switches lighting light lights curtain curtains " +
  "project projects new just got get keys key interested interest looking look tell let any some all not now later today tomorrow soon time visit showroom location address " +
  "whatsapp message messages msg reply waiting wait still too also very really only one two three first asap as possible sorry noted welcome bye see check checking " +
  "photo photos picture pictures pic image images file files pdf attached attachment video videos " +
  "مرحبا مرحبه السلام سلام عليكم وعليكم اهلا هلا هاي شكرا مشكور مشكورين تمام تم اوكي اوك نعم لا اي ايوه ايه كم السعر سعر الاسعار اسعار بكم ابغي ابغا ابي اريد نريد احتاج بدي ممكن لو سمحت " +
  "من فضلك تفاصيل التفاصيل معلومات ارسل ارسلوا ابعث اتصل اتصلوا رقم بيت البيت ذكي الذكي سمارت هوم نظام النظام فيلا الفيلا شقه منزل انا عندي في علي عن هل ما هذا هذه الله يعطيك يعطيكم العافيه " +
  "صباح مساء الخير النور ورحمه وبركاته حياك حياكم ان شاء باذن جزاك خير صوره صور ملف"
).split(/\s+/).map((w) => normalizePlaceText(w)).filter(Boolean));

// Sentence ends, commas, line breaks and a contrast word ("... but please send a quotation") start a new part.
const PART_BREAK = /([.!?؟\n,;،؛]+|\s+(?:but|however|though|instead|لكن|ولكن|بس)\s+)/i;
const declines = (part) => REFUSAL.some((re) => re.test(part));
// A refusal with no object of its own ("no longer need it", "not now", "not needed anymore") refers to what was said just before.
const RETRACTS = /\b(?:it|that|this|them|one|anymore|any\s+more|any\s+longer|no\s+longer|not\s+now|not\s+(?:needed|required|necessary))\b|(?:^|[^\u0621-\u064A])(?:الآن|الان|حاليا|حالياً)(?:$|[^\u0621-\u064A])/i;
/** The typed text without the parts that decline. Text without any refusal comes back unchanged (spacing between messages matters to the need rule). */
export function withoutRefusals(typed) {
  if (typeof typed !== "string") return "";
  if (!declines(typed)) return typed;
  const pieces = typed.split(PART_BREAK); // text, separator, text, separator ...
  const drop = new Set();
  for (let i = 0; i < pieces.length; i += 2) {
    if (!declines(pieces[i])) continue;
    drop.add(i);
    // "... a quote but no longer need it" / "... a site visit but not now": a refusal that points back takes the part before it along
    // (same message only: a line break is a new message).
    if (i >= 2 && RETRACTS.test(pieces[i]) && !/\n/.test(pieces[i - 1])) drop.add(i - 2);
  }
  let out = "";
  for (let i = 0; i < pieces.length; i += 2) {
    if (pieces[i].trim() && !drop.has(i)) out += pieces[i];
    out += /\n/.test(pieces[i + 1] ?? "") ? " \n " : " ";
  }
  return out.replace(/[ \t]+/g, " ").trim();
}
/** True when the customer is looking for a job, not for a project. */
export function isJobSeekerText(typed) {
  return typeof typed === "string" && JOB_SEEKER.some((re) => re.test(typed));
}

/**
 * True when a typed text (pre-filled sentence and stage words already removed) says where the project is.
 * A known UAE place name of any length, an address word, or an unknown name of 8+ characters; never a refusal, a question about
 * the price, a greeting or thanks.
 */
export function isPlaceText(typed) {
  if (typeof typed !== "string" || !typed.trim() || isJobSeekerText(typed)) return false;
  const kept = withoutRefusals(typed);
  if (!kept.trim()) return false;
  if (hasUaePlace(kept)) return true;
  if (QUESTION_MARK.test(typed) || QUESTION_START.some((re) => re.test(kept)) || PRICE_QUESTION.some((re) => re.test(kept))) return false;
  if (PLACE_CUES.some((re) => re.test(kept))) return true;
  if (INFO_REQUEST.some((re) => re.test(kept))) return false;
  // The staff confirmation word typed by the customer in the chat is not a place name (and never a confirmation).
  if (/drawings?[\s_-]*confirm/i.test(kept)) return false;
  const left = normalizePlaceText(kept).split(" ").filter((word) => word && !EVERYDAY.has(word) && !/^\d+$/.test(word));
  return left.join(" ").length >= QUALIFY_MIN_TEXT_CHARS;
}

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
export function hasExplicitProjectNeed(text) {
  if (typeof text !== "string" || !text.trim() || isJobSeekerText(text)) return false;
  const typed = withoutRefusals(text); // "I don't need a quotation" is not a request for one
  if (!typed.trim()) return false;
  if (REQUEST_WORDS.some((re) => re.test(typed))) return true;
  let rest = typed; let scope = false;
  for (const re of SCOPE_WORDS) rest = rest.replace(re, () => { scope = true; return " "; });
  return scope && PROPERTY_WORDS.some((re) => { re.lastIndex = 0; return re.test(rest); });
}

/** True when a lead note is a member of staff's drawing confirmation: contact_type 'note', an author, and nothing but the word (any letter case, outer blanks ignored). */
export function isDrawingConfirmationNote(note) {
  return Boolean(note) && note.contact_type === "note" && typeof note.user_id === "string" && note.user_id.length > 0
    && typeof note.summary === "string" && note.summary.trim().toUpperCase() === DRAWING_CONFIRMED_NOTE;
}

/** True when the customer sent an image or a document and a drawing confirmation note was written after it arrived. */
export function hasConfirmedDrawing(messages = [], notes = []) {
  const received = (messages || []).filter((m) => isInbound(m) && QUALIFYING_MEDIA_TYPES.includes(m.message_type))
    .map((m) => Date.parse(m.occurred_at ?? "")).filter(Number.isFinite);
  if (!received.length) return false;
  const first = Math.min(...received);
  return (notes || []).some((note) => isDrawingConfirmationNote(note) && Date.parse(note.contact_time ?? "") > first);
}

/**
 * Decide whether a LeadSubmitted event is qualified.
 * messages: [{direction, message_type, body, occurred_at}] for the lead's conversation(s); templates: extra pre-filled sentences;
 * notes: the lead's notes [{contact_type, user_id, summary, contact_time}] (only needed when the customer sent an attachment).
 * Returns { qualified, reason } where reason is drawing_confirmed | stage_and_text | project_need | none.
 */
export function evaluateLeadQualification({ messages = [], templates = [], notes = [] } = {}) {
  const inbound = (messages || []).filter(isInbound);
  const typedOf = new Map();
  for (const m of inbound) { const typed = handwrittenText(m, templates); if (typed) typedOf.set(m, typed); }
  const allTyped = [...typedOf.values()].join(" \n ");
  // Rule 2: an attachment counts only once a person has confirmed, after it arrived, that it is a project drawing.
  if (hasConfirmedDrawing(inbound, notes)) return { qualified: true, reason: "drawing_confirmed" };
  if (isJobSeekerText(allTyped)) return { qualified: false, reason: "none" };
  const stageMessages = inbound.filter(isStageAnswer);
  // Rule 1: a place counts only together with a stage answer.
  if (stageMessages.length) {
    for (const [m, typed] of typedOf) {
      let rest = typed;
      if (stageMessages.includes(m)) {
        // One message carrying both the stage and the place: judge what is left after the stage words.
        for (const re of STAGE_WORDS) rest = rest.replace(new RegExp(re.source, `${re.flags.replace("g", "")}g`), " ");
        rest = rest.replace(/\bstage_[a-z_]+\b/gi, " ").replace(/[\s,.;:!\-–—،؛()[\]]+/g, " ").trim();
      }
      if (isPlaceText(rest)) return { qualified: true, reason: "stage_and_text" };
    }
  }
  // Rule 3. The need may be spread over several short messages ("I have a villa" / "need full KNX"), so judge all typed text together.
  if (hasExplicitProjectNeed(allTyped)) return { qualified: true, reason: "project_need" };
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
