// Speech to text with the Gemini API (free tier). Returns "" when unavailable.
const MODELS = ["gemini-2.5-flash", "gemini-2.0-flash"];

const PROMPT =
  "Transcribe this audio exactly as spoken, in its original language and script. " +
  "Return only the transcription text, with no notes, no translation and no punctuation commentary. " +
  "If the audio is empty or unintelligible, return an empty string.";

function base64(bytes) {
  let binary = "";
  const arr = new Uint8Array(bytes);
  const step = 0x8000;
  for (let i = 0; i < arr.length; i += step) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + step));
  }
  return btoa(binary);
}

export async function transcribe(env, bytes, mimeType = "audio/ogg") {
  if (!env.GEMINI_API_KEY) return { text: "", error: "no_key" };
  const payload = {
    contents: [
      {
        role: "user",
        parts: [{ text: PROMPT }, { inline_data: { mime_type: mimeType, data: base64(bytes) } }],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 512 },
  };
  let lastError = "";
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        lastError = JSON.stringify(data).slice(0, 200);
        continue;
      }
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || "").join(" ").trim();
      return { text };
    } catch (e) {
      lastError = String(e);
    }
  }
  return { text: "", error: lastError || "failed" };
}
