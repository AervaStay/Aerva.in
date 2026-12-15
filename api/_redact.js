// /api/_redact.js — taking contact details out of messages. Not an endpoint.
//
// Used for every message a guest or host types (guest-profile.js, mode
// 'send') and for every template Aerva sends on the host's behalf
// (_template-scheduling.js). What is stored and shown is decided here, on
// the server — never trust a filter in the page.
//
// A phone number is found however it is written:
//   • digits in any spacing or punctuation:  98765 43210, 98-765-432-10
//   • digits split by a word glued between them:  91infinity907207
//   • digits split by letters or emoji:  9a8b7c6d5e..., 9🙂8🙂7...
//   • any digit script: Devanagari ९८७, Bengali, Tamil, Arabic-Indic,
//     fullwidth ９８, maths 𝟗𝟖, circled ⑨, keycap 9️⃣, 🔟
//   • number words, English and Hindi (Latin and Devanagari):
//     "nine eight seven", "nineeightseven", "n i n e", "nau aath saat",
//     "नौ आठ सात", mixed with digits: "9 eight 7 six"
//   • lookalike letters glued to digits: 98765432lO
//   • invisible characters slipped between digits (zero-width spaces)
//   • a number split over several messages: see splitNumberCheck, used by
//     guest-profile.js with the sender's recent messages.
// Seven or more digits written together is a number. Ten or more digits
// anywhere in one message (apart from dates, times, prices and a PIN code)
// is treated as a number spread out, and every digit is removed.
//
// Emails, UPI IDs, and Instagram/Facebook/WhatsApp/Telegram/Snapchat
// mentions and links are removed too.
//
// Honest limit: this is pattern-based. It closes every trick above, but a
// person determined enough can still describe a number in ways no filter
// recognises (a riddle, a picture sent elsewhere). Anything shown in
// Admin that slipped through is worth adding here.

// ---------------------------------------------------------------- words

// Digits each word stands for. strong: counted anywhere. ambiguous: an
// ordinary word too, counted only right next to other digits.
const STRONG_WORDS = {
  zero: 1, one: 1, two: 1, three: 1, four: 1, five: 1, six: 1, seven: 1, eight: 1, nine: 1,
  ten: 2, eleven: 2, twelve: 2, thirteen: 2, fourteen: 2, fifteen: 2, sixteen: 2, seventeen: 2, eighteen: 2, nineteen: 2,
  twenty: 1, thirty: 1, forty: 1, fourty: 1, fifty: 1, sixty: 1, seventy: 1, eighty: 1, ninety: 1,
  // Hindi (Latin letters)
  shunya: 1, shoonya: 1, sunya: 1, shuniya: 1, chaar: 1, paanch: 1, panch: 1, chhe: 1, chhah: 1, chheh: 1, chah: 1,
  saat: 1, aath: 1, aat: 1, nau: 1, naw: 1, das: 2,
  // Hindi (Devanagari)
  'शून्य': 1, 'शुन्य': 1, 'एक': 1, 'दो': 1, 'तीन': 1, 'चार': 1, 'पांच': 1, 'पाँच': 1, 'छह': 1, 'छः': 1, 'छे': 1, 'छै': 1,
  'सात': 1, 'आठ': 1, 'नौ': 1, 'नो': 1, 'दस': 2,
  // Every Indian language a guest or host may write in (owner, 16 Dec 2026:
  // "when I input numbers in local language in text, it is getting sent to
  // host like ek do teen etc. or in other language"). Native script first,
  // then the Latin spellings that are not also ordinary words.
  // Marathi
  'दोन': 1, 'पाच': 1, 'सहा': 1, 'नऊ': 1, 'दहा': 2,
  // Gujarati
  'શૂન્ય': 1, 'શુન્ય': 1, 'એક': 1, 'બે': 1, 'ત્રણ': 1, 'ચાર': 1, 'પાંચ': 1, 'છ': 1, 'સાત': 1, 'આઠ': 1, 'નવ': 1, 'દસ': 2,
  // Punjabi (Gurmukhi)
  'ਸਿਫ਼ਰ': 1, 'ਸਿਫਰ': 1, 'ਇੱਕ': 1, 'ਇਕ': 1, 'ਦੋ': 1, 'ਤਿੰਨ': 1, 'ਚਾਰ': 1, 'ਪੰਜ': 1, 'ਛੇ': 1, 'ਸੱਤ': 1, 'ਅੱਠ': 1, 'ਨੌਂ': 1, 'ਨੌ': 1, 'ਦਸ': 2,
  // Bengali
  'শূন্য': 1, 'শুন্য': 1, 'এক': 1, 'দুই': 1, 'তিন': 1, 'চার': 1, 'পাঁচ': 1, 'পাচ': 1, 'ছয়': 1, 'ছয়': 1, 'ছয়': 1, 'সাত': 1, 'আট': 1, 'নয়': 1, 'নয়': 1, 'দশ': 2,
  // Odia
  'ଶୂନ': 1, 'ଶୂନ୍': 1, 'ଏକ': 1, 'ଦୁଇ': 1, 'ତିନି': 1, 'ଚାରି': 1, 'ପାଞ୍ଚ': 1, 'ଛଅ': 1, 'ସାତ': 1, 'ଆଠ': 1, 'ନଅ': 1, 'ଦଶ': 2,
  // Tamil
  'பூஜ்ஜியம்': 1, 'பூஜ்யம்': 1, 'சுழியம்': 1, 'சைபர்': 1, 'ஒன்று': 1, 'ஒண்ணு': 1, 'இரண்டு': 1, 'ரெண்டு': 1, 'மூன்று': 1, 'மூணு': 1,
  'நான்கு': 1, 'நாலு': 1, 'ஐந்து': 1, 'அஞ்சு': 1, 'ஆறு': 1, 'ஏழு': 1, 'எட்டு': 1, 'ஒன்பது': 1, 'பத்து': 2,
  // Telugu
  'సున్నా': 1, 'సున్న': 1, 'ఒకటి': 1, 'రెండు': 1, 'మూడు': 1, 'నాలుగు': 1, 'ఐదు': 1, 'అయిదు': 1, 'ఆరు': 1, 'ఏడు': 1, 'ఎనిమిది': 1, 'తొమ్మిది': 1, 'పది': 2,
  // Kannada
  'ಸೊನ್ನೆ': 1, 'ಶೂನ್ಯ': 1, 'ಒಂದು': 1, 'ಎರಡು': 1, 'ಮೂರು': 1, 'ನಾಲ್ಕು': 1, 'ಐದು': 1, 'ಆರು': 1, 'ಏಳು': 1, 'ಎಂಟು': 1, 'ಒಂಬತ್ತು': 1, 'ಹತ್ತು': 2,
  // Malayalam
  'പൂജ്യം': 1, 'ഒന്ന്': 1, 'രണ്ട്': 1, 'മൂന്ന്': 1, 'നാല്': 1, 'അഞ്ച്': 1, 'ആറ്': 1, 'ഏഴ്': 1, 'എട്ട്': 1, 'ഒമ്പത്': 1, 'ഒൻപത്': 1, 'പത്ത്': 2,
  // Urdu
  'صفر': 1, 'ایک': 1, 'دو': 1, 'تین': 1, 'چار': 1, 'پانچ': 1, 'چھ': 1, 'چھے': 1, 'سات': 1, 'آٹھ': 1, 'نو': 1, 'دس': 2,
  // Latin spellings
  shunno: 1, sifar: 1, ikk: 1, tinn: 1, punj: 1, panj: 1, satt: 1, athh: 1, chhoy: 1, shunyo: 1, poojyam: 1, pujyam: 1, poojiyam: 1, sunyam: 1, sunna: 1, sonne: 1, onnu: 1, ondru: 1, onru: 1, ondu: 1, irandu: 1, rendu: 1, randu: 1, moonu: 1, moondru: 1, munu: 1, moodu: 1, mooru: 1, moonnu: 1, naalu: 1, nalu: 1, naangu: 1, nangu: 1, naalugu: 1, nalugu: 1, naalku: 1, naalgu: 1, anju: 1, anchu: 1, aindhu: 1, aindu: 1, aidu: 1, aaru: 1, ezhu: 1, yezhu: 1, ettu: 1, entu: 1, enimidi: 1, onbadhu: 1, onbathu: 1, onpathu: 1, ombathu: 1, ombattu: 1, ombodu: 1, tommidi: 1, thommidi: 1, okati: 1, eradu: 1, hattu: 2, pathu: 2
};
const AMBIGUOUS_WORDS = {
  o: 1, oh: 1, zer0: 1, won: 1, to: 1, too: 1, tu: 1, for: 1, fore: 1, ate: 1, nein: 1, fiv: 1, sevn: 1, nyn: 1,
  ek: 1, do: 1, teen: 1, tin: 1, char: 1, che: 1, cheh: 1, sat: 1, ath: 1, no: 1,
  // other Indian languages, Latin letters, that are ordinary words too
  don: 1, pach: 1, saha: 1, nav: 1, be: 1, tran: 1, chha: 1, dui: 1, noy: 1, choy: 1, ik: 1, att: 1, naun: 1,
  edu: 1, elu: 1, padi: 2, dosh: 2, dus: 2, dahaa: 2, daha: 2,
  double: 1, triple: 2
};
// Hindi and Punjabi numbers from 11 to 99, and hundred / thousand / lakh
// (owner, 16 Dec 2026, a guest's "chiyasi hazaar unees aath sau
// nineiyave"). In the Indian scripts they are counted anywhere, two digits
// each. In Latin letters they are spelt every which way and several are
// ordinary words too (bees, tees, sath), so they count only in a row of
// number words or beside one — matched after a loose spelling fold, with a
// fallback on the endings of the nineties, eighties, seventies and forties.
const TWO_DIGIT_NATIVE = 'ग्यारह बारह तेरह चौदह पंद्रह पन्द्रह सोलह सत्रह अठारह उन्नीस बीस इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस इकतालीस बयालीस तैंतालीस चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उन्यासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे छियानवे सत्तानवे अट्ठानवे निन्यानवे ਗਿਆਰਾਂ ਬਾਰਾਂ ਤੇਰਾਂ ਚੌਦਾਂ ਪੰਦਰਾਂ ਸੋਲਾਂ ਸਤਾਰਾਂ ਅਠਾਰਾਂ ਉੱਨੀ ਵੀਹ ਇੱਕੀ ਬਾਈ ਤੇਈ ਚੌਵੀ ਪੱਚੀ ਛੱਬੀ ਸਤਾਈ ਅਠਾਈ ਉਨੱਤੀ ਤੀਹ ਇਕੱਤੀ ਬੱਤੀ ਤੇਤੀ ਚੌਂਤੀ ਪੈਂਤੀ ਛੱਤੀ ਸੈਂਤੀ ਅਠੱਤੀ ਉਨਤਾਲੀ ਚਾਲੀ ਇਕਤਾਲੀ ਬਤਾਲੀ ਤਰਤਾਲੀ ਚੁਤਾਲੀ ਪੰਜਤਾਲੀ ਛਿਆਲੀ ਸੰਤਾਲੀ ਅਠਤਾਲੀ ਉਨੰਜਾ ਪੰਜਾਹ ਇਕਵੰਜਾ ਬਵੰਜਾ ਤਰਵੰਜਾ ਚਰਵੰਜਾ ਪਚਵੰਜਾ ਛਪੰਜਾ ਸਤਵੰਜਾ ਅਠਵੰਜਾ ਉਨਾਹਠ ਸੱਠ ਇਕਾਹਠ ਬਾਹਠ ਤਰੇਹਠ ਚੌਂਹਠ ਪੈਂਹਠ ਛਿਆਹਠ ਸਤਾਹਠ ਅਠਾਹਠ ਉਨੱਤਰ ਸੱਤਰ ਬਹੱਤਰ ਤਿਹੱਤਰ ਚੁਹੱਤਰ ਪਚੱਤਰ ਛਿਹੱਤਰ ਸਤੱਤਰ ਅਠੱਤਰ ਉਨਾਸੀ ਅੱਸੀ ਇਕਾਸੀ ਬਿਆਸੀ ਤਿਰਾਸੀ ਚੁਰਾਸੀ ਪਚਾਸੀ ਛਿਆਸੀ ਸਤਾਸੀ ਅਠਾਸੀ ਉਨਾਨਵੇਂ ਨੱਬੇ ਇਕਾਨਵੇਂ ਬਾਨਵੇਂ ਤਿਰਾਨਵੇਂ ਚੁਰਾਨਵੇਂ ਪਚਾਨਵੇਂ ਛਿਆਨਵੇਂ ਸਤਾਨਵੇਂ ਅਠਾਨਵੇਂ ਨੜਿੰਨਵੇਂ'.split(' ');
for (const w of TWO_DIGIT_NATIVE) STRONG_WORDS[w] = 2;
for (const w of 'हज़ार हजार सौ लाख करोड़ करोड ਹਜ਼ਾਰ ਹਜਾਰ ਸੌ ਲੱਖ ਕਰੋੜ'.split(' ')) AMBIGUOUS_WORDS[w] = 0;
function foldSpelling(w) {
  return w.toLowerCase().replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/w/g, 'v').replace(/z/g, 'j').replace(/(.)\1+/g, '$1')
    .replace(/([bcdgjkpst])h/g, '$1').replace(/h$/, '').replace(/ai|ei/g, 'e').replace(/au|ou/g, 'o');
}
const FOLDED = {};
for (const w of 'gyarah barah terah chaudah pandrah solah satrah atharah unnis bees ikkis baais teis chaubis pachchis chhabbis sattais atthais untis tees ikattis battis taintis chauntis paintis chhattis saintis adtis untalis chalis iktalis bayalis taitalis chavalis paintalis chhiyalis saintalis adtalis unchas pachas ikyavan bavan tirpan chauvan pachpan chhappan sattavan atthavan unsath saath iksath basath tirsath chausath painsath chhiyasath sadsath adsath unhattar sattar ikhattar bahattar tihattar chauhattar pachhattar chhihattar satattar athhattar unasi assi ikyasi bayasi tirasi chaurasi pachasi chhiyasi sattasi athasi navasi nabbe ikyanve banve tiranve chauranve pachanve chhiyanve sattanve atthanve ninyanve ninyaanve ninanve gyaran baran teran chaudan pandran solan sataran atharan unni vih ikki bai tei chovi chauvi pachi pachchi chhabi satai athai unatti tih ikatti batti tetti chauti painti chhatti saiti artti unatali chali iktali bitali tartali chutali pantali chhitali santali artali unanja panjah ikvanja bavanja tarvanja chuvanja pachvanja chhapanja satvanja athvanja unahath sath ikahath basath trehath chaunhath painhath chhiyahath satahath athahath unhatar sattar ikhattar bahattar tihattar chuhattar pachhattar chhihattar satattar athattar unasi assi ikasi biasi tirasi churasi pachasi chhiasi satasi athasi unanve nabbe ikinve baanve tiranve churanve pachanve chhianve satanve athanve narinve'.split(' ')) FOLDED[foldSpelling(w)] = 2;
for (const w of 'hazar hazaar hajar hajaar sau sao lakh lakhs lac lacs crore crores karod karor thousand hundred'.split(' ')) FOLDED[foldSpelling(w)] = 0;
const TENS_ENDINGS = /(?:[nyi]a+n?v+e+y?|n+a+v+e+|a+n+b+e+|y+a+s+i+|a+s+s+i+|h+a+t+t?a+r+|t?a+l+i+s+)$/;
function looseNumberWord(w) {
  if (!/^[a-z]{3,14}$/.test(w)) return undefined;
  const f = foldSpelling(w);
  if (FOLDED[f] !== undefined) return FOLDED[f];
  if (w.length >= 5 && TENS_ENDINGS.test(w)) return 2;
  return undefined;
}

// Keys are matched after NFC (ਫ਼, ড়, য় and the like change shape under it).
for (const T of [STRONG_WORDS, AMBIGUOUS_WORDS]) for (const k of Object.keys(T)) { const n = k.normalize('NFC').toLowerCase(); if (n !== k) { if (T[n] === undefined) T[n] = T[k]; delete T[k]; } }
// Letters that pass for digits when glued to digits: 98765432lO.
const LOOKALIKE = { o: 1, O: 1, l: 1, I: 1, i: 1, '|': 1, z: 1, Z: 1, s: 1, S: 1, b: 1, B: 1, g: 1, q: 1 };

// "nineeightseven" → three words; null when it isn't all number words.
function segmentNumberWords(word) {
  if (word.length < 6 || word.length > 80 || !/^[a-z]+$/.test(word)) return null;
  const keys = Object.keys(STRONG_WORDS).filter(k => /^[a-z]+$/.test(k));
  const best = new Array(word.length + 1).fill(null);
  best[0] = { parts: 0, digits: 0 };
  for (let i = 0; i < word.length; i++) {
    if (!best[i]) continue;
    for (const k of keys) {
      if (word.startsWith(k, i)) {
        const next = { parts: best[i].parts + 1, digits: best[i].digits + STRONG_WORDS[k] };
        if (!best[i + k.length] || best[i + k.length].digits < next.digits) best[i + k.length] = next;
      }
    }
  }
  const end = best[word.length];
  return end && end.parts >= 2 ? end.digits : null;
}

// ---------------------------------------------------------------- characters

// Zero values of the decimal digit blocks NFKC does not turn into 0-9.
const DIGIT_BASES = [0x660, 0x6F0, 0x7C0, 0x966, 0x9E6, 0xA66, 0xAE6, 0xB66, 0xBE6, 0xC66, 0xCE6, 0xD66, 0xDE6,
  0xE50, 0xED0, 0xF20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80, 0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50,
  0xA620, 0xA8D0, 0xA900, 0xA9D0, 0xA9F0, 0xAA50, 0xABF0, 0xFF10];
// How many digits one character stands for (0 if none).
function digitsInChar(ch) {
  if (ch >= '0' && ch <= '9') return 1;
  const cp = ch.codePointAt(0);
  if (cp === 0x1F51F) return 2;                         // 🔟
  for (const b of DIGIT_BASES) if (cp >= b && cp < b + 10) return 1;
  if (cp < 0x80) return 0;
  const n = ch.normalize('NFKC');
  if (n !== ch && /^[\s().]*\d{1,2}[\s().]*$/.test(n)) return (n.match(/\d/g) || []).length;   // ⑨ ⑩ ¹ 𝟗 ９ ⒐
  return 0;
}
const TRANSPARENT = /[\p{Mn}\p{Me}\p{Cf}\uFE0E\uFE0F]/u;          // zero-width, combining, keycap ⃣, variation selectors
const stripTransparent = (s) => s.replace(new RegExp(TRANSPARENT.source, 'gu'), '');
// Only the invisible ones: a word keeps its vowel signs (पांच, तीन).
const stripInvisible = (s) => s.replace(/[\p{Cf}\uFE0E\uFE0F]/gu, '');

// ---------------------------------------------------------------- dates, times, prices

// Spans that are numbers but not phone numbers. They hold no digits for
// the checks below, and a number cannot be joined across them.
function safeSpans(text) {
  const spans = [];
  const add = (re) => { for (const m of text.matchAll(re)) spans.push([m.index, m.index + m[0].length]); };
  add(/(?<![\d\p{L}])(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])(?:\/(?:(?:19|20)\d{2}|\d{2}))?(?![\d\p{L}\/])/gu);   // 12/10, 12/10/2026
  add(/(?<![\d\p{L}])(?:0?[1-9]|[12]\d|3[01])[.\-](?:0?[1-9]|1[0-2])[.\-](?:(?:19|20)\d{2}|\d{2})(?![\d\p{L}])/gu);          // 12-10-2026 (a year needed: "7-2" is not a date)
  add(/(?<![\d\p{L}])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d\p{L}])/gu);                              // 2026-10-12
  add(/(?<![\d\p{L}])(?:[01]?\d|2[0-3])[:.][0-5]\d(?:\s*(?:[ap]\.?\s?m\b\.?|hrs?))?(?![\d\p{L}])/giu);                                  // 11:30, 9.45 pm
  add(/(?<![\d\p{L}])(?:1[0-2]|0?[1-9])\s*(?:[ap]\.?\s?m\b\.?)(?![\p{L}])/giu);  // 9 am, 7 P.M                                                          // 9 am
  add(/(?:₹|\brs\.?|\binr)\s*\d{1,3}(?:,\d{2,3}){0,2}(?:\.\d{1,2})?(?![\d,])/giu);                                           // ₹12,500
  add(/(?<![\d,])\d{1,3}(?:,\d{2,3}){0,2}(?:\.\d{1,2})?\s*(?:₹|rs\.?|rupees|inr|\/-)(?![\p{L}])/giu);                         // 12,500 rs
  add(/(?<![\d\p{L}])(?:[1-9]\d?)(?:st|nd|rd|th)(?![\p{L}])/giu);                                                            // 21st
  // A PIN code written as an address: "pincode 411001", ", Pune 411001".
  add(/(?:\b(?:pin|pincode|pin code|postal code|zip)\s*[:\-]?\s*|,\s*\p{L}+(?:\s\p{L}+)?\s+)[1-9]\d{5}(?=\s*(?:[.,;\n]|$))/giu);
  return spans;
}
const inSpans = (spans, a, b) => spans.some(([s, e]) => a < e && b > s);

// ---------------------------------------------------------------- finding digits

// Every place in the text that stands for digits: [{ start, end, digits, strong }].
function findUnits(text, safe) {
  const units = [];
  // 1. digit characters, in any script
  let i = 0;
  for (const ch of text) {
    const d = digitsInChar(ch);
    if (d && !inSpans(safe, i, i + ch.length)) units.push({ start: i, end: i + ch.length, digits: d, strong: true });
    i += ch.length;
  }
  // 2. words (letters with their marks, so Devanagari words stay whole)
  for (const m of text.matchAll(/[\p{L}\p{M}]+/gu)) {
    const start = m.index, end = start + m[0].length;
    if (inSpans(safe, start, end)) continue;
    const raw = stripInvisible(m[0]);
    const w = raw.normalize('NFC').toLowerCase();
    if (STRONG_WORDS[w] !== undefined) { units.push({ start, end, digits: STRONG_WORDS[w], strong: true }); continue; }
    if (AMBIGUOUS_WORDS[w] !== undefined) { units.push({ start, end, digits: AMBIGUOUS_WORDS[w], strong: false }); continue; }
    const seg = segmentNumberWords(w);
    if (seg) { units.push({ start, end, digits: seg, strong: true }); continue; }
    const loose = looseNumberWord(w);
    if (loose !== undefined) { units.push({ start, end, digits: loose, strong: false }); continue; }
    if (raw.length <= 3 && [...raw].every(c => LOOKALIKE[c])) {
      const before = stripTransparent(text.slice(Math.max(0, start - 3), start)).slice(-1);
      const after = stripTransparent(text.slice(end, end + 3)).slice(0, 1);
      if ((before && digitsInChar(before)) || (after && digitsInChar(after))) units.push({ start, end, digits: raw.length, strong: true });
    }
  }
  // 3. spelled out a letter at a time: "n i n e", "n.i.n.e"
  for (const m of text.matchAll(/(?<![\p{L}])\p{L}(?:[\s.\-_*]{1,2}\p{L}){2,}(?![\p{L}])/gu)) {
    const letters = m[0].replace(/[^\p{L}]/gu, '').toLowerCase();
    const d = STRONG_WORDS[letters] || segmentNumberWords(letters);
    if (d && !inSpans(safe, m.index, m.index + m[0].length)) units.push({ start: m.index, end: m.index + m[0].length, digits: d, strong: true, spelled: true });
  }
  units.sort((a, b) => a.start - b.start || b.end - a.end);
  // a spelled-out run replaces the single letters inside it
  const out = [];
  for (const u of units) {
    const last = out[out.length - 1];
    if (last && u.start < last.end) continue;
    out.push(u);
  }
  return out;
}

// Can a number continue across the text between two digit places?
function joins(text, a, b, safe) {
  if (inSpans(safe, a.end, b.start)) return false;
  const gap = stripTransparent(text.slice(a.end, b.start));
  if (!gap) return true;                                         // glued: 9​8, 9️⃣8️⃣
  if (/[-]/.test(gap)) return false;                  // a protected link
  if (!/[\p{L}\p{N}]/u.test(gap)) {                               // spaces, punctuation, emoji
    return gap.replace(/\s+/g, ' ').length <= 6 && (gap.match(/\n/g) || []).length <= 2;
  }
  // one word glued between digits, no spaces: 91infinity907207
  return /^\p{L}{1,15}$/u.test(gap);
}

// The digit places that count, joined into numbers: [{ units, digits }].
function findNumbers(text, safe) {
  const units = findUnits(text, safe);
  // Ambiguous words count only beside a counted neighbour.
  const counted = units.map(u => u.strong);
  // A row of number words that are ordinary words too, with nothing else
  // between them, is still a number: "ek do teen char paanch chhe saat"
  // (owner, 16 Dec 2026). Seven digits or more, at least three different
  // words, so "no no no" or "do do" stays.
  for (let k = 0; k < units.length;) {
    let j = k;
    while (j + 1 < units.length && joins(text, units[j], units[j + 1], safe)) j++;
    const run = units.slice(k, j + 1);
    const digits = run.reduce((t, u) => t + u.digits, 0);
    const words = new Set(run.map(u => text.slice(u.start, u.end).toLowerCase()));
    if (digits >= 7 && words.size >= 3) for (let x = k; x <= j; x++) counted[x] = true;
    k = j + 1;
  }
  let changed = true;
  while (changed) {
    changed = false;
    units.forEach((u, k) => {
      if (counted[k]) return;
      const prev = k > 0 && counted[k - 1] && joins(text, units[k - 1], u, safe);
      const next = k < units.length - 1 && counted[k + 1] && joins(text, u, units[k + 1], safe);
      if (prev || next) { counted[k] = true; changed = true; }
    });
  }
  const live = units.filter((u, k) => counted[k]);
  const groups = [];
  for (const u of live) {
    const g = groups[groups.length - 1];
    if (g && joins(text, g.units[g.units.length - 1], u, safe)) { g.units.push(u); g.digits += u.digits; }
    else groups.push({ units: [u], digits: u.digits });
  }
  return groups;
}

// ---------------------------------------------------------------- links

const SOCIAL_URL_PATTERN = /(instagram\.com|facebook\.com|fb\.com|fb\.me|wa\.me|whatsapp\.com|t\.me|telegram\.me|snapchat\.com)/i;

// Aerva's own Blob store, when it can be told from the upload token
// (vercel_blob_rw_<storeId>_<secret>; the store serves from
// <storeid>.public.blob.vercel-storage.com). Without the token any Blob
// store is accepted — still only a photo link, never free text.
function blobHostPattern() {
  const m = String(process.env.BLOB_READ_WRITE_TOKEN || '').match(/^vercel_blob_rw_([A-Za-z0-9]+)_/);
  const store = m ? m[1].toLowerCase().replace(/[^a-z0-9]/g, '') : '[a-z0-9]+';
  return new RegExp(`^https://${store}\\.public\\.blob\\.vercel-storage\\.com/[A-Za-z0-9._~%/-]+(\\?[A-Za-z0-9=&._-]*)?$`, 'i');
}
// A map link to a latitude/longitude (what @maplink produces from a
// listing's position) — digits, but not a phone number.
const MAP_LATLNG_URL = /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=-?\d{1,3}\.\d+,-?\d{1,3}\.\d+$/;

// Only these links are set aside untouched; every other link is checked
// like any other text. They are set aside at all because a photo's file
// name is full of digit runs and would otherwise be turned into a dead link.
function isProtectedUrl(url) {
  return blobHostPattern().test(url) || MAP_LATLNG_URL.test(url);
}
// Aerva's own pages (a listing, a search): the only links anyone may share,
// before a booking, during it and after it.
const AERVA_URL = /^(?:https?:\/\/)?(?:www\.|uat\.)?aerva\.in(?:[\/?#][^\s<>"']*)?$/i;
function isAervaLink(url) { return AERVA_URL.test(String(url || '')); }
// A web address written without http(s)://: www.x.com, x.com/abc, bit.ly/abc.
const BARE_LINK = /(?<![@\w.\-\uE000-\uF8FF])(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|in|net|org|co|io|me|ly|app|link|page|site|xyz|info|biz|us|uk|ai|gl|gg|to|tv|online|store|shop|club|live)\b(?:\/[^\s<>"']*)?/gi;
// Trailing punctuation after a link belongs to the sentence.
const splitTail = (u) => { const t = u.match(/[.,!?;:)]+$/); return t ? [u.slice(0, -t[0].length), t[0]] : [u, '']; };

// ---------------------------------------------------------------- removing

const NUMBER_REMOVED = '[number removed]';

function replaceSpans(text, spans, label) {
  let out = '', at = 0;
  for (const [s, e] of spans.sort((x, y) => x[0] - y[0])) {
    if (s < at) continue;
    out += text.slice(at, s) + label;
    at = e;
  }
  return out + text.slice(at);
}
const collapse = (t) => t.replace(/(\[number removed\][\s,.\-]*){2,}/g, NUMBER_REMOVED + ' ').replace(/\[number removed\] $/, NUMBER_REMOVED);

// Links, emails, UPI IDs and social handles out; protected links parked
// as private-use placeholders. Returns { text, urls, redacted }.
function removeLinksAndHandles(input) {
  let text = String(input == null ? '' : input);
  let redacted = false;
  const urls = [];
  const park = (u) => { urls.push(u); return '\uE000' + String.fromCharCode(0xE100 + urls.length - 1) + '\uE001'; };
  text = text.replace(/https?:\/\/[^\s<>"']+/gi, (match) => {
    if (SOCIAL_URL_PATTERN.test(match)) { redacted = true; return '[contact info removed]'; }
    // Aerva's own links stay; a photo or map link the app made stays; any
    // other website is removed.
    const [u, tail] = splitTail(match);
    if (isAervaLink(u)) return park(u) + tail;
    if (isProtectedUrl(match)) return park(match);
    redacted = true; return '[contact info removed]' + tail;
  });
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, () => { redacted = true; return '[email removed]'; });
  // Spelled out: ravi (at) gmail (dot) com, ravi at gmail dot com
  text = text.replace(/[a-zA-Z0-9._%+-]+\s*(?:\(at\)|\[at\]|\sat\s)\s*[a-zA-Z0-9-]+\s*(?:\(dot\)|\[dot\]|\sdot\s)\s*[a-zA-Z]{2,}/gi, () => { redacted = true; return '[email removed]'; });
  // UPI IDs: name@okicici, 98xxxx@ybl
  text = text.replace(/[a-zA-Z0-9._-]{2,}@(?:ok[a-z]+|ybl|ibl|axl|apl|upi|paytm|ptyes|ptaxis|pthdfc|ptsbi|yapl|ikwik|jupiteraxis|fbl|waicici|wahdfcbank|wasbi|waaxis|kotak|icici|hdfcbank|sbi|axisbank|pingpay|freecharge)\b/gi, () => { redacted = true; return '[contact info removed]'; });
  text = text.replace(/\b(instagram|insta|ig|facebook|fb|whatsapp|whats app|watsapp|whatsap|telegram|snapchat)\b\s*(?:id|handle|no\.?|number)?\s*[:@\-]?\s*@?([a-zA-Z][a-zA-Z0-9._]{2,})/gi, (m, _w, h) => {
    if (COMMON_WORDS.has(h.toLowerCase()) && !/[._@]/.test(m.slice(_w.length))) return m;   // "telegram tomorrow", "facebook group"
    // "whatsapp later", "insta stories": no marker (: @ - id handle) and an ordinary-looking word.
    if (!/[:@\-]|\b(id|handle)\b/i.test(m.slice(_w.length, m.length - h.length)) && !looksLikeHandle(h) && h.length < 8 && /^[a-z]+$/i.test(h) && ORDINARY.has(h.toLowerCase())) return m;
    redacted = true; return '[contact info removed]';
  });
  text = text.replace(/\b(instagram\.com|facebook\.com|fb\.com|wa\.me|t\.me)\/[a-zA-Z0-9._]+/gi, () => { redacted = true; return '[contact info removed]'; });
  text = text.replace(BARE_LINK, (m) => {
    const [u, tail] = splitTail(m);
    if (isAervaLink(u)) return park(u) + tail;
    redacted = true; return '[contact info removed]' + tail;
  });
  // An email or messaging account named without its "@domain": "send gmail
  // to me at tanishoswal", "my mail id is ravi.k", "tanishoswal on gmail",
  // "telegram: ravi_k". Once the message names a provider or account kind,
  // any handle-like word after at / @ / : / is / id / on / - / dash, or the
  // word right before the provider, goes.
  if (ACCOUNT_WORDS.test(text)) {
    const handle = '[a-zA-Z][a-zA-Z0-9._-]{3,}[a-zA-Z0-9]';
    const lead = '(?:\\bat\\b|@|:|\\bis\\b|\\bid\\b|\\bon\\b|\\bdash\\b|-|\\bunderscore\\b|_)';
    text = text.replace(new RegExp(`(${lead}\\s*)(${handle})`, 'gi'), (m, l, h) => {
      if (COMMON_WORDS.has(h.toLowerCase()) || ACCOUNT_WORDS.test(h)) return m;
      // After a word (at / is / on / id / dash), only something handle-shaped
      // goes; after a symbol (: @ - _) anything does.
      if (/[a-z]\s*$/i.test(l) && !looksLikeHandle(h)) return m;
      redacted = true; return l + '[contact info removed]';
    });
    // "gmail tanishoswal", "insta ravi_k": the word right after the provider.
    text = text.replace(new RegExp(`(${ACCOUNT_WORDS.source}\\s+(?:id\\s+|handle\\s+|account\\s+)?)(${handle})`, 'gi'), (m, l, _w, h) => {
      if (COMMON_WORDS.has(h.toLowerCase()) || ACCOUNT_WORDS.test(h)) return m;
      // "whatsapp later", "insta stories": an ordinary word, unless "id" / "handle" / "account" was said.
      if (!/\b(id|handle|account)\s+$/i.test(l) && (ORDINARY.has(h.toLowerCase()) || !looksLikeHandle(h) && /(s|ed|ing|er|ly)$/i.test(h))) return m;
      redacted = true; return l + '[contact info removed]';
    });
    // "send g-mail to tanishoswal", "e-mail me ravi_k22": after to / me / as /
    // for, only a word that cannot be ordinary English goes — one with a
    // digit, dot or underscore, or a long word with no English ending.
    text = text.replace(new RegExp(`(\\b(?:to|me|as|for|is)\\s+)(${handle})`, 'gi'), (m, l, h) => {
      if (COMMON_WORDS.has(h.toLowerCase()) || ACCOUNT_WORDS.test(h) || !looksLikeHandle(h)) return m;
      redacted = true; return l + '[contact info removed]';
    });
    text = text.replace(new RegExp(`\\b(${handle})(\\s*(?:\\(at\\)|\\bat\\b|@|\\bon\\b)?\\s*)(g[\\s.\\-_]?mail|yahoo|outlook|hotmail|rediff|rediffmail|protonmail|proton|icloud|ymail|zoho)\\b`, 'gi'), (m, h, mid, prov) => {
      if (COMMON_WORDS.has(h.toLowerCase())) return m;
      redacted = true; return '[contact info removed]' + mid + prov;
    });
  }
  return { text, urls, redacted };
}
// Short everyday words that follow a messaging app's name ("whatsapp later").
const ORDINARY = new Set('later today now please call calls group groups video videos stories story chat chats status message messages also only works working number me us you him her them it is was'.split(' '));
// A word that is a handle rather than ordinary English: it has a digit, dot
// or underscore in it, or it is long (8+) with no common English ending.
function looksLikeHandle(w) {
  if (/[0-9._]/.test(w)) return true;
  const x = w.toLowerCase();
  if (x.length < 8) return false;
  return !/(ing|tion|tions|sion|ment|ments|ness|ly|ed|ful|able|ible|ance|ence|ity|ous|ive|ise|ize|ship|less|ward|wards|self|selves|one|thing|body|where|ther|ter|ers|ies|day|days|night|nights|time|times|room|rooms)$/.test(x);
}
// Words that say an account is being named. Matched case-insensitively.
const ACCOUNT_WORDS = /\b(g[\s.\-_]?mail|gee[\s.\-_]?mail|jee[\s.\-_]?mail|e[\s.\-_]?mail|mail ?id|email ?id|mail|yahoo|outlook|hotmail|rediff(?:mail)?|protonmail|proton ?mail|icloud|ymail|zoho|insta(?:gram)?|ig|facebook|fb|whats ?app|watsapp|whatsap|telegram|snap(?:chat)?|signal|skype|discord|twitter|x handle|linkedin|threads|messenger|user ?name|handle)\b/i;
// Ordinary words that can follow "at" / "is" / "on" when an account is
// mentioned, never a handle.
const COMMON_WORDS = new Set(('home house night noon morning evening time times least last least most once twice about after again around before check checkin checkout '
  + 'hotel villa resort property place room rooms door gate pool beach airport station arrival departure booking book booked message messages chat '
  + 'there here where which while what when with will would could should please thank thanks sorry hello hi dear best regards good great '
  + 'this that these those your yours mine ours theirs them they then than them have has had does done doing make made sure also just only even very '
  + 'free busy ready okay fine well soon today tomorrow tonight yesterday week weekend month year monday tuesday wednesday thursday friday saturday sunday '
  + 'sending send sent given give email mail number phone contact detail details address info information account available unavailable earliest latest group page profile link invite '
  + 'guest guests host hosts family friends kids children adults people person reach reaching call calling text texting write writing reply replying '
  + 'breakfast lunch dinner reception parking caretaker manager housekeeping laundry kitchen bathroom bedroom balcony terrace garden lobby restaurant '
  + 'directions instructions documents document passport invoice receipt payment payments confirmation cancellation refund deposit '
  + 'aerva india goa mumbai delhi pune bangalore bengaluru chennai kolkata hyderabad jaipur udaipur kerala lonavala alibaug coorg manali shimla rishikesh').split(/\s+/));
const restoreLinks = (text, urls) => text.replace(/([-])/g, (_m, c) => urls[c.charCodeAt(0) - 0xE100]);

// The main check. { displayText, wasRedacted }.
// keepNumbers: phone numbers stay; keepEmails: email addresses stay (both
// for a live booking's chat — see _message-guard.js). Links, social
// handles and UPI IDs still go.
// spread: false drops the "10+ digits anywhere is a number spread out" rule
// (numbers of 7+ digits, however written, still go). For long public text
// a host writes and Aerva reviews — the listing description — where that
// rule would wipe every figure ("2 bedrooms, 1200 sq ft, 15 km, 45 minutes").
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const UPI_HANDLES = /@(?:ok[a-z]+|ybl|ibl|axl|apl|upi|paytm|ptyes|ptaxis|pthdfc|ptsbi|yapl|ikwik|jupiteraxis|fbl|waicici|wahdfcbank|wasbi|waaxis|kotak|icici|hdfcbank|sbi|axisbank|pingpay|freecharge)$/i;
function redactContactInfo(input, { keepNumbers = false, keepEmails = false, spread = true } = {}) {
  if (!keepEmails) return redactCore(input, { keepNumbers, spread });
  // Emails are set aside (private-use placeholders), the rest is checked,
  // then they are put back.
  const kept = [];
  const masked = String(input == null ? '' : input).replace(EMAIL_RE, (m) => {
    if (UPI_HANDLES.test(m)) return m;                    // a UPI ID is not an email
    kept.push(m); return String.fromCharCode(0xE400 + kept.length - 1);
  });
  const r = redactCore(masked, { keepNumbers, spread });
  return { displayText: r.displayText.replace(/[\uE400-\uE4FF]/g, (c) => kept[c.charCodeAt(0) - 0xE400] || ''), wasRedacted: r.wasRedacted };
}
function redactCore(input, { keepNumbers = false, spread = true } = {}) {
  const first = removeLinksAndHandles(input);
  let text = first.text;
  let redacted = first.redacted;
  if (keepNumbers) return { displayText: restoreLinks(text, first.urls), wasRedacted: redacted };
  const safe = safeSpans(text);
  const groups = findNumbers(text, safe);
  const total = groups.reduce((n, g) => n + g.digits, 0);
  let spans;
  if (total >= 10 && spread) {
    spans = groups.flatMap(g => g.units.map(u => [u.start, u.end]));           // spread out: every digit goes
  } else {
    spans = groups.filter(g => g.digits >= 7).map(g => [g.units[0].start, g.units[g.units.length - 1].end]);
  }
  if (spans.length) {
    redacted = true;
    text = collapse(replaceSpans(text, spans, NUMBER_REMOVED));
  }
  return { displayText: restoreLinks(text, first.urls), wasRedacted: redacted };
}

// How many digits a message holds (dates, times, prices and links aside).
function digitCount(input) {
  const { text } = removeLinksAndHandles(input);
  return findNumbers(text, safeSpans(text)).reduce((n, g) => n + g.digits, 0);
}
// Every digit, dates and prices included (for deciding when to look closer).
function rawDigitCount(input) {
  const { text } = removeLinksAndHandles(input);
  return findNumbers(text, []).reduce((n, g) => n + g.digits, 0);
}
// A short message that is mostly digits: a piece of a number.
function isNumberPiece(input) {
  const { text } = removeLinksAndHandles(input);
  const groups = findNumbers(text, safeSpans(text));
  const digits = groups.reduce((n, g) => n + g.digits, 0);
  if (digits < 3) return false;
  const visible = (t) => stripTransparent(t).replace(/[\s\p{P}\p{S}]/gu, '').length;
  const covered = groups.reduce((n, g) => n + g.units.reduce((k, u) => k + visible(text.slice(u.start, u.end)), 0), 0);
  const all = visible(text);
  return all > 0 && covered / all >= 0.5;
}
// Every digit out, whatever the grouping.
function removeAllDigits(input) {
  const first = removeLinksAndHandles(input);
  const safe = safeSpans(first.text);
  const spans = findNumbers(first.text, safe).flatMap(g => g.units.map(u => [u.start, u.end]));
  const out = spans.length ? collapse(replaceSpans(first.text, spans, NUMBER_REMOVED)) : first.text;
  return restoreLinks(out, first.urls);
}

// A number sent in pieces: "98765" … "43210". Given this message and the
// sender's recent messages in the conversation (newest first,
// [{ id, display_text }]), returns the ids whose digits must go too, or
// null when this message is not part of a split number.
function splitNumberCheck(displayText, recent) {
  if (!isNumberPiece(displayText)) return null;
  let total = digitCount(displayText);
  const pieces = [];
  for (const m of recent || []) {
    if (!isNumberPiece(m.display_text)) continue;
    total += digitCount(m.display_text);
    pieces.push(m.id);
  }
  return total >= 10 ? pieces : null;
}

module.exports = { ACCOUNT_WORDS, looksLikeHandle, redactContactInfo, isProtectedUrl, digitCount, rawDigitCount, isNumberPiece, removeAllDigits, splitNumberCheck, NUMBER_REMOVED };
