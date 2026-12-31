// Database access + search over the Qur'an and (once loaded) the hadith corpus.
import { normalize, normalizeExpanded, tokenVariants, distance } from "./arabic.js";

const MAX_VERSES = 300; // hard cap per search
const MAX_TOKENS = 8;

// D1 rejects a query with more than 100 bound parameters, so every IN (...) list
// is sent in slices of 90. A common word ("كنتم", 191 verses) would otherwise
// throw and the bot would answer nothing at all.
const PARAM_LIMIT = 90;

function slice(list, size = PARAM_LIMIT) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function parseIds(csv) {
  if (!csv) return [];
  return csv.split(",").map(Number);
}

function tokenizeForm(text, expanded) {
  const n = expanded ? normalizeExpanded(text) : normalize(text);
  return n ? n.split(" ").filter(Boolean).slice(0, MAX_TOKENS) : [];
}

// one round trip: every variant of every query token
async function loadPostings(db, table, tokens) {
  const variants = new Set();
  for (const t of tokens) for (const v of tokenVariants(t)) variants.add(v);
  const list = [...variants].slice(0, 400);
  const map = new Map();
  if (!list.length) return map;
  for (const part of slice(list)) {
    const { results } = await db
      .prepare(
        `SELECT token, ids FROM ${table} WHERE token IN (${part.map(() => "?").join(",")})`
      )
      .bind(...part)
      .all();
    for (const r of results || []) map.set(r.token, parseIds(r.ids));
  }
  return map;
}

async function fuzzyIds(db, table, token) {
  const prefix = token.slice(0, Math.max(1, Math.min(3, token.length - 1)));
  const { results } = await db
    .prepare(`SELECT token, ids FROM ${table} WHERE token LIKE ?1 LIMIT 400`)
    .bind(prefix + "%")
    .all();
  // spelling tolerance is for a typo, not for another word: one edit for short
  // words and two only from seven letters up. «النيات» used to reach «الناس»
  // (two edits) and return 216 verses that never mention it.
  const max = token.length >= 7 ? 2 : 1;
  const scored = [];
  for (const r of results || []) {
    const d = distance(token, r.token, max);
    if (d <= max) scored.push({ d, ids: parseIds(r.ids) });
  }
  scored.sort((a, b) => a.d - b.d);
  const out = new Set();
  for (const s of scored.slice(0, 4)) for (const id of s.ids) out.add(id);
  return [...out];
}

async function idsForTokens(db, postingsTable, tokens) {
  const map = await loadPostings(db, postingsTable, tokens);
  const sets = [];
  for (const token of tokens) {
    const found = new Set();
    for (const v of tokenVariants(token)) {
      const ids = map.get(v);
      if (ids) for (const id of ids) found.add(id);
    }
    if (!found.size) {
      const alias = await db
        .prepare(`SELECT target FROM aliases WHERE word = ?1`)
        .bind(token)
        .first();
      if (alias && alias.target) {
        const extra = await loadPostings(db, postingsTable, [alias.target]);
        for (const v of tokenVariants(alias.target)) {
          for (const id of extra.get(v) || []) found.add(id);
        }
      }
    }
    if (!found.size) {
      for (const id of await fuzzyIds(db, postingsTable, token)) found.add(id);
    }
    sets.push(found);
  }
  return sets;
}

async function searchIds(db, postingsTable, tokens) {
  if (!tokens.length) return { ids: [], total: 0 };
  const sets = await idsForTokens(db, postingsTable, tokens);
  let common = sets.reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
  let partial = false;
  if (!common.size && sets.length > 1) {
    // no verse holds every word: fall back to the rarest one, but remember the
    // match is loose so the caller can also offer the hadiths
    common = [...sets].sort((a, b) => a.size - b.size)[0];
    partial = true;
  }
  const ids = [...common].sort((a, b) => a - b).slice(0, MAX_VERSES);
  return { ids, total: common.size, partial };
}

function pickRows(rows, query, normKeys) {
  if (rows.length && normKeys.length > 1) {
    const phrases = [normalize(query), normalizeExpanded(query)].filter(Boolean);
    const exact = rows.filter((r) =>
      phrases.some((p) => ` ${r[normKeys[0]]} `.includes(` ${p} `) || ` ${r[normKeys[1]]} `.includes(` ${p} `))
    );
    if (exact.length) return exact;
  }
  return rows;
}

export async function searchQuran(db, query) {
  let tokens = tokenizeForm(query, false);
  let res = await searchIds(db, "postings", tokens);
  if (!res.ids.length) {
    const exp = tokenizeForm(query, true);
    if (exp.join(" ") !== tokens.join(" ")) {
      tokens = exp;
      res = await searchIds(db, "postings", exp);
    }
  }
  if (!res.ids.length) {
    // the word index did not match (a stale index, or a word the tokenizer
    // split differently): scan the normalised verse text before giving up
    const n = normalize(query);
    // only a single word: a phrase that misses the index is usually a hadith,
    // and a loose verse scan would hide the hadith search behind it
    if (n && !n.includes(" ")) {
      const { results } = await db
        .prepare(
          `SELECT id, sura, aya, text FROM verses
           WHERE norm LIKE ?1 OR norm2 LIKE ?1 ORDER BY id LIMIT 300`
        )
        .bind(`%${n}%`)
        .all();
      if (results && results.length) {
        return { ids: results.map((r) => r.id), total: results.length, tokens, rows: results, limited: false };
      }
    }
    return { ...res, tokens, rows: [] };
  }
  let rows = [];
  for (const part of slice(res.ids)) {
    const { results } = await db
      .prepare(
        `SELECT id, sura, aya, text, norm, norm2 FROM verses WHERE id IN (${part
          .map(() => "?")
          .join(",")}) ORDER BY id`
      )
      .bind(...part)
      .all();
    for (const r of results || []) rows.push(r);
  }
  rows.sort((a, b) => a.id - b.id);
  if (tokens.length > 1) rows = pickRows(rows, query, ["norm", "norm2"]);
  return { ...res, tokens, rows, total: rows.length, limited: res.total > MAX_VERSES };
}

export async function searchHadith(db, query) {
  const n = normalize(query);
  if (!n) return { rows: [] };
  const tokens = n.split(" ").filter(Boolean).slice(0, 8);
  const strict = (tk) => {
    const conds = tk.map(() => "(norm LIKE ? OR norm2 LIKE ?)").join(" AND ");
    const binds = [];
    for (const x of tk) binds.push(`%${x}%`, `%${x}%`);
    return db
      .prepare(
        `SELECT id, number, text, grade, attribution, ref FROM hadiths
         WHERE ${conds} ORDER BY id LIMIT 40`
      )
      .bind(...binds)
      .all();
  };

  const exact = await strict(tokens);
  if (exact.results && exact.results.length) {
    return { rows: exact.results, tokens, match: "exact" };
  }

  // a long sentence often fails as a whole: retry without the longest words
  if (tokens.length > 1) {
    const byLength = tokens.slice().sort((a, b) => b.length - a.length);
    for (const drop of byLength) {
      const sub = tokens.filter((x) => x !== drop);
      if (!sub.length) continue;
      const r = await strict(sub);
      if (r.results && r.results.length) {
        return { rows: r.results, tokens: sub, match: "partial" };
      }
    }
  }

  // spelling tolerance: match on the first four letters of every word, so
  // «بالنيت» still finds «بالنيات»
  const binds = tokens.map((w) => (w.length > 4 ? w.slice(0, 4) : w));
  const parts = tokens
    .map((_, i) => `(instr(norm, ?${i + 1}) > 0 OR instr(norm2, ?${i + 1}) > 0)`)
    .join(" AND ");
  const fuzzy = await db
    .prepare(
      `SELECT id, number, text, grade, attribution, ref, norm, norm2 FROM hadiths
       WHERE ${parts} LIMIT 300`
    )
    .bind(...binds)
    .all();
  const rows = fuzzy.results || [];
  // rank the candidates by how close each query word is to a word in the text
  const scored = rows.map((row) => {
    const words = `${row.norm} ${row.norm2}`.split(" ").filter(Boolean);
    let score = 0;
    for (const tk of tokens) {
      let best = 99;
      for (const w of words) {
        if (Math.abs(w.length - tk.length) > 3) continue;
        const d = distance(tk, w, 3);
        if (d < best) best = d;
        if (best === 0) break;
      }
      score += best;
    }
    return { row, score };
  });
  scored.sort((a, b) => a.score - b.score);
  return {
    rows: scored.slice(0, 40).map((x) => x.row),
    tokens,
    match: "fuzzy",
  };
}

export async function searchHadithTranslations(db, lang, query) {
  const q = normalize(query).toLowerCase();
  if (!q) return [];
  const { results } = await db
    .prepare(
      `SELECT hid, text, grade, attribution FROM hadith_tr
       WHERE lang = ?1 AND lower(text) LIKE ?2 LIMIT 40`
    )
    .bind(lang, `%${q}%`)
    .all();
  return results || [];
}

export async function hadithById(db, id) {
  return db
    .prepare(`SELECT id, number, text, grade, attribution, ref FROM hadiths WHERE id = ?1`)
    .bind(id)
    .first();
}

export async function hadithTranslation(db, lang, hid) {
  const row = await db
    .prepare(`SELECT text, grade, attribution FROM hadith_tr WHERE lang = ?1 AND hid = ?2`)
    .bind(lang, hid)
    .first();
  return row || null;
}

export async function verseRows(db, ids) {
  if (!ids.length) return [];
  const out = [];
  for (const part of slice(ids)) {
    const { results } = await db
      .prepare(
        `SELECT id, sura, aya, text FROM verses WHERE id IN (${part
          .map(() => "?")
          .join(",")}) ORDER BY id`
      )
      .bind(...part)
      .all();
    for (const r of results || []) out.push(r);
  }
  out.sort((a, b) => a.id - b.id);
  return out;
}

// one row per sura per translation: {aya: [text, footnotes]}
export async function translationsFor(db, key, sura) {
  const row = await db
    .prepare(`SELECT json FROM tr_sura WHERE key = ?1 AND sura = ?2`)
    .bind(key, sura)
    .first();
  let text = row ? row.json : null;
  if (!text) {
    // very long suras are stored in pieces, one row per piece
    const { results } = await db
      .prepare(`SELECT chunk FROM tr_parts WHERE key = ?1 AND sura = ?2 ORDER BY part`)
      .bind(key, sura)
      .all();
    if (results && results.length) text = results.map((r) => r.chunk).join("");
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function suraName(db, iso, sura) {
  const row = await db
    .prepare(`SELECT name FROM sura_names WHERE iso = ?1 AND sura = ?2`)
    .bind(iso, sura)
    .first();
  if (row && row.name) return row.name;
  const fallback = await db
    .prepare(`SELECT name_en, name_ar FROM surahs WHERE sura = ?1`)
    .bind(sura)
    .first();
  return (fallback && (fallback.name_en || fallback.name_ar)) || String(sura);
}

export async function translationsByIso(db, iso) {
  const { results } = await db
    .prepare(`SELECT key, iso, title FROM trans WHERE iso = ?1 ORDER BY title`)
    .bind(iso)
    .all();
  return results || [];
}

export async function languageList(db) {
  const { results } = await db
    .prepare(
      `SELECT iso, count(*) AS n FROM trans GROUP BY iso ORDER BY n DESC, iso`
    )
    .all();
  return results || [];
}

export async function getUser(db, uid) {
  return db.prepare(`SELECT * FROM users WHERE uid = ?1`).bind(uid).first();
}

export async function upsertUser(db, uid) {
  const now = Math.floor(Date.now() / 1000);
  try {
    await db
      .prepare(
        `INSERT INTO users(uid, created, seen) VALUES(?1, ?2, ?2)
         ON CONFLICT(uid) DO UPDATE SET seen = ?2`
      )
      .bind(uid, now)
      .run();
  } catch (e) {
    // a write limit or a locked row must never stop the conversation
    console.log("upsertUser failed", String(e).slice(0, 120));
  }
  const row = await getUser(db, uid);
  return row || { uid, iso: null, tkey: null, tmp: null, n_results: 3 };
}

export async function saveUser(db, uid, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return false;
  const sets = keys.map((k, i) => `${k} = ?${i + 2}`).join(", ");
  try {
    await db
      .prepare(`UPDATE users SET ${sets} WHERE uid = ?1`)
      .bind(uid, ...keys.map((k) => fields[k]))
      .run();
    return true;
  } catch (e) {
    console.log("saveUser failed", String(e).slice(0, 120));
    return false;
  }
}

export async function stats(db) {
  const one = async (sql) => ((await db.prepare(sql).first()) || {}).n || 0;
  return {
    verses: await one(`SELECT count(*) AS n FROM verses`),
    translations: await one(`SELECT count(*) AS n FROM trans`),
    hadiths: await one(`SELECT count(*) AS n FROM hadiths`),
    users: await one(`SELECT count(*) AS n FROM users`),
  };
}


// ---------------------------------------------------------------- user state
// Preferences live in KV (no daily write ceiling), with D1 as a fallback so an
// existing row still works when KV is unavailable.
const USER_DEFAULT = { iso: null, tkey: null, tmp: null, n_results: 3 };

export async function getUserKV(env, uid) {
  const key = `u:${uid}`;
  if (env.USERS) {
    try {
      const raw = await env.USERS.get(key);
      if (raw) return { uid, ...USER_DEFAULT, ...JSON.parse(raw) };
    } catch (e) {
      console.log("kv get failed", String(e).slice(0, 100));
    }
  }
  if (!env.DB) return { uid, ...USER_DEFAULT };
  const row = await getUser(env.DB, uid);
  if (row) {
    const state = { iso: row.iso, tkey: row.tkey, tmp: row.tmp, n_results: row.n_results || 3 };
    if (env.USERS) {
      try {
        await env.USERS.put(key, JSON.stringify(state));
      } catch {}
    }
    return { uid, ...state };
  }
  return { uid, ...USER_DEFAULT };
}

export async function saveUserKV(env, uid, fields) {
  const current = await getUserKV(env, uid);
  const next = { ...USER_DEFAULT, ...current, ...fields };
  const state = { iso: next.iso, tkey: next.tkey, tmp: next.tmp, n_results: next.n_results };
  let saved = false;
  if (env.USERS) {
    try {
      await env.USERS.put(`u:${uid}`, JSON.stringify(state));
      saved = true;
    } catch (e) {
      console.log("kv put failed", String(e).slice(0, 100));
    }
  }
  // On Cloudflare KV is the store: the old D1 mirror wrote two rows per user
  // action and that is what burned the 100k/day D1 write budget. D1 is only a
  // fallback for a deployment that has no KV binding at all.
  if (!env.USERS && env.DB) {
    try {
      await upsertUser(env.DB, uid);
      await saveUser(env.DB, uid, state);
    } catch {}
  }
  return saved;
}

export async function upsertUserKV(env, uid) {
  return getUserKV(env, uid);
}

// one edition's own row: the title shown under a verse and its language
export async function editionInfo(db, key) {
  return await db
    .prepare(`SELECT key, iso, title FROM trans WHERE key = ?1`)
    .bind(key)
    .first();
}
