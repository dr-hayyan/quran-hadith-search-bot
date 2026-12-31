// The static store: the Qur'an, the hadiths, the word index and the edition
// list ship inside the Worker, and each translation edition is a gzipped file
// served next to it. Nothing here touches D1, so nothing here costs a write.
import { normalize, normalizeExpanded, tokenVariants, distance } from "./arabic.js";
import { quran } from "./static-data/quran.js";
import { hadiths } from "./static-data/hadiths.js";
import { postings } from "./static-data/postings.js";
import { trans } from "./static-data/trans.js";

const MAX_VERSES = 300;
const MAX_TOKENS = 8;

let IDX = null;

function idx() {
  if (IDX) return IDX;
  const verses = quran.v.map(([id, sura, aya, text, norm, norm2]) => ({ id, sura, aya, text, norm, norm2 }));
  const rows = hadiths.h.map(([id, text, grade, attribution, first]) => ({ id, text, grade, attribution, first }));
  IDX = {
    verses,
    byId: new Map(verses.map((v) => [v.id, v])),
    hadiths: rows,
    hadithById: new Map(rows.map((r) => [r.id, r])),
    hadithNorms: null,
    postings: postings.p,
    editions: trans.t,
    names: trans.n,
  };
  return IDX;
}

function tokenizeForm(text, expanded) {
  const n = expanded ? normalizeExpanded(text) : normalize(text);
  return n ? n.split(" ").filter(Boolean).slice(0, MAX_TOKENS) : [];
}

function parseIds(csv) {
  if (!csv) return [];
  return csv.split(",").map(Number);
}

function loadPostings(tokens) {
  const map = new Map();
  const p = idx().postings;
  for (const t of tokens) {
    for (const v of tokenVariants(t)) {
      if (p[v] && !map.has(v)) map.set(v, parseIds(p[v]));
    }
  }
  return map;
}

// one edit for short words, two only from seven letters up (see db.js)
function fuzzyIds(token) {
  const max = token.length >= 7 ? 2 : 1;
  const prefix = token.slice(0, Math.max(1, Math.min(3, token.length - 1)));
  const scored = [];
  for (const key in idx().postings) {
    if (!key.startsWith(prefix)) continue;
    const d = distance(token, key, max);
    if (d <= max) scored.push({ d, ids: parseIds(idx().postings[key]) });
  }
  scored.sort((a, b) => a.d - b.d);
  const out = new Set();
  for (const s of scored.slice(0, 4)) for (const id of s.ids) out.add(id);
  return [...out];
}

function idsForTokens(tokens) {
  const map = loadPostings(tokens);
  const sets = [];
  for (const token of tokens) {
    const found = new Set();
    for (const v of tokenVariants(token)) {
      const ids = map.get(v);
      if (ids) for (const id of ids) found.add(id);
    }
    if (!found.size) for (const id of fuzzyIds(token)) found.add(id);
    sets.push(found);
  }
  return sets;
}

function searchIds(tokens) {
  if (!tokens.length) return { ids: [], total: 0, partial: false };
  const sets = idsForTokens(tokens);
  let common = sets.reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
  let partial = false;
  if (!common.size && sets.length > 1) {
    common = [...sets].sort((a, b) => a.size - b.size)[0];
    partial = true;
  }
  const ids = [...common].sort((a, b) => a - b).slice(0, MAX_VERSES);
  return { ids, total: common.size, partial };
}

function pickRows(rows, query) {
  if (rows.length) {
    const phrases = [normalize(query), normalizeExpanded(query)].filter(Boolean);
    const exact = rows.filter((r) =>
      phrases.some((p) => ` ${r.norm} `.includes(` ${p} `) || ` ${r.norm2} `.includes(` ${p} `))
    );
    if (exact.length) return exact;
  }
  return rows;
}

export async function searchQuran(_env, query) {
  const d = idx();
  let tokens = tokenizeForm(query, false);
  let res = searchIds(tokens);
  if (!res.ids.length) {
    const exp = tokenizeForm(query, true);
    if (exp.join(" ") !== tokens.join(" ")) {
      tokens = exp;
      res = searchIds(exp);
    }
  }
  if (!res.ids.length) {
    const n = normalize(query);
    if (n && !n.includes(" ")) {
      const hit = d.verses.filter((v) => v.norm.includes(n) || v.norm2.includes(n));
      if (hit.length) {
        return { ids: hit.map((v) => v.id), total: hit.length, tokens, rows: hit, limited: false, partial: false };
      }
    }
    return { ...res, tokens, rows: [] };
  }
  let rows = res.ids.map((id) => d.byId.get(id)).filter(Boolean);
  if (tokens.length > 1) rows = pickRows(rows, query);
  return { ...res, tokens, rows, total: rows.length, limited: res.total > MAX_VERSES };
}

function hadithNorms() {
  const d = idx();
  if (d.hadithNorms) return d.hadithNorms;
  d.hadithNorms = d.hadiths.map((r) => ({
    row: r,
    norm: normalize(r.text),
    norm2: normalizeExpanded(r.text),
  }));
  return d.hadithNorms;
}

export async function searchHadith(_env, query) {
  const n = normalize(query);
  if (!n) return { rows: [] };
  const tokens = n.split(" ").filter(Boolean).slice(0, 8);
  const all = hadithNorms();
  const has = (h, x) => h.norm.includes(x) || h.norm2.includes(x);
  const strict = (tk) => all.filter((h) => tk.every((x) => has(h, x))).map((h) => h.row);
  let rows = strict(tokens);
  if (rows.length) return { rows: rows.slice(0, 40), tokens, match: "exact" };
  if (tokens.length > 1) {
    for (const drop of tokens.slice().sort((a, b) => b.length - a.length)) {
      const sub = tokens.filter((x) => x !== drop);
      if (!sub.length) continue;
      const r = strict(sub);
      if (r.length) return { rows: r.slice(0, 40), tokens: sub, match: "partial" };
    }
  }
  const binds = tokens.map((w) => (w.length > 4 ? w.slice(0, 4) : w));
  const cands = all.filter((h) => binds.every((b) => h.norm.includes(b) || h.norm2.includes(b)));
  const scored = cands.map((h) => {
    const words = `${h.norm} ${h.norm2}`.split(" ").filter(Boolean);
    let score = 0;
    for (const tk of tokens) {
      let best = 99;
      for (const w of words) {
        if (Math.abs(w.length - tk.length) > 3) continue;
        const dd = distance(tk, w, 3);
        if (dd < best) best = dd;
        if (best === 0) break;
      }
      score += best;
    }
    return { row: h.row, score };
  });
  scored.sort((a, b) => a.score - b.score);
  return { rows: scored.slice(0, 40).map((x) => x.row), tokens, match: "fuzzy" };
}

export async function hadithById(env, id) {
  const row = idx().hadithById.get(Number(id));
  if (!row) return null;
  const refs = await asset(env, "hadiths/refs.json.gz");
  return { ...row, number: (refs && refs[String(id)]) || row.first || "" };
}

export async function hadithTranslation(env, lang, hid) {
  const table = await asset(env, `htr/${lang}.json.gz`);
  const row = table && table[String(hid)];
  if (!row) return null;
  return { text: row[0], grade: row[1], attribution: row[2] };
}

export async function verseRows(_env, ids) {
  const d = idx();
  const out = [];
  for (const id of ids) {
    const v = d.byId.get(Number(id));
    if (v) out.push(v);
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

export async function translationsFor(env, key, sura) {
  const table = await asset(env, `tr/${key}.json.gz`);
  const per = table && table[String(sura)];
  return per || null;
}

export async function translationsByIso(_env, iso) {
  return idx().editions.filter((t) => t[1] === iso).map(([key, , title]) => ({ key, iso, title }));
}

export async function editionInfo(_env, key) {
  const row = idx().editions.find(([k]) => k === key);
  return row ? { key: row[0], iso: row[1], title: row[2] } : null;
}

export async function languageList(_env) {
  const counts = new Map();
  for (const [, iso] of idx().editions) counts.set(iso, (counts.get(iso) || 0) + 1);
  return [...counts.entries()]
    .map(([iso, n]) => ({ iso, n }))
    .sort((a, b) => b.n - a.n || a.iso.localeCompare(b.iso));
}

export async function suraName(_env, iso, sura) {
  const names = idx().names[iso];
  return (names && names[String(sura)]) || null;
}

export async function stats(_env) {
  const d = idx();
  return { verses: d.verses.length, translations: d.editions.length, hadiths: d.hadiths.length, users: 0 };
}

export async function searchHadithTranslations(env, lang, query) {
  const table = await asset(env, `htr/${lang}.json.gz`);
  if (!table) return [];
  const q = normalize(query).toLowerCase();
  if (!q) return [];
  return Object.entries(table)
    .filter(([, v]) => String(v[0] || "").toLowerCase().includes(q))
    .slice(0, 40)
    .map(([hid, v]) => ({ hid: Number(hid), text: v[0], grade: v[1], attribution: v[2] }));
}

// ---------------------------------------------------------------- assets
const assets = new Map();

async function gunzip(buffer) {
  const stream = new Response(buffer).body.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

async function asset(env, path) {
  if (assets.has(path)) return assets.get(path);
  const job = (async () => {
    try {
      const res = await env.ASSETS.fetch(new Request(`https://static.local/${path}`));
      if (!res || !res.ok) return null;
      const buffer = await res.arrayBuffer();
      const text = path.endsWith(".gz") ? await gunzip(buffer) : new TextDecoder().decode(buffer);
      return JSON.parse(text);
    } catch (e) {
      console.log("asset failed", path, String(e).slice(0, 120));
      return null;
    }
  })();
  assets.set(path, job);
  return job;
}
