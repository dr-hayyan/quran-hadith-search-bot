#!/usr/bin/env python3
"""Build the bot database from quranenc.com.

Downloads every translation published on QuranEnc (sqlite releases), the
Uthmanic Arabic text that ships with the API, sura names per language, and
writes:

  data/quran.sqlite   local database (used for local runs and tests)
  data/sql/*.sql      chunked SQL files for Cloudflare D1 import

Everything is derived from the source; nothing is typed by hand.
"""

import json
import os
import re
import sqlite3
import sys
import time
import urllib.request
import urllib.error
import zipfile
import io
from concurrent.futures import ThreadPoolExecutor

API = "https://quranenc.com/api/v1"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw")
OUT_DB = os.path.join(ROOT, "data", "quran.sqlite")
OUT_SQL_DIR = os.path.join(ROOT, "data", "sql")
CHUNK_BYTES = 3 * 1024 * 1024  # keep each D1 import file small


def get(url, tries=4, timeout=90):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "quran-search-bot/1.0"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (i + 1))
    raise RuntimeError(f"failed {url}: {last}")


def get_json(url):
    return json.loads(get(url).decode("utf-8"))


def download(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return path
    data = get(url)
    with open(path, "wb") as f:
        f.write(data)
    return path



RTL = {"ar", "fa", "ur", "ps", "he", "ug", "ku", "prs", "ckb", "sd", "dv"}


def site_catalog():
    """The full catalogue published on the site (more than the JSON API lists)."""
    cache = os.path.join(RAW, "site_index.json")
    if os.path.exists(cache):
        return json.load(open(cache, encoding="utf-8"))
    html = get("https://quranenc.com/ar").decode("utf-8", "replace")
    found = None
    for m in re.finditer(r"\[\{", html):
        start = m.start()
        depth, i = 0, start
        while i < len(html):
            c = html[i]
            if c == "[":
                depth += 1
            elif c == "]":
                depth -= 1
                if depth == 0:
                    break
            elif c == '"':
                i += 1
                while i < len(html) and html[i] != '"':
                    if html[i] == "\\":
                        i += 1
                    i += 1
            i += 1
        chunk = html[start:i + 1]
        if '"lang"' in chunk and '"items"' in chunk and len(chunk) > 5000:
            try:
                found = json.loads(chunk)
                break
            except Exception:  # noqa: BLE001
                continue
    if not found:
        raise RuntimeError("could not read the site catalogue")
    json.dump(found, open(cache, "w", encoding="utf-8"), ensure_ascii=False)
    return found


def fetch_via_api(key, path):
    """Some editions have no sqlite release; the JSON API still serves them."""
    rows = []
    for sura in range(1, 115):
        data = get_json(f"{API}/translation/sura/{key}/{sura}")["result"]
        for r in data:
            rows.append((int(r["id"]), int(r["sura"]), int(r["aya"]),
                         r.get("translation") or "", r.get("footnotes") or ""))
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE translations(id INTEGER PRIMARY KEY, sura INTEGER, aya INTEGER,"
               " translation TEXT, footnotes TEXT)")
    db.executemany("INSERT OR REPLACE INTO translations VALUES(?,?,?,?,?)", rows)
    db.commit()
    db.close()
    return len(rows)


# ---------------------------------------------------------------- normalisation
TASHKEEL = re.compile(
    "[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640\u08d3-\u08ff]"
)
SMALL = re.compile("[\u0670\u06e5\u06e6\u06e7]")
SMALL_MAP = {"\u0670": "\u0627", "\u06e5": "\u0648", "\u06e6": "\u064a", "\u06e7": "\u064a"}
ALEF = re.compile("[\u0622\u0623\u0625\u0627\u0671\u0672\u0673\u0675]")
NONWORD = re.compile(r"[^\w\s]", re.UNICODE)


def _finish(s):
    s = TASHKEEL.sub("", s)
    s = s.replace("\u0621", "")
    s = ALEF.sub("\u0627", s)          # alef forms -> ا
    s = s.replace("\u0649", "\u064a")  # ى -> ي
    s = s.replace("\u0626", "\u064a")  # ئ -> ي
    s = s.replace("\u0624", "\u0648")  # ؤ -> و
    s = s.replace("\u0629", "\u0647")  # ة -> ه
    s = s.replace("\u06cc", "\u064a").replace("\u06d0", "\u064a")
    s = s.replace("\u06a9", "\u0643")
    s = NONWORD.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return re.sub(r"(^|\s)(\S*)\u0648\u0647(?=\s|$)", "\\1\\2\u0627\u0647", s)


def norm(text):
    if not text:
        return ""
    return _finish(SMALL.sub("", text))


def norm_expanded(text):
    if not text:
        return ""
    return _finish(SMALL.sub(lambda m: SMALL_MAP.get(m.group(0), ""), text))


def tokens(text):
    return [t for t in norm(text).split(" ") if t]


# ---------------------------------------------------------------- main build
def main():
    os.makedirs(RAW, exist_ok=True)
    os.makedirs(OUT_SQL_DIR, exist_ok=True)

    print("· site catalogue")
    catalog = site_catalog()
    listing = []
    for lang in catalog:
        for it in lang["items"]:
            listing.append({
                "key": it["key"],
                "language_iso_code": lang["key"],
                "title": it["title"],
                "direction": "rtl" if lang["key"] in RTL else "ltr",
                "version": (it.get("version") or "").lstrip("Vv"),
                "last_update": 0,
                "database_uncompressed_url": f"https://quranenc.com/downloads/sqlite/{it['key']}.sqlite",
                "database_url": f"https://quranenc.com/downloads/sqlite/{it['key']}.zip",
            })
    print(f"  {len(listing)} translations, "
          f"{len({t['language_iso_code'] for t in listing})} languages")

    # --- Arabic Uthmani text (from the API, one sura request per sura)
    arabic = {}
    cache = os.path.join(RAW, "arabic.json")
    if os.path.exists(cache):
        arabic = json.load(open(cache, encoding="utf-8"))
    else:
        for sura in range(1, 115):
            data = get_json(f"{API}/translation/sura/english_saheeh/{sura}")["result"]
            for row in data:
                arabic[f"{row['sura']}:{row['aya']}"] = row["arabic_text"]
            if sura % 20 == 0:
                print(f"  arabic {sura}/114")
        json.dump(arabic, open(cache, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  arabic ayat: {len(arabic)}")

    # --- sura names per language
    isos = sorted({t["language_iso_code"] for t in listing} | {"ar", "en"})
    names = {}
    ncache = os.path.join(RAW, "names.json")
    if os.path.exists(ncache):
        names = json.load(open(ncache, encoding="utf-8"))
    else:
        for iso in isos:
            try:
                names[iso] = get_json(f"{API}/translations/sowar_names?iso_code={iso}")
            except Exception as e:  # noqa: BLE001
                print(f"  ! names {iso}: {e}")
        json.dump(names, open(ncache, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  sura-name languages: {len(names)}")

    # --- translation databases
    def fetch_tr(item):
        key = item["key"]
        path = os.path.join(RAW, f"{key}.sqlite")
        try:
            download(item["database_uncompressed_url"], path)
            return key, None
        except Exception as e:  # noqa: BLE001
            try:
                zpath = os.path.join(RAW, f"{key}.zip")
                download(item["database_url"], zpath)
                with zipfile.ZipFile(zpath) as z:
                    inner = [n for n in z.namelist() if n.endswith(".sqlite")][0]
                    with open(path, "wb") as f:
                        f.write(z.read(inner))
                return key, None
            except Exception as e2:  # noqa: BLE001
                try:
                    fetch_via_api(key, path)
                    return key, None
                except Exception as e3:  # noqa: BLE001
                    return key, f"{e} / {e2} / {e3}"

    print("· downloading translations")
    ok, bad = [], []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for i, (key, err) in enumerate(pool.map(fetch_tr, listing), 1):
            if err:
                bad.append((key, err))
            else:
                ok.append(key)
            if i % 20 == 0:
                print(f"  {i}/{len(listing)}")
    print(f"  ok {len(ok)}, failed {len(bad)}")
    for key, err in bad:
        print(f"  ! {key}: {err}")

    # --- build the database
    if os.path.exists(OUT_DB):
        os.remove(OUT_DB)
    db = sqlite3.connect(OUT_DB)
    db.executescript(SCHEMA)

    have = set(ok)
    db.executemany(
        "INSERT INTO trans(key,iso,title,direction,version,updated) VALUES(?,?,?,?,?,?)",
        [(t["key"], t["language_iso_code"], t["title"], t["direction"],
          t.get("version") or "", int(t.get("last_update") or 0))
         for t in listing if t["key"] in have],
    )
    db.executemany(
        "INSERT INTO sura_names(iso,sura,name) VALUES(?,?,?)",
        [(iso, int(s), name) for iso, m in names.items() for s, name in m.items()],
    )

    # verses + postings
    rows = []
    for key, text in arabic.items():
        sura, aya = (int(x) for x in key.split(":"))
        rows.append((sura * 1000 + aya, sura, aya, text, norm(text), norm_expanded(text)))
    rows.sort()
    db.executemany(
        "INSERT INTO verses(id,sura,aya,text,norm,norm2) VALUES(?,?,?,?,?,?)", rows
    )

    postings = {}
    for vid, sura, aya, text, n, n2 in rows:
        for tok in {t for t in (n + " " + n2).split(" ") if t}:
            postings.setdefault(tok, []).append(vid)
    db.executemany(
        "INSERT INTO postings(token,ids) VALUES(?,?)",
        [(tok, ",".join(str(v) for v in vids)) for tok, vids in postings.items()],
    )
    print(f"  postings: {len(postings)} tokens")

    surahs = {}
    for vid, sura, aya, text, n, n2 in rows:
        surahs[sura] = max(surahs.get(sura, 0), aya)
    db.executemany(
        "INSERT INTO surahs(sura,ayas,name_ar,name_en) VALUES(?,?,?,?)",
        [(s, surahs[s], names.get("ar", {}).get(str(s), ""), names.get("en", {}).get(str(s), ""))
         for s in sorted(surahs)],
    )

    # translations, stored one row per sura (compact, fast import)
    for item in listing:
        key = item["key"]
        path = os.path.join(RAW, f"{key}.sqlite")
        if not os.path.exists(path) or os.path.getsize(path) < 1000:
            continue
        src = sqlite3.connect(path)
        by_sura = {}
        for sura, aya, tr, fn in src.execute(
            "SELECT sura,aya,translation,footnotes FROM translations"
        ):
            by_sura.setdefault(int(sura), {})[str(int(aya))] = [tr or "", fn or ""]
        src.close()
        db.executemany(
            "INSERT INTO tr_sura(key,sura,json) VALUES(?,?,?)",
            [(key, s, json.dumps(v, ensure_ascii=False)) for s, v in sorted(by_sura.items())],
        )

    # hadith layer stays empty until the sources are chosen
    db.executemany(
        "INSERT INTO aliases(word,target) VALUES(?,?)",
        [(norm(w), norm(t)) for w, t in ALIASES],
    )

    db.execute("INSERT INTO meta(k,v) VALUES('built_at',?)", (str(int(time.time())),))
    db.execute("INSERT INTO meta(k,v) VALUES('translations',?)", (str(len(ok)),))
    db.commit()

    total_rows = 0
    for t in ("verses", "postings", "tr_sura", "sura_names", "trans"):
        c = db.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
        total_rows += c
        print(f"  {t}: {c}")
    db.close()
    print(f"  db size: {os.path.getsize(OUT_DB)/1e6:.1f} MB, rows: {total_rows}")

    dump_sql()


SCHEMA = """

CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS trans(key TEXT PRIMARY KEY, iso TEXT, title TEXT, direction TEXT,
                   version TEXT, updated INTEGER);
CREATE TABLE IF NOT EXISTS sura_names(iso TEXT, sura INTEGER, name TEXT, PRIMARY KEY(iso,sura));
CREATE TABLE IF NOT EXISTS surahs(sura INTEGER PRIMARY KEY, ayas INTEGER, name_ar TEXT, name_en TEXT);
CREATE TABLE IF NOT EXISTS verses(id INTEGER PRIMARY KEY, sura INTEGER, aya INTEGER, text TEXT,
                    norm TEXT, norm2 TEXT);
CREATE TABLE IF NOT EXISTS postings(token TEXT PRIMARY KEY, ids TEXT);
CREATE TABLE IF NOT EXISTS tr_sura(key TEXT, sura INTEGER, json TEXT, PRIMARY KEY(key,sura));
CREATE TABLE IF NOT EXISTS users(uid INTEGER PRIMARY KEY, iso TEXT, tkey TEXT, created INTEGER,
                   seen INTEGER, state TEXT, tmp TEXT, n_results INTEGER DEFAULT 3);
CREATE TABLE IF NOT EXISTS hadiths(id INTEGER PRIMARY KEY, book TEXT, number TEXT, text TEXT,
                     norm TEXT, grade TEXT, ref TEXT);
CREATE TABLE IF NOT EXISTS hadith_postings(token TEXT PRIMARY KEY, ids TEXT);
CREATE TABLE IF NOT EXISTS hadith_books(id TEXT PRIMARY KEY, name_ar TEXT, name_en TEXT, source TEXT);
CREATE TABLE IF NOT EXISTS aliases(word TEXT PRIMARY KEY, target TEXT);
CREATE INDEX IF NOT EXISTS idx_postings_token ON postings(token);
CREATE INDEX IF NOT EXISTS idx_hadith_postings_token ON hadith_postings(token);
CREATE INDEX IF NOT EXISTS idx_verses_sura ON verses(sura, aya);
"""

ALIASES = [
    # common dawah wordings -> Qur'anic wording
    ("يسوع", "عيسى"),
    ("يسوع المسيح", "عيسى"),
    ("المسيح عيسى", "عيسى"),
    ("الله", "الله"),
]


def q(s):
    if s is None:
        return "NULL"
    return "'" + str(s).replace("'", "''") + "'"


def dump_sql():
    """Write chunked INSERT statements for D1."""
    for f in os.listdir(OUT_SQL_DIR):
        os.remove(os.path.join(OUT_SQL_DIR, f))
    db = sqlite3.connect(OUT_DB)
    chunk, size, idx = [], 0, 0

    def flush():
        nonlocal chunk, size, idx
        if not chunk:
            return
        idx += 1
        with open(os.path.join(OUT_SQL_DIR, f"{idx:03d}.sql"), "w", encoding="utf-8") as f:
            f.write("\n".join(chunk) + "\n")
        chunk, size = [], 0

    def add(stmt):
        nonlocal size
        chunk.append(stmt)
        size += len(stmt)
        if size >= CHUNK_BYTES:
            flush()

    for stmt in SCHEMA.strip().split(";\n"):
        stmt = stmt.strip().rstrip(";")
        if stmt:
            add(stmt + ";")
    flush()

    # No DELETE: the import is applied chunk by chunk and may be interrupted (D1
    # has a daily row-write budget), so every statement must be an idempotent
    # upsert. Wiping a table first would leave the bot with no data if the run
    # stopped halfway. The hadith tables are never dumped here: they are loaded
    # once from their own source and must survive a Qur'an rebuild.

    for row in db.execute("SELECT key,iso,title,direction,version,updated FROM trans"):
        add("INSERT OR REPLACE INTO trans VALUES(" + ",".join([q(row[0]), q(row[1]), q(row[2]),
                                                    q(row[3]), q(row[4]), str(row[5])]) + ");")
    for row in db.execute("SELECT iso,sura,name FROM sura_names"):
        add(f"INSERT OR REPLACE INTO sura_names VALUES({q(row[0])},{row[1]},{q(row[2])});")
    for row in db.execute("SELECT sura,ayas,name_ar,name_en FROM surahs"):
        add(f"INSERT OR REPLACE INTO surahs VALUES({row[0]},{row[1]},{q(row[2])},{q(row[3])});")
    for row in db.execute("SELECT id,sura,aya,text,norm,norm2 FROM verses"):
        add(f"INSERT OR REPLACE INTO verses VALUES({row[0]},{row[1]},{row[2]},{q(row[3])},{q(row[4])},{q(row[5])});")
    for row in db.execute("SELECT token,ids FROM postings"):
        add(f"INSERT OR REPLACE INTO postings VALUES({q(row[0])},{q(row[1])});")
    for row in db.execute("SELECT key,sura,json FROM tr_sura"):
        add(f"INSERT OR REPLACE INTO tr_sura VALUES({q(row[0])},{row[1]},{q(row[2])});")
    for row in db.execute("SELECT word,target FROM aliases"):
        add(f"INSERT OR REPLACE INTO aliases VALUES({q(row[0])},{q(row[1])});")
    for row in db.execute("SELECT k,v FROM meta"):
        # built_at changes on every build; dumping it would make the data hash
        # change every run and re-import the whole database for nothing.
        if row[0] == "built_at":
            continue
        add(f"INSERT OR REPLACE INTO meta VALUES({q(row[0])},{q(row[1])});")
    flush()
    db.close()
    files = sorted(os.listdir(OUT_SQL_DIR))
    total = sum(os.path.getsize(os.path.join(OUT_SQL_DIR, f)) for f in files)
    print(f"  sql chunks: {len(files)} files, {total/1e6:.1f} MB")

    # the same data as files the Worker reads without D1
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import build_static
    build_static.main()


if __name__ == "__main__":
    main()
