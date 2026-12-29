#!/usr/bin/env python3
"""Load the hadith corpus (hadeethenc.com) into data/quran.sqlite.

Reads the raw JSON saved by the fetch step:
    <raw>/ar/<id>.json        one file per hadith, Arabic record
    <raw>/tr/<lang>.jsonl     one line per (hadith, language) translation

Environment:
    HADITH_RAW   folder holding ar/ and tr/   (default: data/raw/hadith)

Nothing is rewritten: text, grade and attribution are stored exactly as the
encyclopedia publishes them.
"""

import json
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_data import norm, norm_expanded, OUT_DB  # noqa: E402


def main():
    raw = os.environ.get("HADITH_RAW") or os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "raw", "hadith"
    )
    ar_dir = os.path.join(raw, "ar")
    tr_dir = os.path.join(raw, "tr")
    if not os.path.isdir(ar_dir):
        print(f"no hadith data at {ar_dir}")
        return 1
    if not os.path.exists(OUT_DB):
        print("build the Qur'an database first: python3 scripts/build_data.py")
        return 1

    db = sqlite3.connect(OUT_DB)
    db.executescript(
        """
        DROP TABLE IF EXISTS hadiths;
        DROP TABLE IF EXISTS hadith_tr;
        DROP TABLE IF EXISTS hadith_postings;
        DROP TABLE IF EXISTS hadith_tr_postings;
        CREATE TABLE IF NOT EXISTS hadiths(id INTEGER PRIMARY KEY, number TEXT, text TEXT,
            norm TEXT, norm2 TEXT, grade TEXT, attribution TEXT, ref TEXT, categories TEXT);
        CREATE TABLE IF NOT EXISTS hadith_tr(lang TEXT, hid INTEGER, text TEXT,
            grade TEXT, attribution TEXT, PRIMARY KEY(lang,hid));
        CREATE TABLE IF NOT EXISTS hadith_postings(token TEXT PRIMARY KEY, ids TEXT);
        CREATE TABLE IF NOT EXISTS hadith_tr_postings(lang TEXT, token TEXT, ids TEXT,
            PRIMARY KEY(lang,token));
        """
    )
    db.execute("DELETE FROM hadiths")
    db.execute("DELETE FROM hadith_tr")
    db.execute("DELETE FROM hadith_postings")
    db.execute("DELETE FROM hadith_tr_postings")

    rows = []
    postings = {}
    for name in os.listdir(ar_dir):
        if not name.endswith(".json"):
            continue
        d = json.load(open(os.path.join(ar_dir, name), encoding="utf-8"))
        hid = int(d["id"])
        text = d.get("hadeeth") or ""
        n1, n2 = norm(text), norm_expanded(text)
        rows.append((hid, str(d.get("reference") or ""), text, n1, n2,
                     d.get("grade") or "", d.get("attribution") or "",
                     d.get("reference") or "", json.dumps(d.get("categories") or [], ensure_ascii=False)))
        for tok in {t for t in (n1 + " " + n2).split(" ") if t}:
            postings.setdefault(tok, []).append(hid)
    rows.sort()
    db.executemany("INSERT OR REPLACE INTO hadiths VALUES(?,?,?,?,?,?,?,?,?)", rows)
    db.executemany(
        "INSERT OR REPLACE INTO hadith_postings(token,ids) VALUES(?,?)",
        [(t, ",".join(str(i) for i in v)) for t, v in postings.items()],
    )

    tr_rows = 0
    tr_post = {}
    if os.path.isdir(tr_dir):
        for name in os.listdir(tr_dir):
            if not name.endswith(".jsonl"):
                continue
            lang = name[:-6]
            for line in open(os.path.join(tr_dir, name), encoding="utf-8"):
                line = line.strip()
                if not line:
                    continue
                r = json.loads(line)
                txt = r.get("t") or ""
                if not txt:
                    continue
                hid = int(r["id"])
                tr_rows += 1
                db.execute(
                    "INSERT OR REPLACE INTO hadith_tr(lang,hid,text,grade,attribution) VALUES(?,?,?,?,?)",
                    (lang, hid, txt, r.get("g") or "", r.get("a") or ""),
                )
                for tok in {t for t in norm(txt).lower().split(" ") if t}:
                    tr_post.setdefault(lang, {}).setdefault(tok, []).append(hid)
    for lang, m in tr_post.items():
        db.executemany(
            "INSERT OR REPLACE INTO hadith_tr_postings(lang,token,ids) VALUES(?,?,?)",
            [(lang, t, ",".join(str(i) for i in v)) for t, v in m.items()],
        )
    db.commit()
    print(f"hadiths: {len(rows)}, translations: {tr_rows}, "
          f"arabic tokens: {len(postings)}, languages: {len(tr_post)}")
    db.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
