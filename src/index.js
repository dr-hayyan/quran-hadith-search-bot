// Telegram webhook handler: onboarding, Qur'an search, hadith search, voice.
import * as db from "./db.js";
import * as tg from "./telegram.js";
import { t, langName } from "./i18n.js";
import { transcribe } from "./voice.js";

const PAGE_SIZE_DEFAULT = 3;

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
const MAX_QUERY = 300;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("ok");
    }
    const secret = env.WEBHOOK_SECRET || "";
    if (request.method === "POST" && url.pathname === `/tg/${secret}`) {
      if (secret && request.headers.get("x-telegram-bot-api-secret-token") !== secret) {
        return new Response("forbidden", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("bad request", { status: 400 });
      }
      ctx.waitUntil(handleUpdate(env, update).catch((e) => console.log("handler", e && e.stack)));
      return new Response("ok");
    }
    return new Response("not found", { status: 404 });
  },
};

async function handleUpdate(env, update) {
  if (update.callback_query) return onCallback(env, update.callback_query);
  if (update.message) return onMessage(env, update.message);
}

function langOf(user) {
  return (user && user.iso) || "ar";
}

// ---------------------------------------------------------------- messages
async function onMessage(env, msg) {
  const chatId = msg.chat.id;
  const uid = msg.from && msg.from.id;
  if (!uid) return;
  let user = await db.upsertUserKV(env, uid);
  const lang = langOf(user);
  const text = (msg.text || "").trim();

  if (text.startsWith("/")) {
    const cmd = text.split(/[\s@]/)[0].toLowerCase();
    if (cmd === "/start") return showLanguages(env, chatId, 0, lang);
    if (cmd === "/language" || cmd === "/lang") return showLanguages(env, chatId, 0, lang);
    if (cmd === "/translation") return showTranslations(env, chatId, user.iso || "ar", lang);
    if (cmd === "/stats") {
      const s = await db.stats(env.DB);
      const langs = await db.languageList(env.DB);
      return tg.send(env, chatId, t(lang, "stats", { ...s, langs: langs.length }));
    }
    return tg.send(env, chatId, t(lang, "help"));
  }

  if (!user.iso || !user.tkey) {
    // first contact without /start
    return showLanguages(env, chatId, 0, lang);
  }

  const voice = msg.voice || msg.audio || msg.video_note;
  if (voice) return handleVoice(env, chatId, uid, user, voice);
  if (!text) return tg.send(env, chatId, t(lang, "search_hint"));
  if (text.length > MAX_QUERY) return tg.send(env, chatId, t(lang, "too_long"));
  return runSearch(env, chatId, uid, user, text);
}

async function handleVoice(env, chatId, uid, user, voice) {
  const lang = langOf(user);
  if (!env.GROQ_API_KEY && !env.AI && !env.DEEPGRAM_API_KEY) {
    return tg.send(env, chatId, t(lang, "voice_unavailable"));
  }
  await tg.call(env, "sendChatAction", { chat_id: chatId, action: "typing" });
  const file = await tg.downloadFile(env, voice.file_id);
  if (!file) return tg.send(env, chatId, t(lang, "voice_failed"));
  const mime = voice.mime_type || "audio/ogg";
  const out = await transcribe(env, file.bytes, mime);
  const said = (out.text || "").trim();
  if (!said) return tg.send(env, chatId, t(lang, "voice_failed"));
  await tg.send(env, chatId, t(lang, "heard", { q: tg.escapeHtml(said) }));
  return runSearch(env, chatId, uid, user, said);
}

// ---------------------------------------------------------------- onboarding
async function showLanguages(env, chatId, page, lang, messageId) {
  const list = await db.languageList(env.DB);
  const perPage = 12;
  const pages = Math.max(1, Math.ceil(list.length / perPage));
  const p = Math.min(Math.max(0, page), pages - 1);
  const slice = list.slice(p * perPage, p * perPage + perPage);
  const rows = [];
  for (let i = 0; i < slice.length; i += 2) {
    const row = slice.slice(i, i + 2).map((l) => ({
      text: `${langName(l.iso)} (${l.n})`,
      callback_data: `L:${l.iso}`,
    }));
    rows.push(row);
  }
  if (pages > 1) {
    const nav = [];
    if (p > 0) nav.push({ text: "◀️", callback_data: `Lp:${p - 1}` });
    nav.push({ text: `${p + 1}/${pages}`, callback_data: "noop" });
    if (p < pages - 1) nav.push({ text: "▶️", callback_data: `Lp:${p + 1}` });
    rows.push(nav);
  }
  const body = `${t(lang, "welcome")}\n\n${t(lang, "choose_lang")}`;
  const extra = { reply_markup: { inline_keyboard: rows } };
  if (messageId) return tg.edit(env, chatId, messageId, body, extra);
  return tg.send(env, chatId, body, extra);
}

async function showTranslations(env, chatId, iso, lang, messageId) {
  const list = await db.translationsByIso(env.DB, iso);
  if (!list.length) return showLanguages(env, chatId, 0, lang, messageId);
  const rows = list.map((tr) => [
    { text: shortTitle(tr.title), callback_data: `T:${tr.key}` },
  ]);
  rows.push([{ text: t(lang, "back"), callback_data: "Lp:0" }]);
  const body = `${t(lang, "choose_tr")}\n\n🌐 <b>${tg.escapeHtml(langName(iso))}</b>`;
  const extra = { reply_markup: { inline_keyboard: rows } };
  if (messageId) return tg.edit(env, chatId, messageId, body, extra);
  return tg.send(env, chatId, body, extra);
}

function shortTitle(title) {
  const s = String(title || "").replace(/\s+/g, " ").trim();
  return s.length > 60 ? s.slice(0, 57) + "…" : s;
}

async function onCallback(env, cq) {
  const chatId = cq.message && cq.message.chat.id;
  const messageId = cq.message && cq.message.message_id;
  const uid = cq.from && cq.from.id;
  if (!chatId || !uid) return;
  const user = await db.upsertUserKV(env, uid);
  const lang = langOf(user);
  const data = cq.data || "";
  const [kind, arg] = splitOnce(data);

  if (kind === "noop") return tg.answerCallback(env, cq.id);
  if (kind === "Lp") {
    await tg.answerCallback(env, cq.id);
    return showLanguages(env, chatId, Number(arg) || 0, lang, messageId);
  }
  if (kind === "L") {
    await db.saveUserKV(env, uid, { iso: arg, tkey: null, tmp: null });
    user.iso = arg;
    await tg.answerCallback(env, cq.id, langName(arg));
    return showTranslations(env, chatId, arg, arg, messageId);
  }
  if (kind === "T") {
    const row = await env.DB.prepare(`SELECT key, iso, title FROM trans WHERE key = ?1`)
      .bind(arg)
      .first();
    if (!row) return tg.answerCallback(env, cq.id, t(lang, "error"));
    await db.saveUserKV(env, uid, { tkey: row.key, iso: row.iso, tmp: null });
    user.tkey = row.key;
    user.iso = row.iso;
    await tg.answerCallback(env, cq.id);
    const fresh = await db.getUserKV(env, uid);
    return tg.send(
      env,
      chatId,
      t(langOf(fresh), "saved", { lang: langName(row.iso), tr: tg.escapeHtml(row.title) })
    );
  }
  if (kind === "pg") {
    await tg.answerCallback(env, cq.id);
    const [pageStr, tok] = splitOnce(arg);
    const page = Number(pageStr) || 0;
    const fresh = (await db.getUserKV(env, uid)) || user;
    let state = null;
    try {
      state = JSON.parse(fresh.tmp || "null");
    } catch {
      state = null;
    }
    if (!state || !state.ids || !state.ids.length) {
      if (!tok) return;
      // the stored page state is unavailable: rebuild it from the query in the button
      const query = unb64url(tok);
      const res = await db.searchQuran(env.DB, query);
      if (!res.rows || !res.rows.length) return;
      state = { q: query, ids: res.rows.map((r) => r.id), t: tok };
    }
    return sendVersePage(env, chatId, fresh, state, page);
  }
  return tg.answerCallback(env, cq.id);
}

function splitOnce(s) {
  const i = s.indexOf(":");
  if (i < 0) return [s, ""];
  return [s.slice(0, i), s.slice(i + 1)];
}

// ---------------------------------------------------------------- search
async function runSearch(env, chatId, uid, user, query) {
  const lang = langOf(user);
  await tg.call(env, "sendChatAction", { chat_id: chatId, action: "typing" });
  const res = await db.searchQuran(env.DB, query);
  if (res.rows && res.rows.length) {
    const state = {
      q: query,
      total: res.rows.length,
      ids: res.rows.map((r) => r.id),
      t: b64url(query).slice(0, 34),
    };
    await db.saveUserKV(env, uid, { tmp: JSON.stringify(state) });
    await tg.send(
      env,
      chatId,
      t(lang, "results_title", {
        n: res.limited ? `${res.rows.length}+` : res.rows.length,
        q: tg.escapeHtml(query),
      })
    );
    return sendVersePage(env, chatId, user, state, 0);
  }

  const s = await db.stats(env.DB);
  if (s.hadiths > 0) {
    const h = await db.searchHadith(env.DB, query);
    if (h.rows && h.rows.length) {
      await tg.send(env, chatId, t(lang, "hadith_title", { q: tg.escapeHtml(query) }));
      const iso = user.iso || "ar";
      for (const row of h.rows.slice(0, 3)) {
        const head = [row.grade, row.attribution].filter(Boolean).join(" — ");
        let body = `🕌 <b>${tg.escapeHtml(head)}</b>\n${tg.escapeHtml(row.text)}`;
        if (row.number) body += `\n<i>${tg.escapeHtml(row.number)}</i>`;
        await tg.send(env, chatId, body);
        if (iso !== "ar") {
          const tr = await db.hadithTranslation(env.DB, iso, row.id);
          if (tr && tr.text) await tg.send(env, chatId, `<code>${tg.escapeHtml(tr.text)}</code>`);
        }
      }
      return;
    }
  }
  await tg.send(
    env,
    chatId,
    `${t(lang, "no_results", { q: tg.escapeHtml(query) })}\n\n${t(lang, "no_results_hint")}` +
      (s.hadiths === 0 ? `\n\n<i>${t(lang, "hadith_empty")}</i>` : "")
  );
}

async function sendVersePage(env, chatId, user, state, page) {
  const lang = langOf(user);
  const size = user.n_results || PAGE_SIZE_DEFAULT;
  const ids = state.ids.slice(page * size, page * size + size);
  if (!ids.length) return showPage(env, chatId, user.uid, user, page);
  let tkey = user.tkey;
  if (!tkey) {
    // the user's choice could not be stored (write limits): use the first translation of the language
    const list = await db.translationsByIso(env.DB, user.iso || "ar");
    tkey = list.length ? list[0].key : null;
  }
  const rows = await db.verseRows(env.DB, ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const trCache = new Map();
  for (const id of ids) {
    const v = byId.get(id);
    if (!v) continue;
    const name = await db.suraName(env.DB, user.iso, v.sura);
    await tg.send(
      env,
      chatId,
      `🕌 <b>${t(lang, "verse_of", {
        sura: tg.escapeHtml(name),
        aya: v.aya,
      })}</b>\n﴿${tg.escapeHtml(v.text)}﴾`
    );
    if (!trCache.has(v.sura)) {
      trCache.set(v.sura, await db.translationsFor(env.DB, tkey, v.sura));
    }
    const suraData = trCache.get(v.sura);
    const entry = suraData && suraData[String(v.aya)];
    if (entry && entry[0]) {
      await tg.send(env, chatId, truncate(tg.escapeHtml(entry[0]), 3500));
    }
  }
  return showPage(env, chatId, user.uid, user, page);
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

async function showPage(env, chatId, uid, user, page) {
  const lang = langOf(user);
  const fresh = (await db.getUserKV(env, uid)) || user;
  let state = null;
  try {
    state = JSON.parse(fresh.tmp || "null");
  } catch {
    state = null;
  }
  if (!state || !state.ids || !state.ids.length) return;
  const size = fresh.n_results || PAGE_SIZE_DEFAULT;
  const total = state.ids.length;
  const pages = Math.ceil(total / size);
  const p = Math.min(Math.max(0, page), pages - 1);
  if (page !== p) return sendVersePage(env, chatId, fresh, state, p);

  const nav = [];
  const tok = state.t ? `:${state.t}` : "";
  if (p > 0) nav.push({ text: t(lang, "prev"), callback_data: `pg:${p - 1}${tok}` });
  if (p < pages - 1) nav.push({ text: t(lang, "next"), callback_data: `pg:${p + 1}${tok}` });
  const rows = [];
  if (nav.length) rows.push(nav);
  const info = t(lang, "page", {
    a: p * size + 1,
    b: Math.min(total, (p + 1) * size),
    n: total,
  });
  return tg.send(env, chatId, `<i>${info}</i>`, {
    reply_markup: rows.length ? { inline_keyboard: rows } : undefined,
  });
}
