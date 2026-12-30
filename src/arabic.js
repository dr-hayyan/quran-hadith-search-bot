// Arabic normalisation shared by the data builder and the bot.
// The same rules are implemented in scripts/build_data.py; keep them in sync.
//
// Two forms are produced, because the Uthmani script writes some long vowels as
// small letters (dagger alef, small yeh) that people type as full letters:
//   tight     small letters dropped  -> ٱلرَّحْمَٰن  -> الرحمن
//   expanded  small letters spelled  -> إِبْرَٰهِـۧم  -> ابراهيم
// Both are indexed, and a query is tried in both forms.

const SMALL = /[\u0670\u06E5\u06E6\u06E7]/g;
const SMALL_MAP = { "\u0670": "\u0627", "\u06E5": "\u0648", "\u06E6": "\u064A", "\u06E7": "\u064A" };
const TASHKEEL = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640\u08D3-\u08FF]/g;
const ALEF = /[\u0622\u0623\u0625\u0627\u0671\u0672\u0673\u0675]/g;
const NONWORD = /[^\p{L}\p{N}\s]/gu;

function finish(s) {
  return s
    .replace(TASHKEEL, "")
    .replace(ALEF, "\u0627")
    // the data builder drops a standalone hamza (ء) and so must the query:
    // «النساء» is indexed as «النسا», and keeping the hamza here made every
    // such word miss the index and fall through to fuzzy matching
    .replace(/\u0621/g, "")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0626/g, "\u064A")
    .replace(/\u0624/g, "\u0648")
    .replace(/\u0629/g, "\u0647")
    .replace(/[\u06CC\u06D0]/g, "\u064A")
    .replace(/\u06A9/g, "\u0643")
    .replace(NONWORD, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^|\s)(\S*)\u0648\u0647(?=\s|$)/g, "$1$2\u0627\u0647"); // ـوة -> ـاه (الصلوة/الصلاة)
}

export function normalize(text) {
  if (!text) return "";
  return finish(String(text).replace(SMALL, ""));
}

export function normalizeExpanded(text) {
  if (!text) return "";
  return finish(String(text).replace(SMALL, (c) => SMALL_MAP[c] || ""));
}

export function tokenize(text) {
  const n = normalize(text);
  return n ? n.split(" ").filter(Boolean) : [];
}

const PREFIXES = ["", "\u0627\u0644", "\u0648", "\u0641", "\u0628", "\u0644", "\u0643",
  "\u064A", "\u064A\u0627",
  "\u0648\u0627\u0644", "\u0628\u0627\u0644", "\u0641\u0627\u0644", "\u0643\u0627\u0644", "\u0644\u0644"];
const STRIP = ["\u0648\u0627\u0644", "\u0628\u0627\u0644", "\u0641\u0627\u0644", "\u0643\u0627\u0644",
  "\u0644\u0644", "\u0627\u0644", "\u0648", "\u0641", "\u0628", "\u0644", "\u0643",
  "\u064A\u0627", "\u064A"];

// variants of one token: as typed, with each proclitic, and with one stripped
export function tokenVariants(token) {
  const out = new Set();
  for (const p of PREFIXES) out.add(p + token);
  for (const p of STRIP) {
    if (token.startsWith(p) && token.length - p.length >= 2) out.add(token.slice(p.length));
  }
  // broken plurals / case endings that change the tail
  if (token.endsWith("\u064A\u0646")) out.add(token.slice(0, -2) + "\u0648\u0646");
  if (token.endsWith("\u0648\u0646")) out.add(token.slice(0, -2) + "\u064A\u0646");
  return [...out];
}

// Damerau-Levenshtein, capped for speed
export function distance(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = new Array(b.length + 1);
  const cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let best = cur[0];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cur[j] = Math.min(cur[j], prev[j - 2] + 1);
      }
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}
