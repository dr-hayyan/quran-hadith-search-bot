#!/usr/bin/env python3
"""Move the translation tables out of quran-hadith into quran-translations.

quran-hadith holds the Qur'an, the word index, the hadith corpus and every
translation, and sits at 463 MB of the 500 MB a free D1 database allows. The
translations are the bulk of it, so they move to their own database and each
one gets its own 500 MB again.

The move has to live inside D1's 100,000 rows-written-per-day limit, so it is
resumable and budgeted:

  * the source tables are exported with `wrangler d1 export --table`, which is
    deterministic, and the dump is cut into batches of statements;
  * after every batch the target records how far it got in its own meta table,
    so a run that stops at the budget continues tomorrow instead of starting
    over;
  * nothing is deleted from the source; the Worker keeps reading quran-hadith
    until the copy is complete and verified.

Usage:
    python3 scripts/migrate_translations.py            # move what fits today
    python3 scripts/migrate_translations.py --verify   # compare row counts only
    python3 scripts/migrate_translations.py --status

Environment:
    SOURCE_DB            default quran-hadith
    TARGET_DB            default quran-translations
    D1_DAILY_ROW_BUDGET  counted rows for today, default 90000
"""

import datetime
import hashlib
import json
import os
import subprocess
import sys

SOURCE = os.environ.get("SOURCE_DB", "quran-hadith")
TARGET = os.environ.get("TARGET_DB", "quran-translations")
BUDGET = int(os.environ.get("D1_DAILY_ROW_BUDGET") or 90000)
BATCH_BYTES = 60000
CHECKPOINT_EVERY = 20  # batches between progress writes

TABLES = [
    ("tr_parts", "CREATE TABLE IF NOT EXISTS tr_parts(key TEXT, sura INTEGER, part INTEGER, chunk TEXT, PRIMARY KEY(key,sura,part))"),
    ("tr_sura", "CREATE TABLE IF NOT EXISTS tr_sura(key TEXT, sura INTEGER, json TEXT, PRIMARY KEY(key,sura))"),
    ("hadith_tr", "CREATE TABLE IF NOT EXISTS hadith_tr(lang TEXT, hid INTEGER, text TEXT, grade TEXT, attribution TEXT, PRIMARY KEY(lang,hid))"),
]
# D1 counts one write per inserted row; the primary-key index is counted with it
WRITES_PER_ROW = 1

META_DDL = "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)"


def today():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")


def wrangler(db, args, timeout=1800):
    # --yes belongs to `execute`/`import`; `export` rejects it
    extra = ["--yes"] if args[:1] in (["execute"], ["import"]) else []
    cmd = ["npx", "wrangler", "d1"] + args[:1] + [db, "--remote"] + extra + args[1:]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout, p.stderr


def query(db, sql):
    code, out, err = wrangler(db, ["execute", "--json", "--command", sql])
    blob = out[out.find("["):] if "[" in out else ""
    if code != 0 or not blob.strip():
        if "no such table" in (out + err):
            return None
        raise RuntimeError(f"{db}: {(err or out).strip()[:300]}")
    data = json.loads(blob)
    return (data[0].get("results") or []) if data else []


def meta(db):
    rows = query(db, "SELECT k,v FROM meta WHERE k LIKE 'mig:%' OR k LIKE 'writes:%'")
    return {r["k"]: r["v"] for r in rows or []}


def put_meta(pairs):
    if not pairs:
        return
    stmt = "".join(
        "INSERT OR REPLACE INTO meta(k,v) VALUES('%s','%s');"
        % (k.replace("'", "''"), v.replace("'", "''"))
        for k, v in pairs
    )
    code, out, err = wrangler(TARGET, ["execute", "--command", stmt])
    if code != 0:
        raise RuntimeError(f"could not record progress: {(err or out).strip()[:300]}")


def export_table(table):
    path = f"/tmp/mig_{table}.sql"
    code, out, err = wrangler(SOURCE, ["export", "--table", table, "--no-schema", "--output", path])
    if code != 0:
        raise RuntimeError(f"export of {table} failed: {(err or out).strip()[:300]}")
    return path


def batches(path):
    """Cut the dump into batches of INSERT statements that stay under D1's 100 KB."""
    cur, size, rows = [], 0, 0
    with open(path, encoding="utf-8") as f:
        for line in f:
            s = line.rstrip("\n")
            if not s or s.startswith("PRAGMA"):
                continue
            # overwriting a half-copied table is safer than emptying it first:
            # a delete would spend the day's write budget twice
            if s.startswith("INSERT INTO"):
                s = "INSERT OR REPLACE" + s[len("INSERT"):]
            cur.append(s)
            size += len(s.encode("utf-8"))
            rows += 1
            if size >= BATCH_BYTES:
                yield "\n".join(cur) + "\n", rows
                cur, size, rows = [], 0, 0
    if cur:
        yield "\n".join(cur) + "\n", rows


def ensure_schema():
    for _, ddl in TABLES:
        code, out, err = wrangler(TARGET, ["execute", "--command", ddl])
        if code != 0:
            print(f"::error::could not create the target schema: {(err or out).strip()[:300]}")
            return False
    code, out, err = wrangler(TARGET, ["execute", "--command", META_DDL])
    if code != 0:
        print(f"::error::could not create the meta table: {(err or out).strip()[:300]}")
        return False
    return True


def count(db, table):
    rows = query(db, f"SELECT count(*) AS n FROM {table}")
    return (rows or [{}])[0].get("n") or 0


def import_table(table, path):
    """One call for the whole dump: `d1 import` streams the file to D1."""
    code, out, err = wrangler(TARGET, ["import", "--file", path], timeout=5400)
    return code == 0, (err or out).strip()[:400]


def copy_in_batches(table, path, done, written):
    """Fallback when import is unavailable: 60 KB of statements per call."""
    idx = done
    for i, (sql, rows) in enumerate(batches(path)):
        idx = i
        if i <= done:
            continue
        cost = rows * WRITES_PER_ROW
        if written + cost > BUDGET:
            print(f"::warning::daily budget reached ({written}/{BUDGET}); {table} stopped at batch {i - 1}")
            put_meta([(f"mig:{table}", str(i - 1)), (f"writes:{today()}", str(written))])
            return None
        chunk = f"/tmp/mig_chunk_{table}_{i}.sql"
        with open(chunk, "w", encoding="utf-8") as f:
            f.write(sql)
        code, out, err = wrangler(TARGET, ["execute", f"--file={chunk}"])
        os.remove(chunk)
        if code != 0:
            print(f"::error::{table} batch {i} failed: {(err or out).strip()[:300]}")
            put_meta([(f"mig:{table}", str(i - 1)), (f"writes:{today()}", str(written))])
            return None
        written += cost
        if i % CHECKPOINT_EVERY == 0:
            put_meta([(f"mig:{table}", str(i)), (f"writes:{today()}", str(written))])
    return written


def main():
    if "--verify" in sys.argv:
        for table, _ in TABLES:
            print(f"{table}: source {count(SOURCE, table)} | target {count(TARGET, table)}")
        return 0

    if not ensure_schema():
        return 1

    m = meta(TARGET)
    day_key = f"writes:{today()}"
    written = int(m.get(day_key) or 0)

    if "--status" in sys.argv:
        for table, _ in TABLES:
            print(f"{table}: source {count(SOURCE, table)} | target {count(TARGET, table)}")
        print(f"written today {written}/{BUDGET}")
        return 0

    for table, _ in TABLES:
        src = count(SOURCE, table)
        tgt = count(TARGET, table)
        done = int(m.get(f"mig:{table}") or -1)
        if done >= 0 and tgt >= src and src > 0:
            print(f"{table}: already complete ({tgt}/{src})")
            continue
        remaining = BUDGET - written
        if remaining <= 0:
            print(f"::warning::daily budget reached ({written}/{BUDGET}); {table} waits for tomorrow")
            put_meta([(day_key, str(written))])
            return 0
        if 0 < tgt <= 50 and src <= remaining:
            # a handful of rows from an aborted run: clear them so the import
            # starts on an empty table (an import inserts, it does not replace)
            code, out, err = wrangler(TARGET, ["execute", "--command", f"DELETE FROM {table}"])
            if code == 0:
                written += tgt
                tgt = 0
        path = export_table(table)
        if tgt == 0 and src <= remaining:
            ok, msg = import_table(table, path)
            if ok:
                written += src
                put_meta([(f"mig:{table}", "999999"), (day_key, str(written))])
                print(f"{table}: imported {src} rows")
                continue
            print(f"::warning::import of {table} failed ({msg}); copying in batches")
        written = copy_in_batches(table, path, done, written)
        if written is None:
            return 1
        put_meta([(day_key, str(written))])
        print(f"{table}: copied in batches ({written}/{BUDGET} today)")

    put_meta([(day_key, str(written))])
    print(f"migration complete; written today {written}/{BUDGET}")
    for table, _ in TABLES:
        print(f"{table}: source {count(SOURCE, table)} | target {count(TARGET, table)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
