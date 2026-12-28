// Gate for the WhatsApp CAPI LeadSubmitted event. Pure functions: no database access, shared by
// scripts/whatsapp-capi-send.mjs and node:test.
//
// Owner's rule (Sam 2026-12-28, replaces the "qualified only" rule of 12-22 for the moment of sending): the ad set learns from what
// we send back, and a small budget gives too few qualified conversations to learn from. So a LeadSubmitted event - which exists only
// for a conversation that came from an ad and carries Meta's click id - is sent on the next run, unless the lead is clearly invalid:
//   - sales said the lead is invalid (salesFeedbackVerdict = "invalid": rated poor / fake / job seeker / duplicate, or stage fake) - the
//     same reading that keeps a QualifiedLead event back (skipped_rated_bad in the sender), or
//   - the customer's own words say they are not a customer (isJobSeekerText: looking for a job, selling to us, "no project", contacted
//     us by accident) while sales have not said anything. Sales saying "valid" overrides the words.
// Nothing else holds the event back: the place / stage / project-need rules below no longer decide whether it is sent, they only name
// the reason in the summary (stage_and_text, project_need, or ad_conversation when neither applies). QualifiedLead, the stronger
// signal, is queued and sent exactly as before.
// The earlier rule stays available as a switch for going back without a release: with WA_CAPI_LEADSUBMITTED_RULE=qualified_only in
// the sender's environment the event is again sent only when sales said valid or the words qualify (qualifiedOnly below).
// A sent event is never taken back (Meta has no way to do that); people whom sales later call invalid are handled outside this file.
//
// How sales feedback is read (unchanged, Sam 2026-12-22 "leads serve sales"):
//   A. Sales said the lead is valid  -> send, whatever the customer wrote (salesFeedbackVerdict = "valid").
//   B. Sales said the lead is invalid -> an event not yet sent is not sent (verdict "invalid").
//   C. Sales have not said anything (default / empty / system-written values) -> sent unless the words say "not a customer".
// Sales feedback is read from what already reaches the OS database, nothing new is asked from sales:
//   - leads.quality: written only by a person (OS rating, or the "Lead quality" dropdown of the Lead Register / the salespeople's
//     sheets through the twice-daily drive sync: Qualified->good, Nurture->normal, Valid->valid, Not fit/Low->poor, Invalid/Fake->fake,
//     Job seeker->job_seeker, Duplicate->duplicate). The default 'pending' ("Not assessed") and empty mean "no feedback yet".
//   - when the rating is still the default: a quotation amount, a stage from requirement_confirmed on (people only; 'new' is the
//     default and 'contacted' is set automatically by logging a contact), a won lead, or an existing QualifiedLead event for the same
//     lead (queued only from sales actions: OS rating / milestones, a quote in the sheet, or the daily read of the Lead Register's
//     dropdown, amount and written Day 1-5 feedback that shows drawings / quotation / site visit / meeting).
//   An explicit rating wins over those softer signs in both directions. A lost lead is not "invalid" (real projects are lost too).
//
// The customer's (inbound) messages are still read for the reason reported in the summary. A conversation counts as "qualified by
// its words" when ANY of these holds (since 12-28 this no longer decides whether the event is sent):
//   1. place + stage: the customer answered the construction-stage question (list/button option stage_* or the words
//      design / construction / renovation / moved in, English or Arabic) AND typed where the project is. A typed text is a
//      place only when it names a UAE emirate, city or community from src/lib/uae-places.mjs (any length: "JVC", "Mirdif",
//      "دبي"), or gives a numbered address (plot 55, street 12, phase 4, villa 44, شارع 12) or an Arabic address word with a name
//      (منطقة ..., حي ...). There is no "long enough unknown text" rule any more (12-22 second review: after the stage answer
//      "Very expensive", "Let me discuss with my wife", a person's name or "send me your company profile" were read as unknown
//      place names). A community missing from the list is therefore held until it is added there (or sales say the lead is valid).
//      The place must be said about the customer's project: a sentence that asks the price, asks about us ("are you based in
//      Dubai?", "do you have a showroom in Dubai"), asks for company information, or declines is skipped even when it carries a
//      place name. A place without a stage answer never qualifies by itself.
//   2. (removed) attachments: only the type of an attachment is stored (no file name, caption or link), so the program cannot tell
//      a floor plan from an unrelated photo or a CV. An image or a document never qualifies - alone, with a stage answer, or next
//      to project words. Such a conversation waits for words that satisfy rule 1 or 3, or for sales to say the lead is valid.
//   3. explicit project need, in the hand-typed text with the pre-filled ad sentence removed:
//      a property word (villa, house, apartment, building, office, فيلا ...) together with a system/scope word
//      (KNX, wired, whole, full home, automation, smart home, سمارت ...), or a request for a quotation or a site visit.
//      Sentences that decline ("I don't need a quotation", "not interested", "لا أريد") are left out before this is judged;
//      "price" / "how much" alone is not a request.
// A conversation in which the customer is looking for a job (CV, vacancy, وظيفة ...) never qualifies through its words.
// An event that may not be sent (clearly invalid) stays pending and is judged again on every run with the latest sales feedback and
// messages; once it is 7 days old (also the age limit Meta accepts for the click time) it is parked (see the sender).

import { namesUaePlace } from "./uae-places.mjs";

export const UNQUALIFIED_EXPIRY_SECONDS = 7 * 86_400;
export const GATED_EVENTS = Object.freeze(["LeadSubmitted"]);
// leads.quality values that only a person can have written (see the header). Everything else is "no feedback yet".
export const SALES_VALID_QUALITY = Object.freeze(["good", "normal", "valid"]);
export const SALES_INVALID_QUALITY = Object.freeze(["poor", "fake", "job_seeker", "duplicate"]);
// Stages only a person reaches (or the sheet sync, for a quotation with an amount typed by sales). 'new' is the default,
// 'contacted' / 'no_answered' only say that somebody tried to reach the customer, 'lost' is not a verdict on the lead.
export const SALES_VALID_STAGES = Object.freeze(["requirement_confirmed", "solution_submitted", "quotation_submitted", "negotiation", "pending_decision", "won"]);

// The ads' pre-filled sentence when the customer deleted the "(Ref XX)" tail but kept the wording (old and new ads).
const PREFILL_SENTENCES = [
  /(?:(?:hi|hello|hey)\b[\s,!.]*)?(?:newme\b[\s,!.]*)?i\s*(?:['’`]?d|\s+would)?\s+(?:like|want)\s+to\s+know\s+(?:more\s+)?about\s+(?:an?\s+|the\s+)?(?:knx\s+)?smart\s+homes?\s+for\s+my\s+(?:villa|home|house)[\s.!]*(?:\(\s*ref\s*[A-Za-z0-9]{1,8}\s*\)[.!]?)?/gi,
];

// Meta's own hand-off message after an instant form ("Hello! I filled out your form ... Full name: ... Phone number: ..."), in any
// language: it repeats the form answers, the customer typed none of it, and that lead is already reported through the form.
const FORM_HANDOFF = /\bfull\s+name\s*:/i;

const STAGE_ID = /\bstage_(design|construction|renovation|moved_in|other)\b/i;
// Titles of the list/button options and free-typed equivalents. "other" is only accepted through its option id/title.
const STAGE_WORDS = [
  // "design" / "construction" are everyday words too ("nice design!"): they count with stage / phase, after in / under / still / at,
  // as "designing", or as a short answer of at most three words (see isStageAnswer).
  /\bdesign(?:ing)?\s*(?:stage|phase)\b/i, /\b(?:in|at|under|still|the|early|planning|and)\s+(?:the\s+)?design\b/i, /\bdesigning\b/i,
  /\bunder\s*construction\b/i, /\bconstruction\s*(?:stage|phase|started|ongoing|in\s+progress|is|will)\b/i, /\b(?:in|at|still|the|during|started|start)\s+(?:the\s+)?construction\b/i, /\bcan\s*wire\b/i, /\brenovat\w*/i, /\brefurb\w*/i,
  /\bmoved\s*in\b/i, /\balready\s*(?:live|living)\b/i, /\badding\s*features\b/i, /\bfinishing(?:\s*stage)?\b/i, /\bfit[\s-]?out\b/i,
  // Arabic typed in Latin letters (Arabizi): under construction, design, finishing, renovation, "we are building"
  /\bta7t\s+(?:el|al|il)?\s*[ie]n(?:sh|ch)a(?:2|a|'|’)?\b/i, /\btaht\s+(?:el|al|il)?\s*[ie]nsha+\b/i, /\b(?:bl|bil|bel|fi|f)?\s*ta[sz]m[ie]+m\b/i, /\btash?t[ie]+b\b/i, /\bta[jg]d[ie]+d\b/i, /\btarm[ie]+m\b/i,
  /\b3am\s+n3am+[ae]r\b/i, /\bn3am+[ae]r\b/i, /\b(?:3am\s+)?nebni\b/i, /\bb[ie]na2\b/i,
  // the stage in the customer's own words: handover, planning to build, living there for years (12-22 ruling)
  /\bhand(?:ing|ed)?[\s-]*over\b/i, /\b(?:will|plan(?:ning)?\s+to|going\s+to|want\s+to|about\s+to|start(?:ing)?\s+to)\s+(?:start\s+)?build(?:ing)?\b/i,
  /\b(?:been\s+)?(?:living|lived)\s+(?:here|there|in\s+it|in\s+(?:the|this|our|my)\s+(?:villa|house|home))\b/i,
  /(?:استلام|استلمت|بستلم|نستلم|تسليم)\s*(?:ال)?(?:فيلا|بيت|منزل|شقة|مفتاح|مفاتيح|الشهر|شهر)/, /(?:ناوي|ناوين|بنبدأ|ببدأ|نخطط)\s+(?:ا|أ|ن|ال)?(?:بني|بناء|نبني)/,
  // "still a shell" (structure stage: عظم / 3adm) and "still on the plan" (not started: ع المخطط)
  /\b3a(?:dm|thm|6m|zm)\b/i, /(?<![\u0621-\u064A])عظم(?![\u0621-\u064A])/, /(?<![\u0621-\u064A])(?:ع|على|عل)\s*(?:ال)?مخطط(?![\u0621-\u064A])/,
  // Longest phrase first: the place text is what is left after these are removed, so a whole stage phrase must go in one piece.
  /(?:في\s*)?مرحلة\s*(?:ال)?(?:تصميم|إنشاء|انشاء|بناء|تجديد|ترميم|تشطيب|تشطيبات)/, /(?:قيد|تحت)\s*(?:الإنشاء|الانشاء|البناء|التجديد|الترميم|التشطيب)/,
  // "انشاء الله" is inshallah written as one word, not "construction"
  /مرحل(?:ة|ه)\s+(?:ال)?(?:design|construction|renovation|finishing)/i,
  /(?:ال)?تصميم/, /(?:ال)?(?:إنشاء|انشاء)(?!\s*الله)/, /(?:ال)?(?:تجديد|ترميم)/, /(?:ال)?تشطيب(?:ات)?/,
  /سكنت|أسكن|اسكن|ساكن|ساكنين|مقيم|انتقلت|تم\s*السكن/,
];

const SHORT_STAGE = /\b(?:design|construction)\b/i;

// ---- explicit project need (rule 3) ----
const AR = "\\u0621-\\u064A"; // Arabic letters; \b does not work on them
const ar = (words, { prefix = "(?:و|ف)?(?:ال|لل|بال|ل|ب)?", suffix = "(?:ي|تي|نا|ك|كم|ه|ها|هم)?" } = {}) =>
  new RegExp(`(?<![${AR}])${prefix}(?:${words})${suffix}(?![${AR}])`, "g");
// System / scope words. They are blanked before the property words are looked up, so "smart home" alone is not a property.
const SCOPE_WORDS = [
  /\bknx\b/gi, /\b(?:hard[\s-]?)?wired\b/gi, /\bwiring\b/gi,
  // "whole villa" / "entire house" / "whole-villa": the scope word alone ("the whole day") is not one
  /\b(?:whole|entire)(?=[\s-]+(?:\w+\s+)?(?:home|house|villa|building|apartment|flat|office|property|place|project)s?\b)/gi,
  // "full house KNX" / "full villa automation": only "full" is the scope word, the property word after it must survive for the property lookup.
  /\bfull(?=\s+(?:home|house|villa|building|apartment|flat|office)s?\b)/gi, /\bfull\s+(?:automation|system)\b/gi, /\bfully\s+automated\b/gi,
  /\b(?:home\s+)?automation\b/gi, /\bsmart\s*(?:home|house|villa|building|apartment|office|system|lighting)s?\b/gi, /\blighting\s+control\b/gi, /\bcurtains?\s+(?:motors?|control)\b/gi,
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
  // "proposal" only as something asked from us ("send me a proposal"), not "business proposal for collaboration"
  /\bquot(?:e|es|ation|ations)\b/i, /\b(?:an?|send|need|want|get|give|free|rough|cost)\s+(?:me\s+)?(?:an?\s+)?(?:rough\s+|cost\s+|free\s+)?estimate\b/i, /\bboq\b/i, /\b(?:send|share|need|want|prepare|give)\s+(?:me\s+|us\s+)?(?:an?\s+|the\s+|your\s+)?proposal\b/i,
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
  /(?:^|[^\u0621-\u064A])(?:مابي|مابغى|مابغي|ماابي|مانبي|مابا|ماريد|مااريد)(?:$|[^\u0621-\u064A])/, // Gulf "ما أبي" written as one word
  /\b(?:have|has|got|there\s+is)\s+no\s+(?:villa|house|home|project|property|plans?|apartment)\b/i, /\bno\s+project\b/i, /\bjust\s+curious\b/i, /\b(?:by\s+accident|accidentally|wrong\s+person)\b/i, /\b(?:do\s*not|don['’`]?t|dont)\s+have\s+(?:an?|any)\s+(?:project|villa|house|home|property)\b/i, /\bnot\s+(?:building|renovating|constructing|the\s+owner)\b/i,
  /\b(?:cancel|stop)\b[^.!?\n]*\b(?:request|order|enquiry|inquiry|messages?|appointment|visit)\b/i, /\bplease\s+(?:cancel|stop)\b/i, /\bno\s+(?:\w+\s+)?interest\b/i,
  /\b(?:la2?|mesh|mish|mush|mo|mu)\s+(?:3ayez|3awez|3ayz|ayez|abi|aby|abgha|bade|baddi|me7tag|mehtag|mohtam)\b/i, /\bjust\s+(?:looking|browsing|checking)\b/i,
];
// Looking for work: the whole conversation is not a customer.
const JOB_SEEKER = [
  // "resume" alone is also a verb ("we will resume construction"): it counts only next to my / attached / sending.
  /\b(?:my|attached|attaching|sending)\s+(?:(?:you|my|the|an?|updated|latest|new|current|detailed)\s+){0,3}resume\b|\bresume\s+(?:attached|is\s+attached|for\s+your)\b/i,
  /\b(?:cv|c\.v\.?|résumé|curriculum\s+vitae|vacanc(?:y|ies)|(?:are|r)\s+(?:you|u)\s+hiring|(?:you|u)\s+(?:guys\s+)?hiring|hiring\s*\?|recruit\w*|any\s+openings?|looking\s+for\s+(?:an?\s+|any\s+|new\s+|better\s+)?opportunit\w+|(?:i|i['’`]?ve|i['’`]?m|im|my|myself)\b[^.?!\n]{0,80}\bexperience\s+in|openings?\s+(?:with|at|in)\s+(?:you|your|newme)|(?:i|i['’`]?ve|i['’`]?m|im|my|myself)\b[^.?!\n]{0,80}\byears?(?:\s+of)?\s+experience|\b\d+\+?\s+years?(?:\s+of)?\s+experience\s+(?:as|in)|3ayez\s+sho(?:8|gh)l|adawer\s+(?:3ala\s+)?sho(?:8|gh)l|internship|job\s+(?:opening|opportunit\w+|application)|apply(?:ing)?\s+for|looking\s+for\s+(?:a\s+|any\s+)?(?:job|work|position)|job\s+seeker|any\s+jobs?)\b/i,
  /وظيف(?:ة|ه)|وظائف|سيرت?ي?\s*(?:ال)?ذاتي(?:ة|ه)|(?:ال)?سيرة\s*(?:ال)?ذاتية|توظيف|شاغر|ابحث\s+عن\s+(?:عمل|شغل)|أبحث\s+عن\s+(?:عمل|شغل)|فرص(?:ة|ه)?\s+عمل|(?:ابحث|أبحث)\s+عن\s+فرص|(?<!(?:عندكم|لديكم|عندك|لديك)\s)خبر(?:ة|ه)\s+(?:\d+|[٠-٩]+)|خبرتي\s+(?:في|ب)|(?<!(?:عندكم|لديكم|عندك|لديك)\s)خبر(?:ة|ه)\s+في\s+(?:ال)?(?:مجال|أنظمة|انظمة|تركيب|برمجة)/,
];
// Selling to us or checking the market, in their own words: the whole conversation is not a customer (like a job seeker).
const NOT_A_CUSTOMER = [
  /\bwe\s+(?:are|r)\s+(?:an?\s+|the\s+)?(?:[\w-]+\s+){0,4}(?:manufacturer|supplier|factory|distributor|wholesaler|exporter|agency)\b/i, /\bfactory\s+price\b/i, /\bwe\s+(?:supply|manufacture|export|offer\s+our)\b/i,
  /\b(?:send|share)\s+you\s+our\s+(?:catalog(?:ue)?|quotation|price\s*list|offer|company\s+profile)\b/i, /\bour\s+(?:catalog(?:ue)?|price\s*list)\s+and\s+quotation\b|\bour\s+catalog(?:ue)?\s+and\b/i,
  /\bnot\s+for\s+(?:any|a)\s+project\b/i, /\b(?:checking|check)\s+(?:the\s+)?market\s+(?:rates?|prices?)\b/i, /\b(?:also|too)\s+in\s+(?:the\s+)?(?:home\s+automation|smart\s+home|same)\s+(?:field|business|industry|line)\b/i,
  /\bcompare\s+with\s+ours\b/i, /\bsample\s+quotation\b/i,
  // an Arabic supplier's pitch ("we are a factory ...", "we supply to ...", "may we send you a quotation and our catalogue")
  /نحن\s+(?:مصنع|مصانع|مورد|موردين|موردون|شركة\s+توريد)|نور\u0651?د\s+ل|نرسل\s+لكم\s+(?:عرض|كتالوج)|(?:نقدم|نعرض|ارسل|أرسل)\s+لكم\s+(?:\S+\s+)?كتالوج/,
  // says there is no project at all
  /\bno\s+(?:project|villa)\b/i, /\b(?:do\s*not|don['’`]?t|dont)\s+have\s+(?:an?|any)\s+(?:project|villa)\b/i,
  // contacted us without meaning to
  /\b(?:clicked|pressed|tapped|sent|messaged|texted)\s+(?:\w+\s+){0,2}by\s+(?:accident|mistake)\b|\baccidentally\b/i,
];
// Only asks the price / asks something: an answer to "which community?" is not a question.
const PRICE_QUESTION = [/\bhow\s+much\b/i, /\b(?:price|prices|pricing|cost|costs|rate|rates|budget)\b/i, /كم\s*(?:ال)?سعر|بكم|(?:ال)?(?:سعر|اسعار|أسعار|تكلفة|تكلفه)/];
const QUESTION_MARK = /[?؟]/;
const QUESTION_START = [/^\s*(?:where|what|when|how|why|who|which|can|could|do|does|is|are|will|would)\b/i, /(?:^|\s)(?:اين|أين|وين|متى|كيف|هل|شو|ايش|إيش|ليش|لماذا|ماذا)(?:\s|$)/];
// A sentence about us, not about the customer's project (12-22 second review): company information, where we are, what we have.
// Such a sentence is never the place of the project, even when it carries a place name ("Company profile Dubai").
const ABOUT_US = [
  /\b(?:company|firm|profile|introduction|intro|portfolio|catalog(?:ue)?s?|brochures?|website|web\s*site|instagram|facebook|tiktok|youtube|linkedin|e-?mail|presentation|references?|reviews?|experience|services?|products?|brands?|warranty|showrooms?|branch(?:es)?|head\s*office|your\s+(?:office|location|address|shop|store)|yourselves|advertisement|about\s+(?:you|your|u|newme))\b/i,
  /(?:^|[^\u0621-\u064A])(?:و|ف)?(?:ال|لل|بال|ل|ب)?(?:شرك(?:ة|ه|ت)|مؤسس(?:ة|ه|ت)|بروفايل|ملف|تعريف|نبذ(?:ة|ه)|كتالوج|كتالوغ|بروشور|موقعكم|مكتبكم|مقركم|عنوانكم|فرعكم|فروعكم|عندكم|لديكم|معرض|معرضكم|انستقرام|انستغرام|انستا|فيسبوك|خدمات|منتجات|اعمال|أعمال|ضمان|اعلان|إعلان)(?:كم|ك|نا|كن)?(?:$|[^\u0621-\u064A])/,
];
// Where the customer is right now, or an acknowledgement of our address, is not where the project is
// ("I'm in Abu Dhabi now for work", "Ok Al Quoz noted", "will pass by Al Quoz on Saturday").
const NOT_PROJECT_PLACE = [
  /\b(?:i\s*am|i['’`]?m|im|we\s*are|we['’`]?re)\s+(?:currently\s+|now\s+)?(?:in|at)\b.*\b(?:now|currently|for\s+work|travell?ing|on\s+vacation|until|till|this\s+week|these\s+days)\b/i,
  /\b(?:outside|out\s+of|abroad|overseas)\b/i, /\bnot\s+(?:in\s+|from\s+)?(?:the\s+)?(?:uae|dubai|abu\s*dhabi|sharjah|ajman|emirates|al\s+ain)\b/i, /\b(?:hello|hi|greetings|regards)\s+from\b/i,
  /\bnoted\b/i, /\b(?:pass\s+by|come\s+by|drop\s+by|visit\s+you|see\s+you|come\s+to\s+(?:you|your))\b/i,
  /على\s+العين\s+و\s*(?:ال)?ر[أا]س/,
];
// "are you ...?", "do you ...?", "can you ...?": a question put to us.
const ASKS_US = /\b(?:you|your|yours|u|ur)\b|(?:^|[^\u0621-\u064A])(?:انتم|أنتم|انتو|انت|أنت)(?:$|[^\u0621-\u064A])/i;
// Address words: a text carrying one is a place even when the community is not in the list.
const PLACE_CUES = [
  // a number of at most 4 digits that is not a size or a count ("villa 5000 sqft", "building 3 floors")
  /\b(?:plot|street|st\.?|road|rd\.?|phase|block|tower|cluster|sector|district|zone|villa|building|bldg|unit)\s*(?:no\.?|number|#)?\s*[a-z]?\d{1,4}(?!\d)(?!\s*(?:sq|m2|sqm|sqft|meters?|bed|br\b|rooms?|floors?|k\b|aed|dhs?))/i,
  /\b\d+(?:st|nd|rd|th)?\s+(?:street|st\.?|road|rd\.?)\b/i,
  // the customer labels it: "Location Nad Al Shiba", "area: Al Yalayis 2", "located in Sobha Hartland 2" (not "location please", "location?")
  /\b(?:location|located|area|community)\s*(?:is\b|[:=-])?\s*(?:in\s+|at\s+)?(?!(?:please|pls|plz|send|share|map|pin|link|details?|of|for|and|or|is|are|not|yet|later|soon|tomorrow|today|now|will|i|we|you|your|the\s+same|same|same|unknown|tbd|na)\b)[A-Za-z]{3,}/i,
  /(?:^|[^\u0621-\u064A])(?:منطق(?:ة|ه)|شارع|حي|قطع(?:ة|ه)|مجمع|برج|مخطط\s*رقم|بلوك)\s+[\u0621-\u064A0-9\u0660-\u0669]{2,}/,
];
// Sentence ends, commas, line breaks and a contrast word ("... but please send a quotation") start a new part.
const PART_BREAK = /([.!?؟\n,;،؛]+|\s+(?:but|however|though|instead|لكن|ولكن|بس)\s+)/i;
const declines = (part) => REFUSAL.some((re) => re.test(part));
// A refusal with no object of its own ("no longer need it", "not now", "not needed anymore") refers to what was said just before.
const RETRACTS = /\b(?:it|that|this|them|one|anymore|any\s+more|any\s+longer|no\s+longer|not\s+now|not\s+(?:needed|required|necessary))\b|(?:^|[^\u0621-\u064A])(?:الآن|الان|حاليا|حالياً)(?:$|[^\u0621-\u064A])/i;
const AFFIRMS = /\b(?:i|we)\s+(?:want|need|would\s+like|prefer)\b|\bplease\s+(?:send|share|quote)\b|(?<![\u0621-\u064A])(?:ابي|أبي|ابغى|أبغى|ابغي|اريد|أريد|نريد|بدي|عايز|عاوز|محتاج)(?![\u0621-\u064A])/gi;
const AFFIRMS_ONCE = new RegExp(AFFIRMS.source, "i");
/** The typed text without the parts that decline. Text without any refusal comes back unchanged (spacing between messages matters to the need rule). */
export function withoutRefusals(typed) {
  if (typeof typed !== "string") return "";
  if (!declines(typed)) return typed;
  const pieces = typed.split(PART_BREAK); // text, separator, text, separator ...
  const drop = new Set();
  for (let i = 0; i < pieces.length; i += 2) {
    if (!declines(pieces[i])) continue;
    // "I do not want wireless I want wired KNX for my villa", "ما ابي لاسلكي ابي سلكي": what follows the last "I want / I need /
    // please send / ابي / أريد" is kept when that tail does not decline by itself.
    // The tail must start after the refusal itself has ended: in "I don't think I need a quotation" the "I need" is still governed by it.
    const refusalEnd = Math.min(...REFUSAL.map((re) => { const m = re.exec(pieces[i]); return m ? m.index + m[0].length : Infinity; }));
    const tailAt = [...pieces[i].matchAll(AFFIRMS)].map((m) => m.index).filter((at) => at > 0 && at >= refusalEnd).pop();
    if (tailAt !== undefined && !declines(pieces[i].slice(tailAt)) && !/^\s*(?:لا|ما|مو|مش)\s*$/.test(pieces[i].slice(Math.max(0, tailAt - 4), tailAt))) { pieces[i] = pieces[i].slice(tailAt); continue; }
    drop.add(i);
    // "... a quote but no longer need it" / "... a site visit but not now": a refusal that points back takes the part before it along
    // (same message only: a line break is a new message).
    if (i >= 2 && RETRACTS.test(pieces[i]) && !/\n/.test(pieces[i - 1])) drop.add(i - 2);
    // "Quotation? No thanks": the refusal answers the question right before it (a short echo of our offer, same message)
    if (i >= 2 && /[?؟]/.test(pieces[i - 1]) && !/\n/.test(pieces[i - 1]) && pieces[i - 2].trim().split(/\s+/).length <= 3) drop.add(i - 2);
  }
  let out = "";
  for (let i = 0; i < pieces.length; i += 2) {
    if (pieces[i].trim() && !drop.has(i)) out += pieces[i];
    out += /\n/.test(pieces[i + 1] ?? "") ? " \n " : " ";
  }
  return out.replace(/[ \t]+/g, " ").trim();
}
// The customer takes the enquiry back in a later message (12-22 ruling: withdrawn before sending -> not sent). Only a withdrawal of the
// enquiry itself: "do not call me" or "I don't want wireless" are not one.
const WITHDRAWS = [
  /\bno\s+(?:more\s+)?need\b(?=\s*(?:anymore|any\s*more|now|thanks|thank\s+you|sorry|already)?\s*(?:$|[.!?,\n]))/i, /\bnot\s+interested\b(?!\s+in\b)/i, /\bno\s+longer\s+(?:need|want|interested|looking|require)\w*/i,
  /\b(?:do\s*not|don['’`]?t|dont)\s+(?:need|want)\s+(?:(?:it|this|that)(?=\s*(?:anymore|any\s*more|now|thanks|thank\s+you|sorry|already)?\s*(?:$|[.!?,\n]))|anything\b|(?:an?\s+|the\s+|any\s+|your\s+)?(?:quot\w*|proposal|service)\b)/i, /\b(?:do\s*not|don['’`]?t|dont)\s+(?:need|want)\s+(?:any\s*more|anymore)\b/i,
  /\b(?:already\s+)?(?:signed|went|gone|going|contracted|finali[sz]ed|agreed)\s+with\s+(?:an)?other\s+(?:company|supplier|contractor|vendor|one)\b/i, /\bfound\s+(?:an)?other\s+(?:company|supplier|contractor|vendor)\b/i,
  /\bno\s+(?:more\s+)?(?:quot\w*|proposal|offer)\s+(?:is\s+)?(?:needed|required|necessary)\b/i, /\bplease\s+(?:ignore|disregard|forget)\b(?=\s*(?:$|[.!?,\n]))/i,
  /\bcancel(?:l?ed)\s+(?:the|this|our|my|his|her)\s+(?:\w+\s+)?(?:plan|project|villa|work|idea)\b/i, /\b(?:plan|project)\s+(?:is|was|has\s+been|got)\s+cancel(?:l?ed)\b/i,
  /\b(?:cancel|forget|ignore)\s+(?:it|this|that|my\s+(?:request|enquiry|inquiry|quot\w*))\b/i,
  /غير\s*مهتم(?!\s*(?:ب|في))|(?:ما|مو|مش|لا)\s*(?:عاد|عدت)\s*(?:أحتاج|احتاج|أريد|اريد|ابي|أبي)|(?:ما|لا)\s*(?:أحتاج|احتاج|نحتاج|أريد|اريد|نريد|ابي|أبي)\s*(?:(?:شي|شيء)(?!\s*(?:ثاني|آخر|اخر|غير|زيادة))|عرض|خلاص|الحين|الآن)|خلاص\s*(?:ما|لا)\s*(?:ابي|أبي|أريد|اريد|احتاج|أحتاج)|(?:تعاقد|اتفق)(?:ت|نا)\s*مع\s*شرك(?:ة|ه)\s*(?:ثانية|ثانيه|اخرى|أخرى)/,
];
// Buys a single device and says that is all (12-22 ruling: not a target project unless sales say the lead is valid).
const DEVICE = "(?:door\\s*bells?|doorbells?|(?:door\\s+|smart\\s+)?locks?|cameras?|smart\\s+plugs?|plugs?|sockets?|bulbs?|thermostats?)";
const DEVICE_ONLY = [
  new RegExp(`\\b(?:only|just)\\b(?!\\s+(?:question|asking|wondering|checking))[^.!?\\n]{0,45}\\b${DEVICE}\\b`, "i"), new RegExp(`\\b(?:one|1|a\\s+single)\\s+(?:\\w+\\s+){0,3}${DEVICE}\\s+only\\b`, "i"),
  /(?:بس|فقط)\s+(?:\S+\s+){0,3}(?:قفل|جرس|كاميرا|كاميرات|فيش|لمبة|لمبات)|(?:قفل|جرس|كاميرا|لمبة)\s+(?:\S+\s+){0,2}(?:بس|فقط)(?![\u0621-\u064A])/,
];
const ONE_DEVICE = new RegExp(`\\b(?:only|just)\\s+(?:need|want|looking\\s+for|require)?\\s*(?:one|1|a\\s+single)\\s+(?:\\w+\\s+){0,2}${DEVICE}(?=\\s*(?:for\\b|please|quot|$|[.!?\\n]))`, "i");
const WHOLE_JOB = /\b(?:knx|wired|wiring|whole|entire|full|automation|smart\s*(?:home|house|villa)s?|lights?|lighting|curtains?|blinds?|switch(?:es)?|audio)\b|سلكي|كامل|سمارت\s*هوم|[اإ]ضاء[ةه]|ستائر/i;
// The customer's own property: a price question about it is a real enquiry, "price of smart home for villa" is not (12-22 ruling).
const OWN_PROPERTY = /\b(?:my|our)\s+(?:\w+\s+){0,2}(?:villa|house|home|apartment|flat|penthouse|townhouse|building|office|property|project|place)\b|\b(?:i|we)(?:\s*['’`]?(?:m|re|ve)|\s+am|\s+are|\s+have)?\s+(?:just\s+|recently\s+|already\s+)?(?:have|own|bought|got|building|constructing|renovating)\b|(?:عندي|عندنا|فيلتي|فيلتنا|بيتي|بيتنا|منزلي|مشروعي|شقتي)/i;

const STATES_NEED = /\b(?:need|want|would\s+like|looking\s+for|require)\b(?!\s+to\s+know)|(?<![\u0621-\u064A])(?:ابي|أبي|ابغى|أبغى|ابغي|اريد|أريد|نريد|بدي|عايز|عاوز|محتاج)(?![\u0621-\u064A])(?!\s*(?:[اأ]عرف))/i;
/** The typed messages after the customer's last withdrawal (all of them when nothing was withdrawn). typed: strings in time order. */
export function afterWithdrawal(typed) {
  let from = 0;
  typed.forEach((text, i) => {
    if (!WITHDRAWS.some((re) => re.test(text))) return;
    // the same message still asks for something ("I don't need it for the office, please quote the villa"): not a withdrawal
    const rest = text.split(PART_BREAK).filter((part) => part && !WITHDRAWS.some((re) => re.test(part)) && !declines(part)).join(" ");
    if (REQUEST_WORDS.some((re) => re.test(rest)) || AFFIRMS_ONCE.test(rest)) return;
    from = i + 1;
  });
  return typed.slice(from);
}
/** True when the customer says a single device is all they want and nothing they ask for is a whole-property job. */
export function wantsOnlyADevice(typed) {
  if (typeof typed !== "string" || !DEVICE_ONLY.some((re) => re.test(typed))) return false;
  // one named device stays one device whatever its technology ("only one KNX thermostat")
  const one = ONE_DEVICE.exec(typed);
  if (one && !WHOLE_JOB.test(typed.replace(one[0], " ").split(/[.!?؟\n,;،؛]+/).filter((part) => !declines(part) && !/\b(?:no|not|without)\b/i.test(part)).join(" "))) return true;
  const wanted = typed.split(/[.!?؟\n,;،؛]+/).filter((part) => !declines(part) && !/\b(?:no|not|without)\b/i.test(part));
  return !wanted.some((part) => WHOLE_JOB.test(part));
}

/** True when the customer is looking for a job, not for a project. */
export function isJobSeekerText(typed) {
  return typeof typed === "string" && (JOB_SEEKER.some((re) => re.test(typed)) || NOT_A_CUSTOMER.some((re) => re.test(typed)));
}

/**
 * True when a typed text (pre-filled sentence and stage words already removed) says where the project is: one of its sentences
 * names a UAE place or gives a numbered address, and that sentence is not a refusal, a price question, about us, or a question to us.
 */
export function isPlaceText(typed) {
  if (typeof typed !== "string" || !typed.trim() || isJobSeekerText(typed)) return false;
  const kept = withoutRefusals(typed);
  if (!kept.trim()) return false;
  const pieces = kept.split(/([.!?؟\n;؛]+)/); // sentence, its end mark, sentence, ...
  for (let i = 0; i < pieces.length; i += 2) {
    const asked = QUESTION_MARK.test(pieces[i + 1] ?? "");
    // Clauses of one sentence are judged one by one ("My villa is in JVC, can you call me?": the first clause is the place, the second
    // is the question), but an address is often written with commas ("villa 12, street 4, Al Barsha"), so any clause may carry it.
    const clauses = pieces[i].split(/[,،]+/).filter((c) => c.trim());
    for (const [n, clause] of clauses.entries()) {
      // "i need your services for my villa in Mirdif": a clause about the customer's own property is not "about us"
      const own = /\bmy\s+(?:new\s+)?(?:villa|house|home|project|apartment|building|property|plot|site|land|townhouse)\b|(?:فيلتي|بيتي|منزلي|مشروعي|ارضي|أرضي|شقتي)/i.test(clause);
      if (PRICE_QUESTION.some((re) => re.test(clause)) || (!own && ABOUT_US.some((re) => re.test(clause)))) continue;
      const question = QUESTION_START.some((re) => re.test(clause)) || (asked && n === clauses.length - 1);
      if (question && ASKS_US.test(clause)) continue;
      // A question in a message that is about us ("Where is your showroom? Al Quoz or Sheikh Zayed Road?") names our place, not the project's.
      if (asked && n === clauses.length - 1 && ABOUT_US.some((re) => re.test(kept))) continue;
      if (NOT_PROJECT_PLACE.some((re) => re.test(clause))) continue;
      if (namesUaePlace(clause) || PLACE_CUES.some((re) => re.test(clause))) return true;
    }
  }
  return false;
}

/** Strip what the customer did not type: the ad's pre-filled sentence (with or without its "(Ref XX)" code), Meta's form hand-off message, and known templates. */
export function stripPrefill(text, templates = []) {
  if (typeof text !== "string" || FORM_HANDOFF.test(text)) return "";
  const normalize = (v) => v.toLowerCase().replace(/\s+/g, " ").trim();
  const known = new Set(templates.filter((t) => typeof t === "string" && t.trim()).map(normalize));
  // The pre-filled message is one sentence ending in "(Ref XX)": drop everything up to and including that code, keep what follows.
  // The known sentence goes first, with its own code, so words the customer typed in front of it on the same line are kept.
  let rest = text;
  for (const re of PREFILL_SENTENCES) rest = rest.replace(re, " ");
  rest = rest.replace(/^[^\n]*?\(\s*ref\s*[A-Za-z0-9]{1,8}\s*\)[.!]?/gim, " ");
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
    // The stage list is the only interactive message the auto-reply sends today. A stored answer must still read like a stage (its
    // [stage_...] id, a stage word, or "Other"), so a button of some later template ("Stop promotions") is not taken for one.
    // An answer stored without a body (older rows) keeps counting.
    const answer = typeof message.body === "string" ? message.body.replace(/[\u064B-\u0652\u0640]/g, "").trim() : "";
    if (!answer) return true;
    return STAGE_ID.test(answer) || STAGE_WORDS.some((re) => re.test(answer)) || SHORT_STAGE.test(answer) || /\bother\b|أخرى|اخرى|غير\s*ذلك/i.test(answer);
  }
  const body = typeof message.body === "string" ? message.body : "";
  if (message.message_type !== "text" || !body) return false;
  // The pre-filled ad sentence and the form hand-off are never an answer; what the customer typed after the pre-filled sentence in the same message can be.
  const typed = stripPrefill(body);
  if (!typed) return false;
  if (STAGE_ID.test(typed)) return true;
  const plain = typed.replace(/[\u064B-\u0652\u0640]/g, ""); // "الإنشــاء", "الشّامخة": no stretching sign, no vowel marks
  if (STAGE_WORDS.some((re) => re.test(plain))) return true;
  return SHORT_STAGE.test(plain) && plain.trim().split(/[\s,.;:!\-–—]+/).filter(Boolean).length <= 3;
}

/** Typed text of a customer's message after removing the pre-filled sentence (empty for non-text messages). */
export function handwrittenText(message, templates = []) {
  if (!isInbound(message) || message.message_type !== "text" || typeof message.body !== "string") return "";
  return stripPrefill(message.body, templates);
}

const NOT_A_REQUEST = /\b(?:got|received|have|had)\s+(?:an?\s+|the\s+|your\s+|my\s+|some\s+)?(?:\w+\s+)?quot\w*|\bquot\w*\s+from\s+(?:an)?other\b|\b(?:your|their|his|her|the)\s+quot\w*\s+(?:was|is|were)\b|\bquot\w*\s+(?:was|is|were)\s+too\b/i;
/** True when hand-typed text (pre-filled sentence already removed) states a concrete project need. */
export function hasExplicitProjectNeed(text) {
  if (typeof text !== "string" || !text.trim() || isJobSeekerText(text)) return false;
  const typed = withoutRefusals(text); // "I don't need a quotation" is not a request for one
  if (!typed.trim()) return false;
  // A request is judged sentence by sentence: "Already got a quotation from another company", "Your quotation was too expensive" are
  // about a quotation that exists, not a request for one.
  if (typed.split(/[.!?؟;؛]+/).some((part) => REQUEST_WORDS.some((re) => re.test(part)) && !NOT_A_REQUEST.test(part))) return true;
  // "What is the price of smart home for villa": a general price question is not a need; about their own property or a named place it is.
  const general = !OWN_PROPERTY.test(typed) && !namesUaePlace(typed);
  const asked = general ? typed.split(/([.!?؟\n;؛]+)/).filter((part) => !PRICE_QUESTION.some((re) => re.test(part)) || STATES_NEED.test(part)).join(" ") : typed;
  // "your office", "your showroom building": our property, not the customer's
  let rest = asked.replace(/\b(?:your|ur)\s+(?:\w+\s+)?(?:office|building|villa|house|home|apartment)s?\b/gi, " "); let scope = false;
  for (const re of SCOPE_WORDS) rest = rest.replace(re, () => { scope = true; return " "; });
  return scope && PROPERTY_WORDS.some((re) => { re.lastIndex = 0; return re.test(rest); });
}

/**
 * What sales have said about a lead: { verdict: "valid" | "invalid" | "none", reason }.
 * lead: the OS row { quality, stage, final_status, quotation_value }; hasQualifiedEvent: a QualifiedLead event exists for the lead.
 * An explicit rating decides alone; without one the softer signs can only make the lead valid. Defaults, empty and unknown values are "none".
 */
export function salesFeedbackVerdict({ lead = null, hasQualifiedEvent = false } = {}) {
  const word = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const quality = word(lead?.quality);
  if (SALES_INVALID_QUALITY.includes(quality)) return { verdict: "invalid", reason: `quality_${quality}` };
  if (SALES_VALID_QUALITY.includes(quality)) return { verdict: "valid", reason: `quality_${quality}` };
  if (word(lead?.stage) === "fake") return { verdict: "invalid", reason: "stage_fake" };
  // numeric(12,2) comes back as a number or a string; only a plain positive amount counts
  const raw = lead?.quotation_value;
  const amount = typeof raw === "number" ? raw : (typeof raw === "string" && /^\s*\d+(\.\d+)?\s*$/.test(raw) ? Number(raw) : NaN);
  if (Number.isFinite(amount) && amount > 0) return { verdict: "valid", reason: "quotation" };
  if (SALES_VALID_STAGES.includes(word(lead?.stage)) || word(lead?.final_status) === "won") return { verdict: "valid", reason: "stage" };
  if (hasQualifiedEvent === true) return { verdict: "valid", reason: "qualified_event" };
  return { verdict: "none", reason: "none" };
}

/**
 * Judge the customer's own words (used only while sales have not said anything).
 * messages: [{direction, message_type, body}] for the lead's conversation(s), oldest first; templates: extra pre-filled sentences.
 * Returns { qualified, reason } where reason is stage_and_text | project_need | none. Attachments are ignored.
 * notCustomer: true is added when the words say the person is not a customer (job seeker, supplier, no project, by accident).
 */
export function evaluateLeadQualification({ messages = [], templates = [] } = {}) {
  const inbound = (messages || []).filter(isInbound);
  const typedOf = new Map();
  for (const m of inbound) { const typed = handwrittenText(m, templates); if (typed) typedOf.set(m, typed); }
  const everything = [...typedOf.values()];
  if (isJobSeekerText(everything.join(" \n "))) return { qualified: false, reason: "none", notCustomer: true };
  // A later "no need, signed with another company" takes back what was asked before it; what comes after it counts again.
  const kept = afterWithdrawal(everything);
  let withdrawnAt = -1;
  for (const m of [...typedOf.keys()].slice(0, everything.length - kept.length)) { withdrawnAt = inbound.indexOf(m); typedOf.delete(m); }
  const allTyped = kept.join(" \n ");
  if (wantsOnlyADevice(allTyped)) return { qualified: false, reason: "none" };
  // the withdrawal takes the stage answer before it along: a place alone after "cancel" is not a new enquiry
  const lastWithdrawn = kept.length < everything.length ? withdrawnAt : -1;
  const stageMessages = inbound.filter((m, i) => i > lastWithdrawn && isStageAnswer(m));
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
 * { send, reason } for a LeadSubmitted event (an ad conversation with a click id): sent unless clearly invalid.
 * reason: sales_valid | sales_invalid | not_a_customer | stage_and_text | project_need | ad_conversation.
 * qualification may be null (messages not read because sales already decided).
 * qualifiedOnly: the rule of 12-22 - without sales feedback only a conversation whose words qualify is sent (reason "none" otherwise).
 */
export function decideLeadSubmitted({ sales = null, qualification = null, qualifiedOnly = false } = {}) {
  if (sales?.verdict === "valid") return { send: true, reason: "sales_valid" };
  if (sales?.verdict === "invalid") return { send: false, reason: "sales_invalid" };
  if (qualifiedOnly === true) return qualification?.qualified === true ? { send: true, reason: qualification.reason } : { send: false, reason: "none" };
  if (qualification?.notCustomer === true) return { send: false, reason: "not_a_customer" };
  return { send: true, reason: qualification?.qualified === true ? qualification.reason : "ad_conversation" };
}

/**
 * Action for one queued event: "send" (not gated, or allowed), "hold" (not allowed, younger than 7 days), "skip" (not allowed, 7 days old).
 * createdAtMs: when the event was queued; eventTimeSec: the click time Meta will be told (Meta accepts 7 days); nowMs: current time.
 * qualification: anything with a truthy .qualified or .send (evaluateLeadQualification or decideLeadSubmitted).
 */
export function planQualifiedSend({ eventName, createdAtMs, eventTimeSec, nowMs, qualification }) {
  if (!GATED_EVENTS.includes(eventName)) return "send";
  // Meta takes a click time of at most 7 days: past that even an allowed event cannot be sent, so it is parked instead of failing forever.
  if (Number.isFinite(eventTimeSec) && nowMs / 1000 - eventTimeSec >= UNQUALIFIED_EXPIRY_SECONDS) return "skip";
  if (qualification?.qualified === true || qualification?.send === true) return "send";
  if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= UNQUALIFIED_EXPIRY_SECONDS * 1000) return "skip";
  if (Number.isFinite(eventTimeSec) && nowMs / 1000 - eventTimeSec >= UNQUALIFIED_EXPIRY_SECONDS) return "skip";
  return "hold";
}
