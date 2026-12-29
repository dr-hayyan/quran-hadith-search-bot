// Thin Telegram Bot API client.
const API = "https://api.telegram.org";

export async function call(env, method, payload = {}) {
  const res = await fetch(`${API}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false };
  }
  if (!data.ok) console.log("tg error", method, JSON.stringify(data).slice(0, 300));
  return data;
}

export function send(env, chatId, text, extra = {}) {
  return call(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

export function edit(env, chatId, messageId, text, extra = {}) {
  return call(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

export function answerCallback(env, id, text) {
  return call(env, "answerCallbackQuery", { callback_query_id: id, text });
}

export async function downloadFile(env, fileId) {
  const info = await call(env, "getFile", { file_id: fileId });
  if (!info.ok) return null;
  const url = `${API}/file/bot${env.BOT_TOKEN}/${info.result.file_path}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  return { bytes: buf, path: info.result.file_path };
}

export function escapeHtml(text) {
  return String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
