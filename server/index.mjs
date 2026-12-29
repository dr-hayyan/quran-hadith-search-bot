// Node server adapter: runs the same Worker code on a normal host (VPS, panel
// hosting, Docker) with a SQLite file instead of Cloudflare D1.
//
//   node server/index.mjs
//
// Environment:
//   BOT_TOKEN, WEBHOOK_SECRET, GROQ_API_KEY, DEEPGRAM_API_KEY
//   DB_PATH   path to the sqlite database (default ./data/quran.sqlite)
//   PORT      listen port (default 8080)

import http from "node:http";
import fs from "node:fs";
import process from "node:process";

const DB_PATH = process.env.DB_PATH || "./data/quran.sqlite";
const PORT = Number(process.env.PORT || 8080);

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  console.error("node:sqlite is not available in this Node version (need Node 22.5+)");
  process.exit(1);
}

const file = new DatabaseSync(DB_PATH);

class Statement {
  constructor(sql) {
    this.sql = sql;
    this.args = [];
  }
  bind(...args) {
    this.args = args;
    return this;
  }
  async first() {
    return file.prepare(this.sql).get(...this.args) ?? null;
  }
  async all() {
    return { results: file.prepare(this.sql).all(...this.args) };
  }
  async run() {
    file.prepare(this.sql).run(...this.args);
    return { success: true };
  }
}

// tiny file-backed stand-in for the Workers KV binding
const KV_PATH = process.env.KV_PATH || "./data/kv.json";
let kvData = {};
try {
  kvData = JSON.parse(fs.readFileSync(KV_PATH, "utf8"));
} catch {}
function persist() {
  try {
    fs.writeFileSync(KV_PATH, JSON.stringify(kvData));
  } catch (e) {
    console.log("kv persist failed", String(e).slice(0, 80));
  }
}
const USERS = {
  async get(key) {
    return Object.prototype.hasOwnProperty.call(kvData, key) ? kvData[key] : null;
  },
  async put(key, value) {
    kvData[key] = value;
    persist();
  },
  async delete(key) {
    delete kvData[key];
    persist();
  },
};

// Workers AI is Cloudflare-only; on a normal host the chain falls through to Groq/Deepgram.
const env = {
  BOT_TOKEN: process.env.BOT_TOKEN || "",
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || "",
  GROQ_API_KEY: process.env.GROQ_API_KEY || "",
  DEEPGRAM_API_KEY: process.env.DEEPGRAM_API_KEY || "",
  DB: { prepare: (sql) => new Statement(sql) },
  USERS,
};

const { default: worker } = await import("../src/index.js");

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = `http://${req.headers.host || "localhost"}${req.url}`;
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
  });
  const pending = [];
  try {
    const response = await worker.fetch(request, env, {
      waitUntil: (p) => pending.push(p),
    });
    const text = await response.text();
    res.writeHead(response.status, {
      "content-type": response.headers.get("content-type") || "text/plain",
    });
    res.end(text);
  } catch (e) {
    console.error("handler error", e);
    res.writeHead(500).end("error");
  }
  Promise.all(pending).catch((e) => console.error("background", e));
});

server.listen(PORT, () => {
  console.log(`listening on ${PORT}, db ${DB_PATH}`);
  const secret = env.WEBHOOK_SECRET;
  console.log(`webhook path: /tg/${secret}`);
});
