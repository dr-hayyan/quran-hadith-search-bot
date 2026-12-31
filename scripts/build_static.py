#!/usr/bin/env python3
"""Turn the built database into static files the Worker can read without D1.

Emits, next to the Worker source (so they are bundled into it):
    src/static-data/quran.json      the Arabic verses with their two normalised forms
    src/static-data/hadiths.json    the hadith corpus
    src/static-data/postings.json   the word index (token -> verse ids)
    src/static-data/trans.json      the edition list (key, language, title)

and, into the assets directory served by the Worker itself:
    static/tr/<key>.json.gz         one translation edition per file
    static/htr/<lang>.json.gz       the hadith translations of one language

Usage:
    python3 scripts/build_static.py [--db data/quran.sqlite]
"""

import gzip
import json
import os
import sqlite3
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "src", "static-data")
ASSETS = os.path.join(ROOT, "static")


def arg(name, default):
    if name in sys.argv:
        return sys.argv[sys.argv.index(name) + 1]
    return default


DB_PATH = arg("--db", os.path.join(ROOT, "data", "quran.sqlite"))


def dump(path, obj, name="data"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"export const {name} = ")
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")
    return os.path.getsize(path)


def gz(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(path, "wb") as f:
        # mtime=0 keeps the file identical between builds
        f.write(gzip.compress(raw, 9, mtime=0))
    return len(raw), os.path.getsize(path)


def main():
    if not os.path.exists(DB_PATH):
        print(f"::error::no database at {DB_PATH}")
        return 1
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    # the hadith corpus is loaded once and never rebuilt, so a build that only
    # refreshes the Qur'an leaves the committed hadith files in place
    have_hadith = "hadiths" in tables and "hadith_tr" in tables

    # the verse norms ship with the text: recomputing them costs a cold start
    # every isolate, and gzipped they are cheap. The hadith norms are built in
    # the Worker on the first hadith search instead.
    verses = [[r["id"], r["sura"], r["aya"], r["text"], r["norm"], r["norm2"]]
              for r in db.execute("SELECT id,sura,aya,text,norm,norm2 FROM verses ORDER BY id")]
    # only the first line of the reference is shown under a hadith; the whole
    # bibliography is fetched from the assets when someone copies it
    if have_hadith:
        cols = {r[1] for r in db.execute("PRAGMA table_info(hadiths)")}
        att = "attribution" if "attribution" in cols else "''"
        hadiths = [[r["id"], r["text"], r["grade"], r["att"] or "",
                    (r["number"] or "").split("\n")[0][:240]]
                   for r in db.execute(f"SELECT id,number,text,grade,{att} AS att FROM hadiths ORDER BY id")]
        refs = {str(r["id"]): r["number"] for r in db.execute("SELECT id,number FROM hadiths WHERE number IS NOT NULL AND number != ''")}
    postings = {r["token"]: r["ids"] for r in db.execute("SELECT token,ids FROM postings")}
    trans = [[r["key"], r["iso"], r["title"]] for r in db.execute("SELECT key,iso,title FROM trans ORDER BY iso,key")]
    names = {}
    for r in db.execute("SELECT iso,sura,name FROM sura_names"):
        names.setdefault(r["iso"], {})[r["sura"]] = r["name"]

    sizes = {}
    sizes["quran"] = dump(os.path.join(DATA, "quran.js"), {"v": verses}, "quran")
    if have_hadith:
        sizes["hadiths"] = dump(os.path.join(DATA, "hadiths.js"), {"h": hadiths}, "hadiths")
    sizes["postings"] = dump(os.path.join(DATA, "postings.js"), {"p": postings}, "postings")
    sizes["trans"] = dump(os.path.join(DATA, "trans.js"), {"t": trans, "n": names}, "trans")
    ref_raw, ref_gz = gz(os.path.join(ASSETS, "hadiths", "refs.json.gz"), refs) if have_hadith else (0, 0)

    keys = [r["key"] for r in db.execute("SELECT DISTINCT key FROM tr_sura")]
    tr_raw = tr_gz = 0
    for key in keys:
        per = {}
        for row in db.execute("SELECT sura, json FROM tr_sura WHERE key = ?", (key,)):
            per[str(row["sura"])] = json.loads(row["json"])
        raw, packed = gz(os.path.join(ASSETS, "tr", f"{key}.json.gz"), per)
        tr_raw += raw
        tr_gz += packed

    langs = [r["lang"] for r in db.execute("SELECT DISTINCT lang FROM hadith_tr")] if have_hadith else []
    ht_raw = ht_gz = 0
    for lang in langs:
        per = {}
        for row in db.execute("SELECT hid, text, grade, attribution FROM hadith_tr WHERE lang = ?", (lang,)):
            per[str(row["hid"])] = [row["text"], row["grade"], row["attribution"]]
        raw, packed = gz(os.path.join(ASSETS, "htr", f"{lang}.json.gz"), per)
        ht_raw += raw
        ht_gz += packed

    print(f"verses {len(verses)} | hadiths {len(hadiths) if have_hadith else 'kept'} | "
          f"tokens {len(postings)} | editions {len(keys)}")
    print("bundled: " + ", ".join(f"{k} {v/1e6:.2f} MB" for k, v in sizes.items())
          + f"  (total {sum(sizes.values())/1e6:.2f} MB)")
    print(f"hadith refs: {ref_raw/1e6:.1f} MB -> {ref_gz/1e6:.1f} MB gz")
    print(f"assets: tr {len(keys)} files {tr_raw/1e6:.1f} MB -> {tr_gz/1e6:.1f} MB gz"
          f" | htr {len(langs)} files {ht_raw/1e6:.1f} MB -> {ht_gz/1e6:.1f} MB gz")
    return 0


if __name__ == "__main__":
    sys.exit(main())
