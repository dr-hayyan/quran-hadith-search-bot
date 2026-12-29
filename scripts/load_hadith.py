#!/usr/bin/env python3
"""Load a hadith collection into the bot database.

Usage:
    python3 scripts/load_hadith.py collection.json

The JSON file is either a list of records or {"book": {...}, "hadiths": [...]}.
Each record:

    {
      "book": "bukhari",                 # short id
      "book_name_ar": "صحيح البخاري",
      "book_name_en": "Sahih al-Bukhari",
      "source": "https://...",           # where the text comes from
      "number": "1",                     # hadith number in that book
      "text": "إنما الأعمال بالنيات...",   # full Arabic text, with its tashkeel
      "grade": "صحيح",                    # grading as published by the source
      "ref": "bukhari:1"                 # optional reference string
    }

After loading, run scripts/build_data.py again (or the deploy workflow) so the
search index and the D1 import files are rebuilt.
"""

import json
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_data import norm, OUT_DB  # noqa: E402


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    path = sys.argv[1]
    data = json.load(open(path, encoding="utf-8"))
    if isinstance(data, dict):
        data = data.get("hadiths") or data.get("records") or []
    if not os.path.exists(OUT_DB):
        print("build the database first: python3 scripts/build_data.py")
        return 1

    db = sqlite3.connect(OUT_DB)
    books = {}
    rows, postings = [], {}
    next_id = (db.execute("SELECT coalesce(max(id),0) FROM hadiths").fetchone()[0] or 0) + 1
    for rec in data:
        text = rec.get("text") or ""
        if not text.strip():
            continue
        book = rec.get("book") or "default"
        books[book] = (
            rec.get("book_name_ar") or book,
            rec.get("book_name_en") or book,
            rec.get("source") or "",
        )
        n = norm(text)
        rows.append((next_id, book, str(rec.get("number") or ""), text, n,
                     rec.get("grade") or "", rec.get("ref") or f"{book}:{rec.get('number') or ''}"))
        for tok in {t for t in n.split(" ") if t}:
            postings.setdefault(tok, []).append(next_id)
        next_id += 1

    db.executemany("INSERT OR REPLACE INTO hadiths(id,book,number,text,norm,grade,ref) "
                   "VALUES(?,?,?,?,?,?,?)", rows)
    db.executemany("INSERT OR REPLACE INTO hadith_books(id,name_ar,name_en,source) VALUES(?,?,?,?)",
                   [(k, *v) for k, v in books.items()])
    for tok, ids in postings.items():
        old = db.execute("SELECT ids FROM hadith_postings WHERE token=?", (tok,)).fetchone()
        merged = sorted(set(ids) | set(int(x) for x in (old[0].split(",") if old else []) if x))
        db.execute("INSERT OR REPLACE INTO hadith_postings(token,ids) VALUES(?,?)",
                   (tok, ",".join(str(i) for i in merged)))
    db.commit()
    total = db.execute("SELECT count(*) FROM hadiths").fetchone()[0]
    db.close()
    print(f"loaded {len(rows)} hadiths from {len(books)} books; database now holds {total}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
