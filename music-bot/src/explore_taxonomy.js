// Explore's tags, in groups: a playlist gets a few, e.g. French rock =
// genre:rock + lang:fr, and people narrow down by picking several.
//   mood   how it feels / when to play it
//   genre  what kind of music
//   sub    a narrower kind under a genre (implies its genre)
//   lang   language / region
//   style  how it was made: remix, acoustic, live…
//   era    when it's from
// Tags are "group:value". The old single tag (happy, persian-pop…) is still
// kept per playlist for apps before the groups ([legacyTag]).

/** Groups in Browse order; each item: [value, label, parent genre (sub only)]. */
export const TAXONOMY = [
  { id: "mood", label: "Moods", items: [
    ["happy", "Happy"], ["sad", "Sad"], ["chill", "Chill"], ["romantic", "Romantic"], ["party", "Party"],
    ["energize", "Energize"], ["workout", "Workout"], ["focus", "Focus"], ["sleep", "Sleep"],
    ["road-trip", "Road trip"], ["gaming", "Gaming"],
  ] },
  { id: "genre", label: "Genres", items: [
    ["pop", "Pop"], ["rock", "Rock"], ["rnb", "R&B & soul"], ["rap", "Hip-hop & rap"], ["electronic", "Electronic"],
    ["indie", "Indie"], ["metal", "Metal"], ["jazz", "Jazz"], ["classical", "Classical"], ["traditional", "Traditional"],
    ["folk", "Folk"], ["country", "Country"], ["blues", "Blues"], ["reggae", "Reggae"], ["latin", "Latin"],
    ["soundtrack", "Soundtracks"],
  ] },
  { id: "sub", label: "Sub-genres", items: [
    ["indie-rock", "Indie rock", "rock"], ["alt-rock", "Alternative rock", "rock"], ["classic-rock", "Classic rock", "rock"],
    ["hard-rock", "Hard rock", "rock"], ["punk", "Punk", "rock"], ["dance-pop", "Dance pop", "pop"],
    ["synth-pop", "Synth-pop", "pop"], ["k-pop", "K-pop", "pop"], ["j-pop", "J-pop", "pop"],
    ["house", "House", "electronic"], ["techno", "Techno", "electronic"], ["edm", "EDM", "electronic"],
    ["trance", "Trance", "electronic"], ["trap", "Trap", "rap"], ["old-school-rap", "Old-school hip-hop", "rap"],
    ["neo-soul", "Neo-soul", "rnb"], ["smooth-jazz", "Smooth jazz", "jazz"], ["piano", "Piano", "classical"],
    ["persian-classical", "Persian classical", "traditional"],
  ] },
  { id: "lang", label: "Languages", items: [
    ["fa", "Persian"], ["en", "English"], ["fr", "French"], ["ar", "Arabic"], ["tr", "Turkish"], ["ku", "Kurdish"],
    ["es", "Spanish"], ["pt", "Portuguese"], ["it", "Italian"], ["de", "German"], ["ru", "Russian"],
    ["ko", "Korean"], ["ja", "Japanese"], ["zh", "Chinese"], ["hi", "Hindi"],
  ] },
  { id: "style", label: "Styles", items: [
    ["remix", "Remix"], ["acoustic", "Acoustic"], ["live", "Live"], ["cover", "Covers"], ["lofi", "Lo-fi"],
    ["instrumental", "Instrumental"], ["slowed", "Slowed & reverb"],
  ] },
  { id: "era", label: "Eras", items: [
    ["60s", "60s"], ["70s", "70s"], ["80s", "80s"], ["90s", "90s"], ["2000s", "2000s"], ["2010s", "2010s"], ["new", "New releases"],
  ] },
];

const PARENT = new Map();
export const ALL_TAGS = new Set();
for (const g of TAXONOMY) {
  for (const [v, , parent] of g.items) {
    ALL_TAGS.add(`${g.id}:${v}`);
    if (parent) PARENT.set(`${g.id}:${v}`, `genre:${parent}`);
  }
}
export const MAX_TAGS = 10;

/** The taxonomy as JSON for the apps. */
export function taxonomyJson() {
  return TAXONOMY.map((g) => ({
    id: g.id,
    label: g.label,
    items: g.items.map(([v, label, parent]) => ({ tag: `${g.id}:${v}`, label, ...(parent ? { parent: `genre:${parent}` } : {}) })),
  }));
}

/** Known tags only, each once, sub-genres bring their genre, at most MAX_TAGS. */
export function cleanTags(list) {
  const out = [];
  const add = (t) => {
    if (ALL_TAGS.has(t) && !out.includes(t)) out.push(t);
  };
  for (const t of Array.isArray(list) ? list : []) {
    add(String(t || "").trim().toLowerCase());
    if (PARENT.has(t)) add(PARENT.get(t));
  }
  return out.slice(0, MAX_TAGS);
}

/** The old single tag → tags. */
export const FROM_LEGACY = {
  happy: ["mood:happy"], sad: ["mood:sad"], chill: ["mood:chill"], romantic: ["mood:romantic"], party: ["mood:party"],
  workout: ["mood:workout"], focus: ["mood:focus"], sleep: ["mood:sleep"], "persian-pop": ["lang:fa", "genre:pop"],
  "persian-classic": ["lang:fa", "genre:traditional", "sub:persian-classical"], rap: ["genre:rap"], rock: ["genre:rock"],
  electronic: ["genre:electronic"], jazz: ["genre:jazz"], classical: ["genre:classical"], other: [],
};

/** Tags → the old single tag (for apps before the groups). */
export function legacyTag(tags) {
  const has = (t) => tags.includes(t);
  if (has("lang:fa") && (has("genre:traditional") || has("genre:classical"))) return "persian-classic";
  if (has("lang:fa") && !tags.some((t) => /^mood:/.test(t))) return "persian-pop";
  for (const m of ["happy", "sad", "chill", "romantic", "party", "workout", "focus", "sleep"]) if (has(`mood:${m}`)) return m;
  if (has("mood:energize")) return "party";
  if (has("lang:fa")) return "persian-pop";
  for (const g of ["rap", "rock", "electronic", "jazz", "classical"]) if (has(`genre:${g}`)) return g;
  if (has("genre:metal")) return "rock";
  return "other";
}

// Words in a playlist's name / description → tags. ASCII words are matched
// whole; Persian ones as plain text.
const RULES = [
  // style
  [/\bremix(es)?\b|\brmx\b|ریمیکس/i, ["style:remix"]],
  [/\bacoustic\b|\bunplugged\b|آکوستیک/i, ["style:acoustic"]],
  [/\blive\b|\bconcert\b|کنسرت|اجرای زنده/i, ["style:live"]],
  [/\bcovers?\b|کاور/i, ["style:cover"]],
  [/\blo-?fi\b/i, ["style:lofi"]],
  [/\binstrumental\b|بی ?کلام/i, ["style:instrumental"]],
  [/\bslowed\b|\breverb\b/i, ["style:slowed"]],
  // era
  [/\b(19)?60'?s\b|\bsixties\b/i, ["era:60s"]],
  [/\b(19)?70'?s\b|\bseventies\b/i, ["era:70s"]],
  [/\b(19)?80'?s\b|\beighties\b/i, ["era:80s"]],
  [/\b(19)?90'?s\b|\bnineties\b/i, ["era:90s"]],
  [/\b2000'?s\b|\b00'?s\b|\bnoughties\b/i, ["era:2000s"]],
  [/\b2010'?s\b/i, ["era:2010s"]],
  [/\bnew (music|releases?|hits|songs)\b|\blatest\b|\bfresh\b|جدیدترین|آهنگ جدید|آهنگ های جدید/i, ["era:new"]],
  // language / region
  [/\bpersian\b|\biranian\b|\bfarsi\b|\biran\b|ایرانی|فارسی|پارسی/i, ["lang:fa"]],
  [/\bfrench\b|\bfran[cç]ais|\bchanson\b|\bvari[ée]t[ée] fran/i, ["lang:fr"]],
  [/\barabic\b|\barab\b|\bkhaleeji\b|عربی/i, ["lang:ar"]],
  [/\bturkish\b|\bt[üu]rk([cç]e)?\b|\btürkü\b|ترکی/i, ["lang:tr"]],
  [/\bkurdish\b|\bkurdi\b|کردی/i, ["lang:ku"]],
  [/\bspanish\b|\bespa[ñn]ol\b|\breggaeton\b/i, ["lang:es"]],
  [/\bbrazil(ian)?\b|\bportugu[eê]s[ae]?\b|\bsertanejo\b|\bmpb\b/i, ["lang:pt"]],
  [/\bitalian[ao]?\b/i, ["lang:it"]],
  [/\bgerman\b|\bdeutsch(e|er|rap)?\b|\bschlager\b/i, ["lang:de"]],
  [/\brussian\b|русск/i, ["lang:ru"]],
  [/\bk-?pop\b|\bkorean\b/i, ["lang:ko"]],
  [/\bj-?pop\b|\bjapanese\b|\banime\b/i, ["lang:ja"]],
  [/\bmandopop\b|\bcantopop\b|\bc-?pop\b|\bchinese\b/i, ["lang:zh"]],
  [/\bbollywood\b|\bhindi\b|\bpunjabi\b/i, ["lang:hi"]],
  // sub-genres (bring their genre)
  [/\bindie rock\b/i, ["sub:indie-rock"]],
  [/\balt(ernative)?[- ]rock\b|\balternative\b/i, ["sub:alt-rock"]],
  [/\bclassic rock\b/i, ["sub:classic-rock"]],
  [/\bhard rock\b/i, ["sub:hard-rock"]],
  [/\bpunk\b/i, ["sub:punk"]],
  [/\bdance[- ]pop\b/i, ["sub:dance-pop"]],
  [/\bsynth-?pop\b|\bsynthwave\b/i, ["sub:synth-pop"]],
  [/\bk-?pop\b/i, ["sub:k-pop"]],
  [/\bj-?pop\b/i, ["sub:j-pop"]],
  [/\bhouse\b/i, ["sub:house"]],
  [/\btechno\b/i, ["sub:techno"]],
  [/\bedm\b|\bbig room\b/i, ["sub:edm"]],
  [/\btrance\b/i, ["sub:trance"]],
  [/\btrap\b/i, ["sub:trap"]],
  [/\bold[- ]school\b.*\b(hip-?hop|rap)\b|\b90s hip-?hop\b|\bgolden age\b/i, ["sub:old-school-rap"]],
  [/\bneo-?soul\b/i, ["sub:neo-soul"]],
  [/\bsmooth jazz\b/i, ["sub:smooth-jazz"]],
  [/\bpiano\b|پیانو/i, ["sub:piano"]],
  [/موسیقی سنتی|سنتی ایرانی|\bpersian (classical|traditional)\b|\bdastgah\b|\bsonati\b/i, ["sub:persian-classical"]],
  // genres
  [/\bpop\b|پاپ/i, ["genre:pop"]],
  [/\brock\b|راک/i, ["genre:rock"]],
  [/\br&b\b|\brnb\b|\br and b\b|\bsoul\b|\bmotown\b/i, ["genre:rnb"]],
  [/\bhip-?hop\b|\brap\b|\bdrill\b|رپ/i, ["genre:rap"]],
  [/\belectronic(a)?\b|\bdance\b|\bdubstep\b|\bdrum (and|&|n) bass\b|\belectro\b/i, ["genre:electronic"]],
  [/\bindie\b/i, ["genre:indie"]],
  [/\bmetal\b|\bmetalcore\b/i, ["genre:metal"]],
  [/\bjazz\b|جاز/i, ["genre:jazz"]],
  [/\bclassical\b|\bsymphon(y|ies|ic)\b|\borchestra(l)?\b|\bbaroque\b|\bopera\b|کلاسیک/i, ["genre:classical"]],
  [/\btraditional\b|سنتی|مقامی|\bmaghami\b/i, ["genre:traditional"]],
  [/\bfolk\b|\bsinger-songwriter\b|محلی/i, ["genre:folk"]],
  [/\bcountry\b|\bamericana\b/i, ["genre:country"]],
  [/\bblues\b/i, ["genre:blues"]],
  [/\breggae\b|\bdancehall\b|\bcaribbean\b/i, ["genre:reggae"]],
  [/\blatin[oa]?\b|\breggaeton\b|\bsalsa\b|\bbachata\b|\bcumbia\b/i, ["genre:latin"]],
  [/\bsoundtracks?\b|\bost\b|\bfilm score\b|\bmovie\b|\bmusicals?\b|موسیقی فیلم/i, ["genre:soundtrack"]],
  // moods
  [/\bhappy\b|\bfeel[- ]?good\b|\bgood vibes\b|\bsunshine\b|\bupbeat\b|شاد/i, ["mood:happy"]],
  [/\bsad\b|\bheartbreak\b|\bbroken heart\b|\bcrying\b|\bmelanchol|غمگین|دلشکسته/i, ["mood:sad"]],
  [/\bchill(out|ed)?\b|\brelax(ing)?\b|\bcalm\b|\bmellow\b|آرام/i, ["mood:chill"]],
  [/\blove\b|\broman(ce|tic)\b|عاشقانه/i, ["mood:romantic"]],
  [/\bparty\b|\bclub\b|\bwedding\b|پارتی|عروسی|رقص/i, ["mood:party"]],
  [/\benerg(y|ize|izing|etic)\b|\bhype\b|\bpump(ed)? up\b|\bpower\b/i, ["mood:energize"]],
  [/\bworkout\b|\bgym\b|\bfitness\b|\brunning\b|\bcardio\b|ورزش/i, ["mood:workout"]],
  [/\bfocus\b|\bstudy(ing)?\b|\bconcentrat|\bdeep work\b|تمرکز/i, ["mood:focus"]],
  [/\bsleep(ing)?\b|\blullab(y|ies)\b|خواب/i, ["mood:sleep"]],
  [/\broad ?trip\b|\bdriv(e|ing)\b|\bcommute\b|\bcar\b|جاده|سفر/i, ["mood:road-trip"]],
  [/\bgaming\b|\bgamer\b|\bvideo ?games?\b/i, ["mood:gaming"]],
];

/** Tags from a playlist's name and description. */
export function tagsFromText(...texts) {
  const s = texts.filter(Boolean).join(" \n ");
  const out = [];
  for (const [re, tags] of RULES) if (re.test(s)) out.push(...tags);
  return cleanTags(out);
}

/**
 * Language from the songs' titles (and artists): a script most of them share.
 * Persian vs Arabic by the letters only Persian uses (پ چ ژ گ).
 */
export function langFromTracks(tracks) {
  const list = (Array.isArray(tracks) ? tracks : []).slice(0, 80);
  if (list.length < 5) return null;
  const n = { arabic: 0, persian: 0, ko: 0, ja: 0, ru: 0, hi: 0, zh: 0 };
  for (const t of list) {
    const s = `${t.t || t.title || ""} ${t.a || t.artist || ""}`;
    if (/[؀-ۿ]/.test(s)) n.arabic++;
    if (/[پچژگ]/.test(s)) n.persian++;
    if (/[가-힯]/.test(s)) n.ko++;
    else if (/[぀-ヿ]/.test(s)) n.ja++;
    else if (/[一-鿿]/.test(s)) n.zh++;
    if (/[Ѐ-ӿ]/.test(s)) n.ru++;
    if (/[ऀ-ॿ]/.test(s)) n.hi++;
  }
  const share = (k) => n[k] / list.length;
  if (share("arabic") >= 0.3) return n.persian >= n.arabic * 0.2 ? "lang:fa" : "lang:ar";
  for (const k of ["ko", "ja", "zh", "ru", "hi"]) if (share(k) >= 0.3) return `lang:${k}`;
  return null;
}
