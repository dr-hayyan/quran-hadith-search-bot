// Speech to text. Gemini first (it keeps the spoken language and script, so an
// Arabic recitation comes back in Arabic letters instead of a Latin
// transliteration), then Groq Whisper, then Cloudflare Workers AI, then
// Deepgram. All free tiers; each failure falls through to the next.

const PROMPT_LANG_HINT =
  "The audio is usually Arabic (Qur'an, hadith, or a short question), but may be in any language. " +
  "Transcribe exactly what is said, in its own language and script. Return only the text.";

function toBase64(bytes) {
  let binary = "";
  const arr = new Uint8Array(bytes);
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + step));
  }
  return btoa(binary);
}

async function viaGemini(env, bytes, mime) {
  if (!env.GEMINI_API_KEY) return "";
  const models = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
  const body = {
    contents: [
      {
        parts: [
          {
            text:
              "Transcribe this audio exactly as it is spoken, in its own language and script. " +
              "Arabic must stay in Arabic letters, never in Latin transliteration. " +
              "It is usually a Qur'an verse, a hadith, or a short question. " +
              "Return only the transcript, with no commentary.",
          },
          { inline_data: { mime_type: mime, data: toBase64(bytes) } },
        ],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 400 },
  };
  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
          body: JSON.stringify(body),
        }
      );
      if (!res.ok) {
        console.log("gemini stt failed", model, res.status, (await res.text()).slice(0, 160));
        continue;
      }
      const data = await res.json();
      const text = ((data.candidates || [])[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join(" ")
        .trim();
      if (text) return text;
    } catch (e) {
      console.log("gemini stt error", model, String(e).slice(0, 140));
    }
  }
  return "";
}

async function viaGroq(env, bytes, mime) {
  if (!env.GROQ_API_KEY) return "";
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mime }), "audio.ogg");
  form.append("model", "whisper-large-v3");
  form.append("response_format", "json");
  form.append("temperature", "0");
  // no forced language: forcing "ar" made Whisper transliterate other languages
  form.append("prompt", PROMPT_LANG_HINT);
  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: form,
  });
  if (!res.ok) {
    console.log("groq failed", res.status, (await res.text()).slice(0, 200));
    return "";
  }
  const data = await res.json();
  return (data.text || "").trim();
}

async function viaWorkersAi(env, bytes) {
  if (!env.AI) return "";
  const arr = [...new Uint8Array(bytes)];
  const b64 = toBase64(bytes);
  // Telegram voice notes arrive as OGG/Opus and the models are picky about the
  // container, so the same audio is retried as a byte array and as base64,
  // on both Whisper models, before giving up.
  const attempts = [];
  for (const model of ["@cf/openai/whisper-large-v3-turbo", "@cf/openai/whisper"]) {
    attempts.push([model, { audio: arr }]);
    attempts.push([model, { audio: b64 }]);
  }
  for (const [model, input] of attempts) {
    try {
      const out = await env.AI.run(model, input);
      const text = (out && (out.text || out.transcription)) || "";
      if (text.trim()) return text.trim();
      console.log("workers-ai empty", model, typeof input.audio);
    } catch (e) {
      console.log("workers-ai failed", model, String(e).slice(0, 160));
    }
  }
  return "";
}

async function viaDeepgram(env, bytes, mime) {
  if (!env.DEEPGRAM_API_KEY) return "";
  const res = await fetch(
    "https://api.deepgram.com/v1/listen?model=nova-2&detect_language=true&smart_format=true",
    {
      method: "POST",
      headers: {
        authorization: `Token ${env.DEEPGRAM_API_KEY}`,
        "content-type": mime,
      },
      body: bytes,
    }
  );
  if (!res.ok) {
    console.log("deepgram failed", res.status);
    return "";
  }
  const data = await res.json();
  const alt = data?.results?.channels?.[0]?.alternatives?.[0];
  return (alt?.transcript || "").trim();
}

export async function transcribe(env, bytes, mimeType = "audio/ogg") {
  const chain = [
    ["gemini", () => viaGemini(env, bytes, mimeType)],
    ["groq", () => viaGroq(env, bytes, mimeType)],
    ["workers-ai", () => viaWorkersAi(env, bytes)],
    ["deepgram", () => viaDeepgram(env, bytes, mimeType)],
  ];
  const tried = [];
  for (const [name, fn] of chain) {
    try {
      const text = await fn();
      if (text) return { text, engine: name };
      tried.push(name);
    } catch (e) {
      tried.push(name + ":error");
      console.log("stt error", name, String(e).slice(0, 160));
    }
  }
  return { text: "", error: tried.join(",") };
}

export const _unused = { PROMPT_LANG_HINT };
