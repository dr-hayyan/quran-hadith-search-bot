// Telegram webhook handler: onboarding, Qur'an search, hadith search, voice.
import * as db from "./store.js";
import * as tg from "./telegram.js";
import { t, langName, arabicName } from "./i18n.js";
import { sourceBlock } from "./source.js";
import { transName } from "./transnames.js";
import { transcribe } from "./voice.js";

const PAGE_SIZE_DEFAULT = 5;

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
    if (request.method === "GET" && secret && url.pathname === `/selftest/${secret}`) {
      // a cheap proof that the live Worker answers from the data it should:
      // counts only, behind the same secret as the webhook
      const words = ["كنتم", "النيات", "عيسى", "النساء", "الصلاة"];
      const out = [];
      for (const w of words) {
        const r = await db.searchQuran(env, w);
        out.push(`${w}:${r.total}`);
      }
      const h = await db.searchHadith(env, "النيات");
      const s = await db.stats(env);
      const ed = await db.editionInfo(env, "arabic_yaseer");
      const tr = await db.translationsFor(env, "arabic_yaseer", 1);
      const aya1 = tr && tr["1"] && tr["1"][0] ? tr["1"][0].slice(0, 24) : "MISSING";
      const ht = await db.hadithTranslation(env, "en", 1751);
      const store = env.ASSETS && env.USE_D1 !== "1" ? "static" : "d1";
      return new Response(
        `store=${store} verses=${s.verses} hadiths=${s.hadiths} editions=${s.translations}` +
          ` | ${out.join(" ")} | hadith:${h.rows.length}` +
          ` | edition=${ed ? ed.key : "MISSING"} suras=${tr ? Object.keys(tr).length : 0} aya1=${aya1}` +
          ` | hadithTr=${ht ? ht.text.slice(0, 20) : "MISSING"}`,
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }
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
  try {
    if (update.callback_query) return await onCallback(env, update.callback_query);
    if (update.message) return await onMessage(env, update.message);
  } catch (e) {
    // never leave the user with silence: say something in Arabic and log why
    console.log("handler failed", String(e && e.stack || e).slice(0, 400));
    const chatId = (update.message && update.message.chat && update.message.chat.id) ||
      (update.callback_query && update.callback_query.message && update.callback_query.message.chat.id);
    if (chatId) {
      try {
        await tg.send(env, chatId, t("ar", "error"));
      } catch {}
    }
  }
}

// A permanent bottom keyboard, so the user can always get back to the menu.
const MENU_KEYBOARD = {
  keyboard: [[{ text: "🏠 القائمة الرئيسية" }], [{ text: "🌐 تغيير اللغة" }, { text: "📖 تغيير الترجمة" }]],
  resize_keyboard: true,
  is_persistent: true,
};

async function sendMenuKeyboard(env, chatId) {
  return tg.send(env, chatId, t("ar", "menu_hint"), { reply_markup: MENU_KEYBOARD });
}

// The bot's own interface is Arabic for everyone; `user.iso` only picks the
// language of the translation shown under each verse.
function langOf() {
  return "ar";
}

// ---------------------------------------------------------------- messages
async function onMessage(env, msg) {
  const chatId = msg.chat.id;
  const uid = msg.from && msg.from.id;
  if (!uid) return;
  let user = await db.upsertUserKV(env, uid);
  const lang = langOf(user);
  const text = (msg.text || "").trim();

  if (text === "🏠 القائمة الرئيسية") {
    // the bottom button is a switch: a press hides the keyboard, the inline
    // «القائمة الرئيسية» under a verse brings it back
    await tg.send(env, chatId, t(lang, "keyboard_hidden"), { reply_markup: { remove_keyboard: true } });
    return showLanguages(env, chatId, 0, lang);
  }
  if (text === "🌐 تغيير اللغة") {
    return showLanguages(env, chatId, 0, lang);
  }
  if (text === "📖 تغيير الترجمة") {
    return showTranslations(env, chatId, user.iso || "ar", lang);
  }

  if (text.startsWith("/")) {
    const cmd = text.split(/[\s@]/)[0].toLowerCase();
    if (cmd === "/start") {
      await sendMenuKeyboard(env, chatId);
      return showLanguages(env, chatId, 0, lang);
    }
    if (cmd === "/language" || cmd === "/lang") return showLanguages(env, chatId, 0, lang);
    if (cmd === "/translation") return showTranslations(env, chatId, user.iso || "ar", lang);
    if (cmd === "/stats") {
      const s = await db.stats(env);
      const langs = await db.languageList(env);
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

// ---------------------------------------------------------------- hadith
async function sendHadiths(env, chatId, user, query, limit = 3) {
  const lang = langOf(user);
  const iso = user.iso || "ar";
  const h = await db.searchHadith(env, query);
  if (!h.rows || !h.rows.length) return tg.send(env, chatId, t(lang, "not_found"));
  await tg.send(env, chatId, t(lang, "hadith_title", { q: tg.escapeHtml(query) }));
  for (const row of h.rows.slice(0, limit)) {
    const head = [row.grade, row.attribution].filter(Boolean).join(" — ");
    const tr = iso !== "ar" ? await db.hadithTranslation(env, iso, row.id) : null;
    const arabic = String(row.text || "").trim();
    const ref = String(row.number || "").trim();
    // one code block per hadith: the Arabic, the translation and the source
    const block = [arabic];
    if (tr && tr.text) block.push("", "----", "", truncate(tr.text, 2600));
    if (ref) block.push("", "___", "", "-----", ref);
    const chunks = splitText(block.join("\n"), 3200);
    const copies = { only: arabic, source: hadithSourceText(row, tr) };
    const keyboard = {
      inline_keyboard: [
        [
          copyButton(t(lang, "copy_hadith_only"), copies.only, `cp:h:${row.id}:o`),
          copyButton(t(lang, "copy_hadith_source"), copies.source, `cp:h:${row.id}:s`),
        ],
      ],
    };
    for (let i = 0; i < chunks.length; i++) {
      const label = i === 0 ? `🕌 <b>${tg.escapeHtml(head || t(lang, "hadith_head"))}</b>\n` : "";
      const last = i === chunks.length - 1;
      await tg.send(env, chatId, `${label}<pre>${tg.escapeHtml(chunks[i])}</pre>`, last ? { reply_markup: keyboard } : undefined);
    }
  }
}

// ---------------------------------------------------------------- onboarding
async function showLanguages(env, chatId, page, lang, messageId) {
  const list = await db.languageList(env);
  const perPage = 12;
  const pages = Math.max(1, Math.ceil(list.length / perPage));
  const p = Math.min(Math.max(0, page), pages - 1);
  const slice = list.slice(p * perPage, p * perPage + perPage);
  const rows = [];
  for (let i = 0; i < slice.length; i += 2) {
    const row = slice.slice(i, i + 2).map((l) => ({
      text: `${arabicName(l.iso)} (${l.n})`,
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
  const list = await db.translationsByIso(env, iso);
  if (!list.length) return showLanguages(env, chatId, 0, lang, messageId);
  const rows = list.map((tr) => [
    { text: shortTitle(tr.title), callback_data: `T:${tr.key}` },
  ]);
  rows.push([{ text: t(lang, "back"), callback_data: "Lp:0" }]);
  const body = `${t(lang, "choose_tr")}\n\n🌐 <b>${tg.escapeHtml(arabicName(iso))}</b>`;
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
    await tg.answerCallback(env, cq.id, arabicName(arg));
    return showTranslations(env, chatId, arg, lang, messageId);
  }
  if (kind === "T") {
    const row = await db.editionInfo(env, arg);
    if (!row) return tg.answerCallback(env, cq.id, t(lang, "error"));
    await db.saveUserKV(env, uid, { tkey: row.key, iso: row.iso, tmp: null });
    user.tkey = row.key;
    user.iso = row.iso;
    await tg.answerCallback(env, cq.id);
    const fresh = await db.getUserKV(env, uid);
    return tg.send(
      env,
      chatId,
      t(langOf(fresh), "saved", { lang: arabicName(row.iso), tr: tg.escapeHtml(row.title) })
    );
  }
  if (kind === "h") {
    await tg.answerCallback(env, cq.id);
    const [, tok] = splitOnce(arg);
    const fresh = (await db.getUserKV(env, uid)) || user;
    let state = null;
    try {
      state = JSON.parse(fresh.tmp || "null");
    } catch {
      state = null;
    }
    const query = tok ? unb64url(tok) : state && state.q;
    if (!query) return;
    await tg.call(env, "sendChatAction", { chat_id: chatId, action: "typing" });
    return sendHadiths(env, chatId, fresh, query);
  }
  if (kind === "menu") {
    await tg.answerCallback(env, cq.id);
    await sendMenuKeyboard(env, chatId);
    return showLanguages(env, chatId, 0, lang);
  }
  if (kind === "cp") {
    await tg.answerCallback(env, cq.id);
    const [what, idStr, mode, key] = arg.split(":");
    const fresh = (await db.getUserKV(env, uid)) || user;
    const payload = await copyPayload(env, fresh, what, Number(idStr), mode, key || null);
    if (!payload) return;
    // the verse copy is meant to read as one foreign block, so no hint line
    if (mode !== "f") await tg.send(env, chatId, `<i>${t(lang, "long_copy_hint")}</i>`);
    return tg.send(env, chatId, `<pre>${tg.escapeHtml(truncate(payload, 3800))}</pre>`);
  }
  if (kind === "vn") {
    const [idStr, dir, key] = arg.split(":");
    const cur = (await db.verseRows(env, [Number(idStr)]))[0];
    if (!cur) return tg.answerCallback(env, cq.id);
    const targetId = dir === "n" ? cur.id + 1 : cur.id - 1;
    const target = targetId > 0 ? (await db.verseRows(env, [targetId]))[0] : null;
    if (!target || target.sura !== cur.sura) {
      return tg.answerCallback(
        env,
        cq.id,
        dir === "n" ? t(lang, "last_verse") : t(lang, "first_verse")
      );
    }
    await tg.answerCallback(env, cq.id);
    const info = key ? await db.editionInfo(env, key) : null;
    return renderVerse(env, chatId, lang, target, key || user.tkey, (info && info.iso) || user.iso || "ar");
  }
  if (kind === "vt") {
    await tg.answerCallback(env, cq.id);
    const [idStr, key] = splitOnce(arg);
    const langs = await db.languageList(env);
    const rows = [];
    for (let i = 0; i < Math.min(langs.length, 12); i += 2) {
      rows.push(
        langs.slice(i, i + 2).map((l) => ({
          text: `${arabicName(l.iso)} (${l.n})`,
          callback_data: `vtl:${idStr}:${l.iso}:0`,
        }))
      );
    }
    if (langs.length > 12) {
      rows.push([{ text: "…", callback_data: `vtl:${idStr}:*:12` }]);
    }
    return tg.send(env, chatId, t(lang, "choose_lang_verse"), {
      reply_markup: { inline_keyboard: rows },
    });
  }
  if (kind === "vtl") {
    await tg.answerCallback(env, cq.id);
    const [idStr, iso, pageStr] = arg.split(":");
    const page = Number(pageStr) || 0;
    if (iso === "*") {
      // the rest of the languages, twelve at a time
      const langs = await db.languageList(env);
      const slice = langs.slice(page, page + 12);
      const rows = [];
      for (let i = 0; i < slice.length; i += 2) {
        rows.push(
          slice.slice(i, i + 2).map((l) => ({
            text: `${arabicName(l.iso)} (${l.n})`,
            callback_data: `vtl:${idStr}:${l.iso}:0`,
          }))
        );
      }
      const nav = [];
      if (page > 0) nav.push({ text: "◀️", callback_data: `vtl:${idStr}:*:${page - 12}` });
      if (page + 12 < langs.length)
        nav.push({ text: "▶️", callback_data: `vtl:${idStr}:*:${page + 12}` });
      if (nav.length) rows.push(nav);
      return tg.send(env, chatId, t(lang, "choose_lang_verse"), {
        reply_markup: { inline_keyboard: rows },
      });
    }
    const list = await db.translationsByIso(env, iso);
    if (!list.length) return tg.send(env, chatId, t(lang, "error"));
    const rows = list
      .slice(0, 40)
      .map((tr) => [{ text: shortTitle(tr.title), callback_data: `vts:${idStr}:${tr.key}` }]);
    return tg.send(env, chatId, `${t(lang, "choose_tr_verse")}\n\n🌐 <b>${arabicName(iso)}</b>`, {
      reply_markup: { inline_keyboard: rows },
    });
  }
  if (kind === "vts") {
    await tg.answerCallback(env, cq.id);
    const [idStr, key] = splitOnce(arg);
    const v = (await db.verseRows(env, [Number(idStr)]))[0];
    if (!v) return;
    const info = await db.editionInfo(env, key);
    if (!info) return;
    return renderVerse(env, chatId, lang, v, key, info.iso || "ar");
  }
  if (kind === "pt") {
    await tg.answerCallback(env, cq.id);
    const [pageStr] = splitOnce(arg);
    const fresh = (await db.getUserKV(env, uid)) || user;
    const list = await db.translationsByIso(env, fresh.iso || "ar");
    if (!list.length) return tg.send(env, chatId, t(lang, "error"));
    const rows = list
      .slice(0, 40)
      .map((tr) => [{ text: shortTitle(tr.title), callback_data: `pts:${pageStr}:${tr.key}` }]);
    return tg.send(env, chatId, t(lang, "choose_tr_page"), {
      reply_markup: { inline_keyboard: rows },
    });
  }
  if (kind === "pts") {
    await tg.answerCallback(env, cq.id);
    const [pageStr, key] = splitOnce(arg);
    const info = await db.editionInfo(env, key);
    if (!info) return;
    await db.saveUserKV(env, uid, { tkey: key, iso: info.iso });
    const fresh = (await db.getUserKV(env, uid)) || user;
    let state = null;
    try {
      state = JSON.parse(fresh.tmp || "null");
    } catch {
      state = null;
    }
    if (!state || !state.ids || !state.ids.length) return;
    return sendVersePage(env, chatId, fresh, state, Number(pageStr) || 0);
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
      const res = await db.searchQuran(env, query);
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
  const res = await db.searchQuran(env, query);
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
    await sendVersePage(env, chatId, user, state, 0);
    // the words were not all in one verse: the phrase may well be a hadith
    if (res.partial) {
      const s2 = await db.stats(env);
      if (s2.hadiths > 0) {
        const h = await db.searchHadith(env, query);
        if (h.rows && h.rows.length) return sendHadiths(env, chatId, user, query);
      }
    }
    return;
  }

  const s = await db.stats(env);
  if (s.hadiths > 0) {
    const h = await db.searchHadith(env, query);
    if (h.rows && h.rows.length) return sendHadiths(env, chatId, user, query);
  }
  const tok = b64url(query).slice(0, 34);
  await tg.send(
    env,
    chatId,
    `${t(lang, "no_results", { q: tg.escapeHtml(query) })}\n\n${t(lang, "no_results_hint")}` +
      (s.hadiths === 0 ? `\n\n<i>${t(lang, "hadith_empty")}</i>` : ""),
    {
      reply_markup: {
        inline_keyboard: [[{ text: t(lang, "search_hadiths"), callback_data: `h:0:${tok}` }]],
      },
    }
  );
}

function quranLink(iso, sura, aya) {
  const code = iso || "ar";
  return `https://quran.com/${encodeURIComponent(code)}/${sura}/${aya}`;
}

// One message per verse, in the shape Hossam set:
//   Arabic sura line, the Uthmani verse, ---- , the translation, ___ ,
//   the sura line in the translation's language, ----- , the source block.
// Only the Arabic header stays Arabic; everything below the translation is
// written in the chosen translation's language.
function fill(tpl, vars) {
  let out = String(tpl || "");
  for (const [k, v] of Object.entries(vars || {})) out = out.replaceAll(`{${k}}`, String(v));
  return out;
}

const COPY_LIMIT = 256; // Telegram copies at most 256 characters from a button

// «نسخ مع المصدر» copies the translation and the full source, never the
// Arabic text: the Arabic is what the reader already has in front of him.
function verseSourceText({ trText, suraSrc, sura, aya, trTitle, iso }) {
  const src = sourceBlock(iso);
  const out = [];
  if (trText) out.push(truncate(trText, 2400), "----");
  out.push(fill(src.sura, { sura: suraSrc, n: sura, aya }), "", "-----");
  out.push(src.src, src.desc);
  if (trTitle) out.push(fill(src.tr, { title: trTitle }));
  out.push(src.link, quranLink(iso, sura, aya));
  return out.join("\n");
}

function hadithSourceText(row, tr) {
  const out = [];
  if (tr && tr.text) out.push(truncate(tr.text, 2600), "----");
  if (tr && (tr.grade || tr.attribution)) {
    out.push([tr.grade, tr.attribution].filter(Boolean).join(" — "), "");
  }
  if (row.number) out.push(String(row.number).trim());
  return out.join("\n");
}

async function currentTranslation(env, user, iso) {
  let tkey = user.tkey;
  let trTitle = null;
  if (!tkey) {
    const list = await db.translationsByIso(env, iso);
    if (list.length) {
      tkey = list[0].key;
      trTitle = list[0].title;
    }
  } else {
    const row = await db.editionInfo(env, tkey);
    trTitle = row && row.title;
  }
  return { tkey, trTitle };
}

// rebuild the copy text for a button pressed later: the translation may have
// changed since the message was sent
async function copyPayload(env, user, kind, id, mode, forcedKey) {
  const iso = user.iso || "ar";
  if (kind === "v") {
    const v = (await db.verseRows(env, [id]))[0];
    if (!v) return null;
    if (mode === "o") return v.text;
    const suraAr = (await db.suraName(env, "ar", v.sura)) || `سورة ${v.sura}`;
    const suraSrc = iso === "ar" ? suraAr : (await db.suraName(env, iso, v.sura)) || suraAr;
    const picked = forcedKey
      ? {
          tkey: forcedKey,
          trTitle:
            iso === "ar"
              ? (await db.editionInfo(env, forcedKey))?.title
              : transName(forcedKey, (await db.editionInfo(env, forcedKey))?.title),
        }
      : await currentTranslation(env, user, iso);
    const { tkey, trTitle } = picked;
    let trText = null;
    if (tkey) {
      const map = await db.translationsFor(env, tkey, v.sura);
      const entry = map && map[String(v.aya)];
      trText = entry && entry[0] ? entry[0] : null;
    }
    if (mode === "f") {
      // the copy follows the edition the verse was rendered with, not the
      // default chosen in /start: the button carries that edition's key
      const key = forcedKey || user.tkey;
      const info = key ? await db.editionInfo(env, key) : null;
      const useIso = (info && info.iso) || iso;
      const suraAr2 = (await db.suraName(env, "ar", v.sura)) || `سورة ${v.sura}`;
      const suraSrc2 =
        useIso === "ar" ? suraAr2 : (await db.suraName(env, useIso, v.sura)) || suraAr2;
      let text2 = trText;
      if (key) {
        const map = await db.translationsFor(env, key, v.sura);
        const e2 = map && map[String(v.aya)];
        text2 = e2 && e2[0] ? e2[0] : text2;
      }
      const title2 =
        useIso === "ar" ? (info && info.title) || trTitle : transName(key, (info && info.title) || trTitle);
      return foreignBody(useIso, text2, suraSrc2, v.sura, v.aya, title2);
    }
    return verseSourceText({ trText, suraSrc, sura: v.sura, aya: v.aya, trTitle, iso });
  }
  const row = await db.hadithById(env, id);
  if (!row) return null;
  if (mode === "o") return String(row.text || "").trim();
  const tr = iso !== "ar" ? await db.hadithTranslation(env, iso, id) : null;
  return hadithSourceText(row, tr);
}

// A copy button copies directly when Telegram allows the length; for longer
// text it becomes a normal button that sends the text as one block to copy.
function copyButton(label, text, callback) {
  if (text.length <= COPY_LIMIT) return { text: label, copy_text: { text } };
  return { text: label, callback_data: callback };
}

// Labels for the copy button, in the translation's own language.
const COPY_LABEL = {
  ar: "نسخ الآية",
  en: "Copy verse",
  es: "Copiar versículo",
  pt: "Copiar versículo",
  fr: "Copier le verset",
  de: "Vers kopieren",
  tr: "Ayeti kopyala",
  id: "Salin ayat",
  ru: "Копировать аят",
  ur: "آیت کاپی کریں",
  fa: "کپی آیه",
  bn: "আয়াত কপি করুন",
  hi: "आयत कॉपी करें",
  zh: "复制经文",
  sw: "Nakili aya",
};
const copyLabel = (iso) => COPY_LABEL[String(iso || "").toLowerCase()] || COPY_LABEL.en;

// Navigation and per-verse translation buttons, in the translation's language.
const VERSE_BUTTONS = {
  ar: { prev: "⬅️ السابق", next: "التالي ➡️", change: "🌐 تغيير الترجمة" },
  en: { prev: "⬅️ Previous", next: "Next ➡️", change: "🌐 Change translation" },
  es: { prev: "⬅️ Anterior", next: "Siguiente ➡️", change: "🌐 Cambiar traducción" },
  pt: { prev: "⬅️ Anterior", next: "Próximo ➡️", change: "🌐 Mudar tradução" },
  fr: { prev: "⬅️ Précédent", next: "Suivant ➡️", change: "🌐 Changer la traduction" },
  de: { prev: "⬅️ Zurück", next: "Weiter ➡️", change: "🌐 Übersetzung ändern" },
  tr: { prev: "⬅️ Önceki", next: "Sonraki ➡️", change: "🌐 Çeviriyi değiştir" },
  id: { prev: "⬅️ Sebelumnya", next: "Berikutnya ➡️", change: "🌐 Ganti terjemahan" },
  ru: { prev: "⬅️ Предыдущий", next: "Следующий ➡️", change: "🌐 Сменить перевод" },
  ur: { prev: "⬅️ پچھلی", next: "اگلی ➡️", change: "🌐 ترجمہ بدلیں" },
  sw: { prev: "⬅️ Iliyotangulia", next: "Inayofuata ➡️", change: "🌐 Badilisha tafsiri" },
  fa: { prev: "⬅️ قبلی", next: "بعدی ➡️", change: "🌐 تغییر ترجمه" },
  bn: { prev: "⬅️ পূর্ববর্তী", next: "পরবর্তী ➡️", change: "🌐 অনুবাদ পরিবর্তন" },
  hi: { prev: "⬅️ पिछला", next: "अगला ➡️", change: "🌐 अनुवाद बदलें" },
  zh: { prev: "⬅️ 上一节", next: "下一节 ➡️", change: "🌐 更换翻译" },
};
const verseButtons = (iso) => VERSE_BUTTONS[String(iso || "").toLowerCase()] || VERSE_BUTTONS.en;

// The controls under a result follow the translation's language too.
const UI_LABELS = {
  ar: { home: "🏠 القائمة الرئيسية", change: "🌐 تغيير الترجمة", hadith: "🔎 ابحث في الأحاديث", prev: "⬅️ السابق", next: "التالي ➡️" },
  en: { home: "🏠 Main menu", change: "🌐 Change translation", hadith: "🔎 Search the hadiths", prev: "⬅️ Previous", next: "Next ➡️" },
  es: { home: "🏠 Menú principal", change: "🌐 Cambiar traducción", hadith: "🔎 Buscar en los hadices", prev: "⬅️ Anterior", next: "Siguiente ➡️" },
  pt: { home: "🏠 Menu principal", change: "🌐 Mudar tradução", hadith: "🔎 Buscar nos hadices", prev: "⬅️ Anterior", next: "Próximo ➡️" },
  fr: { home: "🏠 Menu principal", change: "🌐 Changer la traduction", hadith: "🔎 Chercher dans les hadiths", prev: "⬅️ Précédent", next: "Suivant ➡️" },
  de: { home: "🏠 Hauptmenü", change: "🌐 Übersetzung ändern", hadith: "🔎 Hadithe durchsuchen", prev: "⬅️ Zurück", next: "Weiter ➡️" },
  tr: { home: "🏠 Ana menü", change: "🌐 Çeviriyi değiştir", hadith: "🔎 Hadislerde ara", prev: "⬅️ Önceki", next: "Sonraki ➡️" },
  id: { home: "🏠 Menu utama", change: "🌐 Ganti terjemahan", hadith: "🔎 Cari hadis", prev: "⬅️ Sebelumnya", next: "Berikutnya ➡️" },
  ru: { home: "🏠 Главное меню", change: "🌐 Сменить перевод", hadith: "🔎 Поиск по хадисам", prev: "⬅️ Предыдущий", next: "Следующий ➡️" },
  ur: { home: "🏠 مرکزی فہرست", change: "🌐 ترجمہ بدلیں", hadith: "🔎 احادیث میں تلاش", prev: "⬅️ پچھلی", next: "اگلی ➡️" },
  sw: { home: "🏠 Menyu kuu", change: "🌐 Badilisha tafsiri", hadith: "🔎 Tafuta katika hadithi", prev: "⬅️ Iliyotangulia", next: "Inayofuata ➡️" },
};
const uiLabels = (iso) => UI_LABELS[String(iso || "").toLowerCase()] || UI_LABELS.en;

// Arabic-Indic digits for the Arabic block, so it matches the rest of the text.
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const arDigits = (v) => String(v).replace(/[0-9]/g, (d) => AR_DIGITS[Number(d)]);

// The block that gets copied, in the shape Hossam set:
//   translation, ___, the reference line, ----- , the source block, the link.
// Every label comes from the source's own per-language catalogue.
// Some editions prefix each verse with its number ("52. ..."). The copy block
// starts with the translation itself, so that prefix goes.
function stripAyaNumber(text, aya) {
  const m = String(text || "").match(/^\s*\(?(\d{1,3})\)?[.\-–:]?\s+/);
  if (m && Number(m[1]) === Number(aya)) return String(text).slice(m[0].length);
  return String(text || "");
}

function foreignBody(iso, trText, suraSrc, sura, aya, trTitle) {
  const src = sourceBlock(iso);
  const out = [];
  if (trText) out.push(stripAyaNumber(trText, aya).trim(), "", "___", "");
  out.push(fill(src.sura, { sura: suraSrc, n: sura, aya }), "", "-----", src.src, src.desc);
  if (trTitle) out.push(fill(src.tr, { title: trTitle }));
  out.push(src.link, quranLink(iso, sura, aya));
  return out.join("\n");
}

function verseMessages(lang, { id, suraAr, suraSrc, sura, aya, arabic, trText, trTitle, tkey, iso }) {
  // the Arabic block never joins the copied text: it is its own message
  const head = `<b>${tg.escapeHtml(t(lang, "verse_head", { sura: suraAr, aya }))}</b>`;
  const arabicMsg = `${head}\n\n﴿${tg.escapeHtml(arabic)}﴾\n____`;

  const body = foreignBody(iso, trText, suraSrc, sura, aya, trTitle);
  const foreignMsg = `<pre>${tg.escapeHtml(truncate(body, 3600))}</pre>`;
  const keyboard = {
    inline_keyboard: [
      [
        copyButton(t(lang, "copy_verse"), body, `cp:v:${id}:f:${tkey}`),
        { text: t(lang, "change_translation"), callback_data: `vt:${id}:${tkey}` },
      ],
      [
        { text: t(lang, "prev"), callback_data: `vn:${id}:p:${tkey}` },
        { text: t(lang, "next"), callback_data: `vn:${id}:n:${tkey}` },
      ],
    ],
  };
  return [{ text: arabicMsg }, { text: foreignMsg, keyboard }];
}

async function renderVerse(env, chatId, lang, v, tkey, iso) {
  const suraAr = (await db.suraName(env, "ar", v.sura)) || `سورة ${v.sura}`;
  const suraSrc = iso === "ar" ? suraAr : (await db.suraName(env, iso, v.sura)) || suraAr;
  let trText = null;
  if (tkey) {
    const data = await db.translationsFor(env, tkey, v.sura);
    const entry = data && data[String(v.aya)];
    trText = entry && entry[0] ? entry[0] : null;
  }
  const title = tkey ? (await db.editionInfo(env, tkey))?.title : null;
  const built = verseMessages(lang, {
    id: v.id,
    suraAr,
    suraSrc,
    sura: v.sura,
    aya: v.aya,
    arabic: v.text,
    trText,
    trTitle: iso === "ar" ? title : transName(tkey, title),
    tkey,
    iso,
  });
  await tg.send(env, chatId, built[0].text);
  return tg.send(env, chatId, built[1].text, { reply_markup: built[1].keyboard });
}

async function sendVersePage(env, chatId, user, state, page) {
  const lang = langOf(user);
  const size = PAGE_SIZE_DEFAULT;
  const ids = state.ids.slice(page * size, page * size + size);
  if (!ids.length) return showPage(env, chatId, user.uid, user, page);
  const iso = user.iso || "ar";
  let tkey = user.tkey;
  let trTitle = null;
  if (!tkey) {
    // the choice could not be stored (write limits): use the first translation of the language
    const list = await db.translationsByIso(env, iso);
    if (list.length) {
      tkey = list[0].key;
      trTitle = list[0].title;
    }
  } else {
    const row = await db.editionInfo(env, tkey);
    trTitle = row && row.title;
  }
  const rows = await db.verseRows(env, ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const trCache = new Map();
  const nameCache = new Map();
  for (const id of ids) {
    const v = byId.get(id);
    if (!v) continue;
    if (!nameCache.has(v.sura)) {
      const ar = (await db.suraName(env, "ar", v.sura)) || `سورة ${v.sura}`;
      const local = iso === "ar" ? ar : (await db.suraName(env, iso, v.sura)) || ar;
      nameCache.set(v.sura, { ar, local });
    }
    const names = nameCache.get(v.sura);
    if (!trCache.has(v.sura)) {
      trCache.set(v.sura, await db.translationsFor(env, tkey, v.sura));
    }
    const suraData = trCache.get(v.sura);
    const entry = suraData && suraData[String(v.aya)];
    const trText = entry && entry[0] ? entry[0] : null;
    const built = verseMessages(lang, {
      id: v.id,
      suraAr: names.ar,
      suraSrc: names.local,
      sura: v.sura,
      aya: v.aya,
      arabic: v.text,
      trText,
      trTitle: iso === "ar" ? trTitle : transName(tkey, trTitle),
      tkey,
      iso,
    });
    const isLast = id === ids[ids.length - 1];
    if (isLast && state.ids.length <= size) {
      // one page of results: the page controls ride on the last verse message
      built[1].keyboard.inline_keyboard.push([
        { text: t(lang, "menu_home"), callback_data: "menu" },
        { text: t(lang, "search_hadiths"), callback_data: state.t ? `h:0:${state.t}` : "noop" },
      ]);
    }
    await tg.send(env, chatId, built[0].text);
    await tg.send(env, chatId, built[1].text, { reply_markup: built[1].keyboard });
  }
  return showPage(env, chatId, user.uid, user, page);
}

function splitText(text, size) {
  const out = [];
  let rest = String(text || "").trim();
  while (rest.length > size) {
    const window = rest.slice(0, size);
    const cut = window.lastIndexOf(" ");
    const at = cut > size * 0.6 ? cut : size;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out.length ? out : [""];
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
  const size = PAGE_SIZE_DEFAULT;
  const total = state.ids.length;
  const pages = Math.ceil(total / size);
  const p = Math.min(Math.max(0, page), pages - 1);
  if (page !== p) return sendVersePage(env, chatId, fresh, state, p);

  const tok = state.t ? `:${state.t}` : "";
  const rows = [];
  const nav = [];
  if (p > 0) nav.push({ text: t(lang, "prev"), callback_data: `pg:${p - 1}${tok}` });
  if (p < pages - 1) nav.push({ text: t(lang, "next"), callback_data: `pg:${p + 1}${tok}` });
  if (nav.length) rows.push(nav);
  rows.push([
    { text: t(lang, "menu_home"), callback_data: "menu" },
    { text: t(lang, "change_translation"), callback_data: `pt:${p}${tok}` },
  ]);
  if (state.t) rows.push([{ text: t(lang, "search_hadiths"), callback_data: `h:0:${state.t}` }]);
  const a = p * size + 1;
  const b = Math.min(total, (p + 1) * size);
  if (pages === 1) return; // the verse messages already carry their own buttons
  const info = t(lang, "page", { a, b, n: total });
  return tg.send(env, chatId, `<i>${info}</i>`, {
    reply_markup: rows.length ? { inline_keyboard: rows } : undefined,
  });
}
