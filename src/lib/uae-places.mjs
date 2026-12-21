// UAE place names (emirates, cities, communities) in English and Arabic, used by the WhatsApp CAPI LeadSubmitted gate to
// recognise a short answer to "Which community or area is the project in?" ("JVC", "Mirdif", "دبي").
// Sources: the distinct values of leads.location and of the lead register's location column up to 2026-12-22 (spellings as
// customers typed them, e.g. "abudhabi", "sharja", "fujirah"), plus the well-known communities of each emirate.
// A name is matched as whole words only, case-insensitive. Add names here; nothing else needs to change.

const ENGLISH = `
uae|u a e|emirates|united arab emirates
dubai|dxb|abu dhabi|abudhabi|abudabi|abu dabi|sharjah|sharja|shj|ajman|ras al khaimah|ras al khaima|rak|fujairah|fujirah|fujeirah
umm al quwain|umm al quwein|uaq|al ain|alain|khorfakkan|kalba|dibba|al dhaid|hatta|liwa|ruwais|ghantoot
jvc|jumeirah village circle|jvt|jumeirah village triangle|jlt|jumeirah lake towers|jbr|jumeirah beach residence|jge|jumeirah golf estates
jumeirah|jumeira|jumairah|jumeirah park|jumeirah islands|jumeirah bay|pearl jumeirah|la mer|umm suqeim|al safa|al wasl|al manara|umm al sheif|al sufouh
mirdif|mirdiff|al khawaneej|khawaneej|al warqa|warqa|al mizhar|mizhar|al twar|twar|al rashidiya|rashidiya|nad al sheba|nad al hammar|oud al muteena
al barsha|barsha|al barsha south|tecom|barsha heights|al quoz|arjan|majan|dubai science park|motor city|sports city|studio city|production city|impz
dubai hills|dubai hills estate|emirates hills|arabian ranches|damac hills|damac lagoons|tilal al ghaf|al barari|mudon|villanova|serena|the valley
town square|remraam|layan|falcon city|living legends|the sustainable city|sustainable city|liwan|wadi al safa|dubailand|dubai land|al waha
meydan|mbr city|mohammed bin rashid city|district one|sobha hartland|zabeel|al jaddaf|ras al khor|dubai creek harbour|creek harbour|al khail gate
downtown|downtown dubai|business bay|difc|city walk|bluewaters|dubai marina|marina|palm|palm jumeirah|the palm|palm jebel ali|jebel ali
dubai south|emaar south|expo city|dip|dubai investment park|green community|al furjan|furjan|discovery gardens|the gardens|springs|the springs
meadows|the meadows|the lakes|the greens|the views|silicon oasis|dso|academic city|international city|al aweer|dubai islands
deira|bur dubai|karama|al karama|satwa|al satwa|garhoud|al garhoud|al mamzar|mamzar|al nahda|al qusais|qusais|muhaisnah|oud metha|al rigga
yas island|yas|saadiyat|saadiyat island|al reem island|reem island|al raha|al raha beach|al raha gardens|khalifa city|mbz|mbz city
mohammed bin zayed city|al shamkha|shamkha|shakhbout city|al falah|al rahba|al shahama|shahama|baniyas|mussafah|al mushrif|al bateen
al khalidiyah|khalidiya|corniche|al reef|al ghadeer|hydra village|masdar city|al maryah island|zayed city|madinat zayed|al samha
madinat al riyadh|riyadh city|al wathba|jubail island|al jurf|al dhafra|al jimi|al hili|zakher|al maqam
aljada|tilal city|al zahia|muwaileh|al khan|al majaz|al rahmaniya|al suyoh|hoshi|al tay|masaar|nasma|maryam island|al qasimia|al taawun|university city
al zorah|al rawda|al mowaihat|al helio|al yasmeen|al hamidiya|emirates city|masfout
al hamra|mina al arab|al marjan island|marjan island|al dhait|khuzam|al rams
nadd al hamar|nadd al shiba|nad al shiba|nad al sheba 1|nadd al sheba|nad alsheba|nad al shibba|grand polo|palmiera|sobha reserve|sobha elwood|sobha sanctuary|al yelayiss|yalayis|al khail heights|shakhbout|global village|saih shuaib|
akoya|akoya oxygen|the oasis|athlon|haven|mira|mira oasis|reem|elan|nshama|the villa|al tai|al marmoom|marmoom|al lisaili|lisaili|al ruwayyah|ruwayyah
`;

// Names that are also everyday English words ("the views are nice", "I fly Emirates"). Alone they count as a place only as a
// short answer (at most one other word, "Springs 4") or after in / at / near / from ("villa in Marina") - see isAmbiguousPlaceUse.
const AMBIGUOUS = new Set(`emirates|palm|the palm|marina|springs|the springs|meadows|the meadows|the lakes|the greens|the views|the gardens
downtown|serena|the valley|mira|haven|reem|elan|the oasis|the villa|layan|corniche|town square|green community|city walk|dip|majan|la mer|uae|u a e`
  .split(/[|\n]/).map((n) => n.trim()).filter(Boolean));

// Spellings customers type in Latin letters with digits for Arabic sounds (Arabizi), everyday short forms and Chinese names.
const ALIASES = `
shar8a|sharqa|sharqah|el shar8a|3ajman|3agman|al 3ain|el 3ain|al 3ayn|3ain|dubay|dubayy|dbai|abu zabi|abu 6abi|ras el kheima|el fujairah|khawanij|khawaneej 2|el khawaneej|khawanej
el barsha|barsha|barsha south|el ra7maniya|ra7maniya|rahmaniya|ranches|the ranches|ranches 2|ranches 3|mbr|mbr city|mbrc|muhaisnah|el warqa|el mizhar|shamkha|el shamkha|shakhbout|khalifa city
al warqaa|warqaa|al awir|awir|al aweer|al rahmaniyah|rahmaniyah|zaabeel|za abeel|al khawanij|al barsha south|nad al sheba|al quoz|quoz|sheikh zayed road
迪拜|杜拜|阿布扎比|阿布达比|沙迦|阿治曼|阿基曼|艾因|哈伊马角|富查伊拉|乌姆盖万
`;

const ARABIC = `
الامارات|دبي|ابوظبي|ابو ظبي|الشارقه|عجمان|راس الخيمه|الفجيره|ام القيوين|العين|خورفكان|كلباء|دبا|الذيد|حتا|ليوا
مردف|الخوانيج|الورقاء|المزهر|الطوار|الراشديه|ند الشبا|ند الحمر|عود المطينه|البرشاء|القوز|جميرا|جميره|ام سقيم|الصفا|الوصل|المناره|الصفوح
ديره|بر دبي|الكرامه|السطوه|القرهود|الممزر|النهده|القصيص|محيصنه|العوير|الفرجان|جبل علي|نخله جميرا|النخله|مارينا|دبي مارينا|الخليج التجاري
وسط المدينه|داون تاون|تلال الامارات|المرابع العربيه|دبي هيلز|تلال الغاف|داماك هيلز|داماك لاجونز|البراري|ميدان|زعبيل|الجداف|راس الخور
مدينه محمد بن راشد|واحه السيليكون|المدينه العالميه|دبي لاند|دبي الجنوب|جزر دبي|الفرسان
مدينه خليفه|مدينه محمد بن زايد|الشامخه|شخبوط|الفلاح|الرحبه|الشهامه|بني ياس|مصفح|البطين|الخالديه|جزيره ياس|السعديات|جزيره الريم
شاطئ الراحه|الريف|مدينه زايد|السمحه|مدينه الرياض|الوثبه|الظفره
البرشا|البرشا جنوب|جنوب البرشا|الجاده|الزاهيه|مويلح|الخان|المجاز|الرحمانيه|السيوح|حوشي|القاسميه|التعاون
الزوراء|الجرف|الروضه|المويهات|الحميديه|الياسمين|الحمرا|ميناء العرب|جزيره المرجان|الرمس
الطي|المرموم|اللسيلي|الرويه|سيح شعيب|اليلايس|القريه العالميه
`;

const AR_LETTERS = "\\u0621-\\u064A";

/** Lower-case, Arabic letter variants folded (أإآ→ا, ة→ه, ى→ي), diacritics dropped, every other sign turned into one space. */
export function normalizePlaceText(text) {
  if (typeof text !== "string") return "";
  return text.toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/[ىی]/g, "ي").replace(/ک/g, "ك") // ی / ک: Persian and Urdu keyboards ("دبی")
    .replace(new RegExp(`اء(?![${AR_LETTERS}])`, "g"), "ا") // "البرشاء" is also typed "البرشا"
    .replace(new RegExp(`[^a-z0-9${AR_LETTERS}\\u4e00-\\u9fff]+`, "g"), " ")
    .trim();
}

const list = (block) => block.split(/[|\n]/).map((n) => normalizePlaceText(n)).filter(Boolean);
const english = new Set([...list(ENGLISH), ...list(ALIASES).filter((n) => /^[a-z0-9 ]+$/.test(n))]);
const chinese = list(ALIASES).filter((n) => /[\u4e00-\u9fff]/.test(n));
for (const name of [...english]) if (name.startsWith("al ")) english.add(`al${name.slice(3)}`); // "albarsha"
const arabic = [...new Set(list(ARABIC))];

const escape = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const longestFirst = (a, b) => b.length - a.length;
const ENGLISH_RE = new RegExp(`(?<![a-z0-9])(?:${[...english].sort(longestFirst).map(escape).join("|")})(?![a-z0-9])`, "g");
// Arabic: an attached "و / ف / ب / ل" is allowed in front of the name.
const arabicAlt = arabic.sort(longestFirst).map(escape).join("|");
const ARABIC_RE = new RegExp(`(?<![${AR_LETTERS}])(?:و|ف)?(?:ب|ل|لل)?(?:${arabicAlt})(?![${AR_LETTERS}])`, "g");
const CHINESE_RE = new RegExp(chinese.map(escape).join("|"), "g");
// Arabic names that are also everyday words ("على العين والراس" = gladly, "الروضة" = the kindergarten): a place only as a short
// answer or right after "في" / "منطقة" / "بمنطقة".
const AMBIGUOUS_AR = new Set(list("العين|الروضه|الخان|المجاز|الياسمين|الريف"));
const bareArabic = (name) => { for (const p of ["", "و", "ف", "ب", "ل", "لل", "وب", "ول", "فب", "فل"]) if (name.startsWith(p) && arabic.includes(name.slice(p.length))) return name.slice(p.length); return name; };

/** The UAE place names found in a text (normalised spelling), empty when none. */
export function findUaePlaces(text) {
  const norm = normalizePlaceText(text);
  if (!norm) return [];
  return [...(norm.match(ENGLISH_RE) ?? []), ...(norm.match(ARABIC_RE) ?? []), ...(norm.match(CHINESE_RE) ?? [])];
}

/** True when the text names a UAE emirate, city or community. */
export function hasUaePlace(text) {
  return findUaePlaces(text).length > 0;
}

/**
 * True when the text names a UAE place in a way that reads as "where the project is": any name that is not an everyday English word,
 * or an everyday-word name ("Marina", "Springs", "Emirates") given as a short answer (at most one other word) or after in / at / near / from.
 */
export function namesUaePlace(text) {
  const found = findUaePlaces(text);
  if (!found.length) return false;
  if (found.some((name) => !AMBIGUOUS.has(name) && !AMBIGUOUS_AR.has(bareArabic(name)))) return true;
  const norm = normalizePlaceText(text);
  if (found.some((name) => AMBIGUOUS_AR.has(bareArabic(name)) && new RegExp(`(?:^| )(?:في|فى|بمنطقه|منطقه|مدينه|بمدينه|امارة|اماره) (?:ال)?${escape(bareArabic(name)).replace(/^ال/, "")}(?![${AR_LETTERS}])`).test(norm))) return true;
  if (found.some((name) => new RegExp(`(?<![a-z0-9])(?:in|at|near|from)(?: the)? ${escape(name.replace(/^the /, ""))}(?![a-z0-9])`).test(norm))) return true;
  return withoutUaePlaces(text).split(" ").filter(Boolean).length <= 1;
}

/** The text with every recognised place name blanked (used to see what else was typed). */
export function withoutUaePlaces(text) {
  return normalizePlaceText(text).replace(ENGLISH_RE, " ").replace(ARABIC_RE, " ").replace(CHINESE_RE, " ").replace(/\s+/g, " ").trim();
}
