// Browse songs (the search page before typing): tiles in groups — Persian,
// moods, activities, genres, languages, eras, styles — each a ranked list of
// songs. Built once a day on a worker thread ([buildBrowse] over data loaded
// by song_browse_worker.js); requests only read the result.
//
// A song lands in a tile by its tags (Discogs, Last.fm, its artist's tags;
// the audio model's genre guesses only when strong, and never for Persian
// songs or languages: they're noisy there), its mood and audio analysis
// (as percentiles over all analysed songs), its title words, its release year
// and, for small Persian kinds (Sonati, Madahi, regional), known artists.

/** Songs a tile needs before it's shown (sub-chips: [MIN_SUB]). */
export const MIN_TILE = 30;
export const MIN_SUB = 15;
const KEEP_TOP = 300;
const KEEP_NEW = 150;
const KEEP_SUB = 150;

// ---- Known artists (exact channel / artist names, any case) ---------------

export const SEEDS = {
  sonati: [
    "Mohammad Reza Shajarian", "محمدرضا شجریان", "محمد رضا شجریان", "Homayoun Shajarian", "همایون شجریان",
    "Shahram Nazeri", "شهرام ناظری", "Alireza Eftekhari", "علیرضا افتخاری", "Salar Aghili", "سالار عقیلی",
    "Iraj Bastami", "ایرج بسطامی", "Hossein Alizadeh", "حسین علیزاده", "Mohammad Motamedi", "محمد معتمدی",
    "Vahid Taj", "وحید تاج", "Hesameddin Seraj", "حسام الدین سراج", "Mohsen Keramati", "محسن کرامتی",
    "Ali Zand Vakili", "علی زند وکیلی", "Sima Bina", "سیما بینا", "Parviz Meshkatian", "پرویز مشکاتیان",
    "Mohammad Reza Lotfi", "محمدرضا لطفی", "Afsaneh Rasaei", "Mahdieh Mohammadkhani", "Parisa", "پریسا",
  ],
  bikalam: [
    "Kayhan Kalhor", "کیهان کلهر", "Hossein Alizadeh", "حسین علیزاده", "Faramarz Payvar", "فرامرز پایور",
    "Jalil Shahnaz", "جلیل شهناز", "Parviz Meshkatian", "پرویز مشکاتیان", "Anoushiravan Rohani", "انوشیروان روحانی",
    "Fariborz Lachini", "فریبرز لاچینی", "Mojtaba Mirzadeh", "مجتبی میرزاده", "Peyman Yazdanian", "پیمان یزدانیان",
  ],
  classic: [
    "Googoosh", "گوگوش", "Dariush", "داریوش", "Ebi", "ابی", "Hayedeh", "هایده", "Mahasti", "مهستی", "Viguen", "ویگن",
    "Marzieh", "مرضیه", "Sattar", "ستار", "Moein", "معین", "Shahram Shabpareh", "شهرام شب پره", "Aref", "عارف",
    "Hassan Shamaizadeh", "حسن شماعی زاده", "Faramarz Aslani", "فرامرز اصلانی", "Fereydoun Farrokhzad", "فریدون فرخزاد",
    "Homeyra", "حمیرا", "Leila Forouhar", "لیلا فروهر", "Farhad Mehrad", "فرهاد مهراد", "Kourosh Yaghmaei", "کوروش یغمایی",
    "Siavash Ghomayshi", "سیاوش قمیشی", "Pouran", "پوران", "Delkash", "دلکش", "Elaheh", "الهه", "Golpa", "گلپا",
    "Mohammad Nouri", "محمد نوری", "Andy", "اندی", "Black Cats", "بلک کتس", "Shahram Solati", "شهرام صولتی",
  ],
  rap: [
    "Hichkas", "هیچکس", "Yas", "یاس", "Sorena", "سورنا", "Shayea", "شایع", "Reza Pishro", "رضا پیشرو", "Poori", "پوری",
    "Ho3ein", "حصین", "Hiphopologist", "هیپ هاپولوژیست", "Sepehr Khalse", "سپهر خلسه", "Zedbazi", "زدبازی",
    "Fadaei", "فدایی", "Bahram", "بهرام", "Sadegh", "صادق", "Catchybeatz", "Putak", "پوتک", "Gdaal", "Koorosh", "کوروش",
    "Tohi", "تهی", "Chvrsi", "Wantons", "Behzad Leito", "بهزاد لیتو", "Ali Sorena", "علی سورنا",
  ],
  religious: [
    "Mahmoud Karimi", "محمود کریمی", "Abdolreza Helali", "عبدالرضا هلالی", "Saeed Haddadian", "سعید حدادیان",
    "Meysam Motiee", "میثم مطیعی", "Hossein Taheri", "حسین طاهری", "Mohammad Hossein Pouyanfar", "محمدحسین پویانفر",
    "Seyed Majid Bani Fatemeh", "سید مجید بنی فاطمه", "Hamid Alimi", "حمید علیمی",
  ],
  kurdish: [
    "Kamkars", "کامکارها", "Hassan Zirak", "حسن زیرک", "Mohammad Mamle", "محمد ماملی", "Nasser Razazi", "ناصر رزازی",
    "Mazhar Khaleghi", "مظهر خالقی", "Shivan Perwer", "Şivan Perwer",
  ],
  lori: ["Masoud Bakhtiari", "مسعود بختیاری", "Bahman Alaeddin"],
  azeri: ["Alim Qasimov", "عالیم قاسیموف"],
  gilaki: ["Nasser Vahdati", "ناصر وحدتی", "Fereydoun Pourreza", "فریدون پوررضا"],
};

// ---- Tag patterns ----------------------------------------------------------

const RAP = /hip[ -]?hop|\brap\b|trap|grime|drill|gangsta|boom bap|horrorcore|conscious|phonk|g-funk/;
const ROCK = /\brock\b|grunge|britpop|shoegaze|post-punk/;
const ELECTRONIC = /electronic|electro|edm|house|techno|trance|dubstep|drum (and|&|n) bass|dnb|synthwave|idm|breakbeat|garage|ambient|downtempo|chillwave/;
const TRAD = /persian classical|persian traditional|iranian traditional|traditional|dastgah|radif|sonati/;

// ---- Tiles -----------------------------------------------------------------
// [id, name, Persian name, match(s, H) -> fit 0..1 (0: not in it), subs?]
// H: helpers over the song's features (see [helpers]).

const sub = (id, name, re) => ({ id, name, re });

const PERSIAN = [
  ["fa-pop", "Persian Pop", "پاپ", (s, H) => s.fa && !H.isFaRap(s) && !H.isFaTrad(s) && !H.tag(s, ROCK) && !H.isInstr(s) ? 0.6 + 0.4 * H.tag(s, /\bpop\b|ballad|dance/) : 0],
  ["fa-rap", "Persian Rap", "رپ", (s, H) => (s.fa && H.isFaRap(s) ? 1 : 0), [
    sub("trap", "Trap", /trap/), sub("cloud", "Cloud rap", /cloud rap/), sub("conscious", "Conscious", /conscious/),
    sub("gangsta", "Gangsta", /gangsta|hardcore hip-hop/), sub("pop-rap", "Pop rap", /pop rap/),
  ]],
  ["fa-trap", "Persian Trap", "ترپ", (s, H) => (s.fa && H.tag(s, /trap|drill|cloud rap/) ? 1 : 0)],
  ["fa-rock", "Persian Rock", "راک", (s, H) => (s.fa ? H.tag(s, ROCK) : 0)],
  ["fa-trad", "Sonati", "سنتی", (s, H) => (H.isFaTrad(s) ? 1 : 0)],
  ["fa-instr", "Bikalam", "بی‌کلام", (s, H) => (s.fa || H.seed(s, "bikalam")) && H.isInstr(s) ? 1 : 0],
  ["fa-classic", "Classic Persian", "قدیمی", (s, H) => s.fa && (H.seed(s, "classic") || (s.year && s.year < 2000)) ? 1 : 0],
  ["fa-new", "New Persian", "جدید", (s, H) => (s.fa && H.isNew(s) ? 1 : 0)],
  ["fa-dance", "Shad & Bandari", "شاد و بندری", (s, H) => s.fa ? Math.max(H.title(s, /بندری|bandari|شاد|\bshad\b|عروسی|wedding|رقص/) ? 1 : 0, H.mood(s, "party"), 0.8 * H.mood(s, "happy") * H.pct(s, "danceability")) : 0],
  ["fa-sad", "Sad Persian", "غمگین", (s, H) => (s.fa ? H.mood(s, "sad") : 0)],
  ["fa-love", "Persian Love Songs", "عاشقانه", (s, H) => s.fa && !H.isFaRap(s) ? Math.max(H.title(s, /عاشق|عشق|دوستت دارم|love|eshgh|asheghaneh/) ? 0.9 : 0, H.tag(s, /ballad|romantic|love/)) : 0],
  ["fa-chill", "Persian Chill", "آرام", (s, H) => (s.fa ? H.mood(s, "relaxed") : 0)],
  ["fa-energy", "Persian Energy", "پرانرژی", (s, H) => (s.fa ? H.mood(s, "aggressive") : 0)],
  ["fa-remix", "Persian Remix", "ریمیکس", (s, H) => (s.fa && H.title(s, /remix|ریمیکس|rmx/) ? 1 : 0)],
  ["fa-live", "Persian Live", "اجرای زنده", (s, H) => (s.fa && H.isLive(s) ? 1 : 0)],
  ["fa-film", "Film & TV Songs", "تیتراژ و فیلم", (s, H) => s.fa && (H.title(s, /تیتراژ|سریال|soundtrack|ost\b|فیلم/) || H.tag(s, /soundtrack|stage & screen|score/)) ? 1 : 0],
  ["fa-religious", "Madahi & Noha", "مداحی و نوحه", (s, H) => (H.seed(s, "religious") || H.title(s, /نوحه|مداحی|مولودی|روضه|noheh|nohe\b|madahi|maddahi/)) ? 1 : 0],
  ["fa-kurdish", "Kurdish", "کردی", (s, H) => (H.seed(s, "kurdish") || H.title(s, /کوردی|kurdi\b|kurdish|kurdî/i) || H.tag(s, /kurdish/, { strict: true })) ? 1 : 0],
  ["fa-lori", "Lori & Bakhtiari", "لری و بختیاری", (s, H) => (H.seed(s, "lori") || H.title(s, /لری|بختیاری|\blori\b|bakhtiari/)) ? 1 : 0],
  ["fa-azeri", "Turkish & Azeri", "ترکی و آذری", (s, H) => (s.fa || H.seed(s, "azeri")) && (H.seed(s, "azeri") || H.title(s, /ترکی|آذری|torki|azeri|azerbaijan/)) ? 1 : 0],
  ["fa-gilaki", "Gilaki & Mazani", "گیلکی و مازنی", (s, H) => (H.seed(s, "gilaki") || H.title(s, /گیلکی|مازنی|مازندرانی|gilaki|mazani/)) ? 1 : 0],
];

const MOODS = [
  ["happy", "Happy", "شاد", (s, H) => H.mood(s, "happy")],
  ["sad", "Sad", "غمگین", (s, H) => H.mood(s, "sad")],
  ["chill", "Chill", "آرام", (s, H) => H.mood(s, "relaxed")],
  ["energetic", "Energetic", "پرانرژی", (s, H) => H.mood(s, "aggressive")],
  ["dance", "Dance", "رقص", (s, H) => H.mood(s, "party")],
  ["romantic", "Romantic", "عاشقانه", (s, H) => (H.mood(s, "aggressive") > 0.5 ? 0 : Math.max(H.tag(s, /romantic|love|ballad|slow jam|soft rock/, { strict: true }), H.title(s, /\blove\b|عشق|عاشق|amor|amour|je t'aime/) ? 0.8 : 0))],
  ["uplifting", "Uplifting", "امیدبخش", (s, H) => H.mood(s, "happy") * (H.pct(s, "energy") >= 0.6 ? 1 : 0)],
  ["feel-good", "Feel-good", "حال خوب", (s, H) => H.mood(s, "happy") * (H.pct(s, "danceability") >= 0.6 ? 1 : 0)],
  ["melancholy", "Melancholy", "دلگیر", (s, H) => H.mood(s, "sad") * (H.pct(s, "relaxed") >= 0.6 ? 1 : 0)],
  ["heartbreak", "Heartbreak", "دل‌شکسته", (s, H) => H.mood(s, "sad") * (H.title(s, /heart|tears|cry|goodbye|broken|گریه|اشک|دل|خداحافظ|جدایی/) || H.tag(s, /ballad|heartbreak/, { strict: true }) ? 1 : 0)],
  ["dark", "Dark", "تاریک", (s, H) => H.mood(s, "aggressive") * (H.pct(s, "valence") <= 0.3 ? 1 : 0)],
  ["peaceful", "Peaceful", "آرامش", (s, H) => (H.mood(s, "relaxed") >= 0.6 && H.pct(s, "energy") <= 0.2 && H.pct(s, "acoustic") >= 0.6 ? H.mood(s, "relaxed") : 0)],
];

const ACTIVITIES = [
  ["workout", "Workout", "ورزش", (s, H) => H.an(s) && H.pct(s, "energy") >= 0.75 && H.bpm(s, 115, 160) ? Math.max(H.mood(s, "aggressive"), H.mood(s, "party"), 0.6) : 0],
  ["running", "Running", "دویدن", (s, H) => (H.an(s) && H.pct(s, "energy") >= 0.6 && H.bpm(s, 155, 185) ? 0.9 : 0)],
  ["driving", "Driving", "رانندگی", (s, H) => H.an(s) && H.bpm(s, 95, 135) && H.pct(s, "energy") >= 0.5 ? Math.max(H.mood(s, "happy"), H.mood(s, "party")) : 0],
  ["road-trip", "Road trip", "سفر", (s, H) => (H.tag(s, /\bpop\b|\brock\b|indie|country/) && H.pct(s, "energy") >= 0.5 ? H.mood(s, "happy") : 0)],
  ["party", "Party", "پارتی", (s, H) => H.mood(s, "party") * (H.pct(s, "danceability") >= 0.7 ? 1 : 0)],
  ["focus", "Focus", "تمرکز", (s, H) => (H.pct(s, "instrumental") >= 0.85 && H.pct(s, "energy") <= 0.6 && H.mood(s, "aggressive") < 0.5 ? 0.9 : 0)],
  ["study", "Study", "مطالعه", (s, H) => Math.max(H.tag(s, /lo-?fi|chillhop|study|piano|ambient|classical/, { strict: true }) * (H.mood(s, "aggressive") < 0.5 ? 1 : 0), H.mood(s, "relaxed") * (H.pct(s, "instrumental") >= 0.7 ? 1 : 0))],
  ["sleep", "Sleep", "خواب", (s, H) => H.mood(s, "relaxed") * (H.pct(s, "energy") <= 0.1 && H.pct(s, "acoustic") >= 0.5 ? 1 : 0)],
  ["meditation", "Meditation", "مدیتیشن", (s, H) => Math.max(H.tag(s, /ambient|new age|meditation|drone|healing/, { strict: true }), H.pct(s, "instrumental") >= 0.9 && H.pct(s, "energy") <= 0.1 ? 0.8 : 0)],
  ["gaming", "Gaming", "گیمینگ", (s, H) => Math.max(H.tag(s, /dubstep|drum (and|&|n) bass|phonk|video game|chiptune|synthwave|hardstyle/, { strict: true }), H.pct(s, "electronic") >= 0.92 && H.pct(s, "energy") >= 0.85 && H.mood(s, "aggressive") >= 0.6 ? 0.7 : 0)],
  ["dinner", "Dinner", "شام", (s, H) => (H.mood(s, "sad") >= 0.4 ? 0 : Math.max(H.tag(s, /jazz|bossa|soul/, { strict: true }) * (H.mood(s, "relaxed") >= 0.5 ? 1 : 0), H.mood(s, "relaxed") >= 0.6 && H.pct(s, "acoustic") >= 0.7 && H.pct(s, "energy") <= 0.5 ? 0.8 : 0))],
  ["morning", "Morning", "صبح", (s, H) => H.mood(s, "happy") * (H.pct(s, "energy") >= 0.4 && H.pct(s, "energy") <= 0.75 && H.pct(s, "acoustic") >= 0.4 ? 1 : 0)],
  ["date-night", "Date night", "قرار عاشقانه", (s, H) => H.tag(s, /r&b|rnb|soul|slow jam/, { strict: true }) * (H.mood(s, "relaxed") >= 0.5 || H.mood(s, "aggressive") < 0.4 ? 1 : 0)],
];

const g = (re, opts) => (s, H) => H.tag(s, re, opts);
const GENRES = [
  ["pop", "Pop", "پاپ", g(/\bpop\b|ballad/), [
    sub("dance-pop", "Dance pop", /dance-pop|dance pop|europop/), sub("synth-pop", "Synth-pop", /synth-?pop|electropop/),
    sub("indie-pop", "Indie pop", /indie pop/), sub("ballad", "Ballads", /ballad/), sub("pop-rock", "Pop rock", /pop rock/),
    sub("teen-pop", "Teen pop", /teen pop/), sub("k-pop", "K-pop", /k-pop/),
  ]],
  ["rap", "Hip-hop & Rap", "هیپ‌هاپ و رپ", g(RAP), [
    sub("trap", "Trap", /trap/), sub("cloud", "Cloud rap", /cloud rap/), sub("drill", "Drill", /drill/),
    sub("boom-bap", "Boom bap", /boom bap/), sub("conscious", "Conscious", /conscious/), sub("grime", "Grime", /grime/),
    sub("phonk", "Phonk", /phonk/), sub("pop-rap", "Pop rap", /pop rap/), sub("gangsta", "Gangsta", /gangsta|hardcore hip-hop/),
  ]],
  ["rock", "Rock", "راک", g(ROCK), [
    sub("indie-rock", "Indie rock", /indie rock/), sub("alt-rock", "Alternative", /alternative/), sub("hard-rock", "Hard rock", /hard rock/),
    sub("pop-rock", "Pop rock", /pop rock/), sub("prog", "Progressive", /progressive rock|prog/), sub("psych", "Psychedelic", /psychedel/),
    sub("soft-rock", "Soft rock", /soft rock/), sub("classic-rock", "Classic rock", /classic rock/),
  ]],
  ["electronic", "Electronic", "الکترونیک", g(ELECTRONIC), [
    sub("house", "House", /house/), sub("deep-house", "Deep house", /deep house/), sub("techno", "Techno", /techno/),
    sub("trance", "Trance", /trance/), sub("dnb", "Drum & bass", /drum (and|&|n) bass|dnb/), sub("dubstep", "Dubstep", /dubstep/),
    sub("synthwave", "Synthwave", /synthwave|retrowave/), sub("edm", "EDM", /edm|electro house|big room/), sub("ambient", "Ambient", /ambient/),
  ]],
  ["dance", "Dance", "دنس", g(/dance|disco|house|eurodance|club/), [
    sub("tropical", "Tropical house", /tropical house/), sub("eurodance", "Eurodance", /eurodance|euro house/), sub("disco", "Disco", /disco/),
  ]],
  ["rnb", "R&B & Soul", "آر اند بی و سول", g(/r&b|rnb|soul|motown|quiet storm/), [
    sub("contemporary", "Contemporary R&B", /contemporary r&b/), sub("neo-soul", "Neo soul", /neo soul|neo-soul/), sub("soul", "Soul", /\bsoul\b/),
    sub("funk", "Funk", /funk/),
  ]],
  ["indie", "Indie", "ایندی", g(/indie/)],
  ["alternative", "Alternative", "آلترناتیو", g(/alternative|alt-/)],
  ["metal", "Metal", "متال", g(/metal|djent/), [
    sub("heavy", "Heavy metal", /heavy metal/), sub("metalcore", "Metalcore", /metalcore|deathcore/), sub("death", "Death metal", /death metal/),
    sub("black", "Black metal", /black metal/), sub("nu", "Nu metal", /nu metal|nu-metal/), sub("thrash", "Thrash", /thrash/),
  ]],
  ["punk", "Punk & Emo", "پانک", g(/punk|\bemo\b/)],
  ["house", "House", "هاوس", g(/house/)],
  ["techno", "Techno", "تکنو", g(/techno/)],
  ["trance", "Trance", "ترنس", g(/trance/)],
  ["dnb", "Drum & Bass", "درام اند بیس", g(/drum (and|&|n) bass|dnb|jungle|liquid funk/)],
  ["bass", "Dubstep & Bass", "داب‌استپ", g(/dubstep|bass music|bassline|riddim|future bass/)],
  ["jazz", "Jazz", "جاز", g(/jazz|swing|bebop/), [
    sub("smooth", "Smooth jazz", /smooth jazz/), sub("fusion", "Fusion", /fusion/), sub("bossa", "Bossa nova", /bossa/),
    sub("swing", "Swing & bebop", /swing|bebop/),
  ]],
  ["blues", "Blues", "بلوز", g(/blues/)],
  ["classical", "Classical", "کلاسیک", g(/classical|baroque|orchestral|opera|symphon|chamber/), [
    sub("piano", "Piano", /piano/), sub("orchestral", "Orchestral", /orchestral|symphon/), sub("baroque", "Baroque", /baroque/),
    sub("opera", "Opera", /opera/), sub("modern", "Modern classical", /neo-classical|modern classical|contemporary classical|minimal/),
  ]],
  ["folk", "Folk & Acoustic", "فولک", (s, H) => H.tag(s, /\bfolk\b|singer-songwriter|americana|acoustic/, { notTag: "folk, world, & country" }), [
    sub("indie-folk", "Indie folk", /indie folk/), sub("singer", "Singer-songwriter", /singer-songwriter/),
  ]],
  ["country", "Country", "کانتری", (s, H) => H.tag(s, /country|bluegrass/, { notTag: "folk, world, & country" })],
  ["world", "World", "موسیقی ملل", g(/folk, world, & country|\bworld\b|laïkó|éntekhno|raï|flamenco|celtic|balkan|middle eastern/, { strict: true })],
  ["latin", "Latin", "لاتین", g(/latin|salsa|bachata|cumbia|merengue|tango|regional mexican|corrido|reggaeton/), [
    sub("reggaeton", "Reggaeton", /reggaeton|dembow/), sub("bachata", "Bachata", /bachata/), sub("salsa", "Salsa", /salsa/),
    sub("cumbia", "Cumbia", /cumbia/), sub("mexican", "Regional Mexican", /regional mexican|corrido|banda|mariachi/),
  ]],
  ["reggaeton", "Reggaeton", "رگیتون", g(/reggaeton|dembow|urbano latino|latin trap/)],
  ["reggae", "Reggae & Dancehall", "رگی", g(/reggae|dancehall|\bska\b/)],
  ["afro", "Afrobeats", "آفروبیت", g(/afrobeat|afro ?pop|amapiano|afro house|afroswing|highlife|african/)],
  ["k-pop", "K-pop", "کی‌پاپ", g(/k-pop|kpop|korean/, { strict: true })],
  ["j-pop", "J-pop & Anime", "جی‌پاپ و انیمه", g(/j-pop|jpop|anime|j-rock|city pop|vocaloid/, { strict: true })],
  ["soundtrack", "Soundtracks", "موسیقی فیلم", g(/soundtrack|\bscore\b|stage & screen|video game|musical/)],
  ["ambient", "Ambient & Chill-out", "امبینت", g(/ambient|new age|drone|chill-?out|downtempo/)],
  ["lofi", "Lo-fi", "لوفای", (s, H) => Math.max(H.tag(s, /lo-?fi|chillhop|jazzhop/), H.title(s, /lo-?fi/) ? 1 : 0)],
  ["gospel", "Gospel & Christian", "گاسپل", g(/gospel|christian|worship|\bccm\b/, { strict: true })],
];

const STRICT = { strict: true };
const LANGS = [
  ["fa", "Persian", "فارسی", (s) => (s.fa ? 1 : 0)],
  ["en", "English", "انگلیسی", (s, H) => (!s.fa && H.lang(s) === "en" ? 1 : 0)],
  ["ar", "Arabic", "عربی", (s, H) => (!s.fa && H.lang(s) === "ar" ? 1 : 0)],
  ["tr", "Turkish", "ترکی", (s, H) => (!s.fa && H.lang(s) === "tr" ? 1 : 0)],
  ["ku", "Kurdish", "کردی", (s, H) => (H.seed(s, "kurdish") || H.tag(s, /kurdish/, STRICT) || H.title(s, /کوردی|kurdî|kurdish/) ? 1 : 0)],
  ["es", "Spanish", "اسپانیایی", (s, H) => (!s.fa && H.lang(s) === "es" ? 1 : 0)],
  ["pt", "Portuguese", "پرتغالی", (s, H) => (!s.fa && H.lang(s) === "pt" ? 1 : 0)],
  ["fr", "French", "فرانسوی", (s, H) => (!s.fa && H.lang(s) === "fr" ? 1 : 0)],
  ["it", "Italian", "ایتالیایی", (s, H) => (!s.fa && H.lang(s) === "it" ? 1 : 0)],
  ["de", "German", "آلمانی", (s, H) => (!s.fa && H.lang(s) === "de" ? 1 : 0)],
  ["ru", "Russian", "روسی", (s, H) => (!s.fa && H.lang(s) === "ru" ? 1 : 0)],
  ["el", "Greek", "یونانی", (s, H) => (!s.fa && H.lang(s) === "el" ? 1 : 0)],
  ["hi", "Hindi & Punjabi", "هندی", (s, H) => (!s.fa && H.lang(s) === "hi" ? 1 : 0)],
  ["ko", "Korean", "کره‌ای", (s, H) => (!s.fa && H.lang(s) === "ko" ? 1 : 0)],
  ["ja", "Japanese", "ژاپنی", (s, H) => (!s.fa && H.lang(s) === "ja" ? 1 : 0)],
  ["zh", "Chinese", "چینی", (s, H) => (!s.fa && H.lang(s) === "zh" ? 1 : 0)],
];

const era = (from, to) => (s) => (s.year && s.year >= from && s.year <= to ? 1 : 0);
const ERAS = [
  ["new", "New releases", "تازه‌ها", (s, H) => (H.isNew(s) ? 1 : 0)],
  ["2020s", "2020s", "دهه ۲۰۲۰", era(2020, 2099)],
  ["2010s", "2010s", "دهه ۲۰۱۰", era(2010, 2019)],
  ["2000s", "2000s", "دهه ۲۰۰۰", era(2000, 2009)],
  ["90s", "90s", "دهه ۹۰", era(1990, 1999)],
  ["80s", "80s", "دهه ۸۰", era(1980, 1989)],
  ["70s", "70s", "دهه ۷۰", era(1970, 1979)],
  ["60s", "60s & older", "دهه ۶۰ و قدیمی‌تر", era(1900, 1969)],
];

const STYLES = [
  ["remix", "Remixes", "ریمیکس", (s, H) => (H.title(s, /remix|ریمیکس|\brmx\b/) || H.tag(s, /\bremix/, STRICT) ? 1 : 0)],
  ["acoustic", "Acoustic", "آکوستیک", (s, H) => (H.title(s, /acoustic|آکوستیک|unplugged/) ? 1 : H.pct(s, "acoustic") >= 0.92 && H.pct(s, "instrumental") < 0.6 ? 0.7 : 0)],
  ["live", "Live", "اجرای زنده", (s, H) => (H.isLive(s) ? 1 : 0)],
  ["covers", "Covers", "کاور", (s, H) => (H.title(s, /\bcover\b|کاور/) ? 1 : 0)],
  ["instrumental", "Instrumental", "بی‌کلام", (s, H) => (H.isInstr(s) ? 1 : 0)],
  ["piano", "Piano", "پیانو", (s, H) => (H.title(s, /piano|پیانو/) || H.tag(s, /piano/, STRICT) ? 1 : 0)],
  ["slowed", "Slowed & reverb", "اسلوید", (s, H) => (H.title(s, /slowed|reverb/) ? 1 : 0)],
  ["sped-up", "Sped up", "سریع", (s, H) => (H.title(s, /sped ?up|speed ?up|nightcore/) ? 1 : 0)],
  ["mashup", "Mashups & medleys", "مش‌آپ", (s, H) => (H.title(s, /mashup|mash-up|medley/) ? 1 : 0)],
  ["lofi", "Lo-fi", "لوفای", (s, H) => (H.title(s, /lo-?fi/) || H.tag(s, /lo-?fi|chillhop/, STRICT) ? 1 : 0)],
  ["orchestral", "Orchestral", "ارکسترال", (s, H) => (H.title(s, /orchestra|ارکستر/) || H.tag(s, /orchestral|symphon/, STRICT) ? 1 : 0)],
];

/** Groups in their default order. */
export const GROUPS = [
  { id: "persian", label: "Persian", fa: "ایرانی", tiles: PERSIAN },
  { id: "mood", label: "Moods", fa: "حال و هوا", tiles: MOODS },
  { id: "activity", label: "Activities", fa: "فعالیت", tiles: ACTIVITIES },
  { id: "genre", label: "Genres", fa: "سبک", tiles: GENRES },
  { id: "lang", label: "Languages", fa: "زبان", tiles: LANGS },
  { id: "era", label: "Decades", fa: "دهه‌ها", tiles: ERAS },
  { id: "style", label: "Styles", fa: "حالت اجرا", tiles: STYLES },
];

// Solid tile colours (no gradients), picked by tile id so they stay put.
const COLORS = [
  "#E13300", "#1E3264", "#8400E7", "#E8115B", "#148A08", "#BA5D07", "#509BF5", "#AF2896", "#0D73EC", "#E91429",
  "#27856A", "#8D67AB", "#477D95", "#B49BC8", "#F59B23", "#1D7A8C", "#A56752", "#5179A1", "#C39687", "#7358FF",
];
const colorOf = (id) => {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
};

/** Every tile: { id: "group:value", group, name, fa, color, match, subs }. */
export const TILES = GROUPS.flatMap((gr) =>
  gr.tiles.map(([value, name, fa, match, subs]) => ({
    id: `${gr.id}:${value}`, group: gr.id, name, fa, color: colorOf(`${gr.id}:${value}`), match, subs: subs || [],
  })),
);
export const TILE_BY_ID = new Map(TILES.map((t) => [t.id, t]));

// ---- Helpers over one song --------------------------------------------------

const MOOD_TAGS = new Set(["happy", "sad", "relaxed", "aggressive", "party"]);
const ANALYSIS_MIN = 0.6; // audio-model genre guesses below this are noise

/** Percentile lookup per analysis field, from all analysed songs' values. */
export function percentiles(rows, fields) {
  const sorted = {};
  for (const f of fields) sorted[f] = rows.map((r) => r[f]).filter(Number.isFinite).sort((a, b) => a - b);
  return (field, v) => {
    const arr = sorted[field];
    if (!arr?.length || !Number.isFinite(v)) return null;
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    return lo / arr.length;
  };
}

/** Language from title/artist script, then title words, then song-level tags. */
export function guessLang(s) {
  const text = `${s.title || ""} ${s.artist || ""}`;
  const tags = [...s.tags.entries()].filter(([, v]) => v.src === "lastfm" || v.src === "discogs").map(([k]) => k).join("|");
  if (/[가-힯]/.test(text)) return "ko";
  if (/[぀-ヿ]/.test(text)) return "ja";
  if (/[一-鿿]/.test(text)) return "zh";
  if (/[Ѐ-ӿ]/.test(text)) return "ru";
  if ((text.match(/[Ͱ-Ͽ]/g) || []).filter((c) => c !== "Λ").length >= 3) return "el";
  if (/[ऀ-ॿ਀-੿]/.test(text)) return "hi";
  if (/[؀-ۿ]/.test(text)) return "ar"; // Persian songs are caught before (s.fa)
  if (/[ğışİ]/.test(text)) return "tr";
  if (/[ãõ]/.test(text)) return "pt";
  if (/[ñ¿¡]/.test(text)) return "es";
  const t = (s.title || "").toLowerCase();
  const words = (re) => (t.match(re) || []).length;
  if (words(/\b(que|mi|amor|corazón|te quiero|el|los|las|yo|tu|con|por)\b/g) >= 2) return "es";
  if (words(/\b(je|tu|pas|mon|ma|est|c'est|moi|toi|les|des|une)\b/g) >= 2) return "fr";
  const english = words(/\b(the|you|love|me|my|i|i'm|don't|your|we|it|baby|night|heart|in|of|on|feat|to|and|is|all)\b/g) >= 1;
  if (/k-pop|korean/.test(tags)) return "ko";
  if (/j-pop|japanese|anime/.test(tags)) return "ja";
  if (/mandopop|cantopop|c-pop|chinese/.test(tags)) return "zh";
  if (/bollywood|filmi|hindi|punjabi|bhangra/.test(tags)) return "hi";
  if (/russian/.test(tags)) return "ru";
  if (english) return "en";
  if (/arabic|khaleeji|\braï\b|mahraganat/.test(tags)) return "ar";
  if (/turkish|türk|arabesk|anatolian/.test(tags)) return "tr";
  if (/\bmpb\b|sertanejo|funk carioca|forró|pagode|\bfado\b|portuguese|kizomba|brazil/.test(tags)) return "pt";
  if (/reggaeton|bachata|salsa|cumbia|corrido|regional mexican|flamenco|spanish|banda|dembow|urbano|latin/.test(tags)) return "es";
  if (/french|chanson|variété|rap français/.test(tags)) return "fr";
  if (/italian|canzone|cantautor/.test(tags)) return "it";
  if (/german|deutsch|schlager/.test(tags)) return "de";
  return null;
}

/** The helpers tiles match with. [pct](field, value) from [percentiles]. */
export function helpers(pct, now = Date.now()) {
  const thisYear = new Date(now).getUTCFullYear();
  const H = {
    tag(s, re, { strict = false, notTag = null } = {}) {
      let best = 0;
      for (const [k, v] of s.tags) {
        if (MOOD_TAGS.has(k) || k === notTag || !re.test(k)) continue;
        if (v.src === "analysis") {
          // The audio model's genre guess: only for songs nothing else tags.
          if (strict || s.fa || v.w < ANALYSIS_MIN || H.hasRealTags(s)) continue;
          best = Math.max(best, v.w);
        } else if (v.src === "artist") {
          if (!strict) best = Math.max(best, Math.min(0.8, v.w));
        } else if (v.src === "discogs") {
          // Discogs tags the release (a remix EP of a pop song says "house"):
          // a hint when Last.fm tags the song itself.
          best = Math.max(best, H.hasLastfm(s) ? 0.25 : 0.7);
        } else best = Math.max(best, v.w);
      }
      return best;
    },
    hasLastfm(s) {
      if (s.lf === undefined) {
        s.lf = false;
        for (const [k, v] of s.tags) if ((v.src === "lastfm" || v.src === "artist") && !MOOD_TAGS.has(k)) s.lf = true;
      }
      return s.lf;
    },
    hasRealTags(s) {
      if (s.real === undefined) {
        s.real = false;
        for (const [k, v] of s.tags) if (!MOOD_TAGS.has(k) && v.src !== "analysis") s.real = true;
      }
      return s.real;
    },
    mood(s, m) {
      const v = s.tags.get(m);
      return v && v.src !== "analysis" ? v.w : v && v.w >= 0.6 ? v.w * 0.8 : 0;
    },
    title: (s, re) => re.test(s.title || ""),
    seed: (s, key) => s.seeds?.has(key) ?? false,
    an: (s) => !!s.a,
    // No analysis: NaN, so every comparison with it is false.
    pct: (s, field) => (s.a ? (pct(field, s.a[field]) ?? NaN) : NaN),
    bpm: (s, lo, hi) => !!s.a && s.a.bpm >= lo && s.a.bpm <= hi,
    isNew: (s) => !!s.year && s.year >= thisYear - 1 && (s.createdAt ?? 0) >= now - 120 * 864e5,
    isLive: (s) => /\(live|\[live|live at|live from|live version|live in |- live\b|\blive\)|اجرای زنده|کنسرت/i.test(s.title || ""),
    isInstr: (s) => /instrumental|بی ?کلام|بیکلام/i.test(s.title || "") || (!!s.a && s.a.instrumental >= 0.93 && !/\(live|feat\.|ft\./i.test(s.title || "")),
    isFaRap: (s) => H.seed(s, "rap") || H.tag(s, RAP) >= 0.4,
    isFaTrad: (s) => H.seed(s, "sonati") || (s.fa && (H.tag(s, TRAD, { strict: true }) > 0 || /سنتی|آواز|sonati/i.test(s.title || ""))),
    lang(s) {
      if (s.lang === undefined) s.lang = guessLang(s);
      return s.lang;
    },
  };
  return H;
}

// ---- Build -------------------------------------------------------------------

/** One key per song across uploads: "black cats|jooneh khodet". */
export const songKey = (s) =>
  `${s.artist}|${s.title}`
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]|official|music video|lyric video|audio|video|hd|4k/g, "")
    .replace(/[^\p{L}\p{N}|]+/gu, "");

/**
 * Variety: an artist's 3rd song in a list moves down a little, the 4th more…
 * so one artist doesn't fill the top. [list] sorted by rank; re-sorted.
 */
export function spreadArtists(list) {
  const n = new Map();
  for (const m of list) {
    const a = String(m.s.artist || "").toLowerCase();
    const k = (n.get(a) || 0) + 1;
    n.set(a, k);
    if (k > 2) m.rank -= 0.6 * (k - 2);
  }
  list.sort((x, y) => y.rank - x.rank);
}

/** How much a song is played / known (any scale; only order matters). */
const popularity = (s) =>
  Math.log10(1 + (s.plays || 0)) * 0.8 + Math.log10(1 + (s.listeners || 0)) * 0.25 + (s.stored ? 0.3 : 0);

/**
 * Tiles from songs. [songs]: [{ id, title, artist, year, plays, listeners,
 * createdAt, stored, fa, tags: Map(tag -> {w, src}), a: analysis | null,
 * seeds: Set }]. Returns { builtAt, tiles: { id: { count, top, new, subs } } }.
 */
export function buildBrowse(songs, { now = Date.now(), pct = null } = {}) {
  const P = pct || percentiles(songs.filter((s) => s.a).map((s) => s.a), ANALYSIS_FIELDS);
  const H = helpers(P, now);
  const members = new Map(TILES.map((t) => [t.id, []]));
  for (const s of songs) {
    const pop = popularity(s);
    for (const t of TILES) {
      let fit = 0;
      try {
        fit = Number(t.match(s, H)) || 0;
      } catch {
        fit = 0;
      }
      if (fit >= 0.3) members.get(t.id).push({ s, rank: fit * 2 + pop * 0.7 });
    }
  }
  const tiles = {};
  for (const t of TILES) {
    const seen = new Set();
    const list = members
      .get(t.id)
      .sort((x, y) => y.rank - x.rank)
      .filter((m) => {
        const k = songKey(m.s);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    if (list.length < MIN_TILE) continue;
    spreadArtists(list);
    const newest = [...list]
      .filter((m) => m.s.year)
      .sort((x, y) => y.s.year - x.s.year || (y.s.createdAt ?? 0) - (x.s.createdAt ?? 0) || y.rank - x.rank);
    const subs = {};
    for (const sb of t.subs) {
      const inSub = list.filter((m) => H.tag(m.s, sb.re) > 0);
      if (inSub.length >= MIN_SUB) subs[sb.id] = { name: sb.name, count: inSub.length, top: inSub.slice(0, KEEP_SUB).map((m) => m.s.id) };
    }
    tiles[t.id] = {
      count: list.length,
      top: list.slice(0, KEEP_TOP).map((m) => m.s.id),
      new: newest.slice(0, KEEP_NEW).map((m) => m.s.id),
      subs,
    };
  }
  return { builtAt: now, tiles };
}

export const ANALYSIS_FIELDS = ["energy", "danceability", "acoustic", "electronic", "instrumental", "valence", "relaxed"];

/** Persian-specific letters (پ چ ژ گ): Arabic script that is Persian. */
export const PERSIAN_LETTERS = /[پچژگ]/;

/**
 * The groups for the app, Persian first for Persian listeners. Only tiles
 * with songs; each { id, name, fa, color, count, art: [videoId…] }.
 * The first art is the tile's picture: no two tiles share one while a tile
 * still has a top song of its own to show.
 */
export function browseGroups(built, { persian = false } = {}) {
  const order = persian
    ? ["persian", "mood", "activity", "genre", "lang", "era", "style"]
    : ["mood", "activity", "genre", "persian", "lang", "era", "style"];
  const out = [];
  const shown = new Set();
  const artOf = (top) => {
    const own = top.find((id) => !shown.has(id)) ?? top[0];
    shown.add(own);
    return [own, ...top.filter((id) => id !== own)].slice(0, 3);
  };
  for (const gid of order) {
    const gr = GROUPS.find((x) => x.id === gid);
    const tiles = TILES.filter((t) => t.group === gid && built?.tiles?.[t.id]).map((t) => ({
      id: t.id, name: t.name, fa: t.fa, color: t.color, count: built.tiles[t.id].count, art: artOf(built.tiles[t.id].top),
    }));
    if (tiles.length) out.push({ id: gid, label: gr.label, fa: gr.fa, tiles });
  }
  return out;
}

/** One tile's page of song ids: [sort] top | new; [sub] a sub-chip id. */
export function tileSongs(built, id, { sort = "top", sub = null, offset = 0, limit = 50 } = {}) {
  const t = TILE_BY_ID.get(id);
  const b = built?.tiles?.[id];
  if (!t || !b) return null;
  const subB = sub ? b.subs[sub] : null;
  const ids = subB ? subB.top : sort === "new" ? b.new : b.top;
  return {
    tile: { id, name: t.name, fa: t.fa, color: t.color, count: subB ? subB.count : b.count, group: t.group },
    subs: Object.entries(b.subs).map(([sid, v]) => ({ id: sid, name: v.name, count: v.count })),
    total: ids.length,
    ids: ids.slice(offset, offset + limit),
  };
}
