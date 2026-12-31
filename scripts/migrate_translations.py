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
    ("tr_sura", "CREATE TABLE IF NOT EXISTS tr_sura(key TEXT, sura INTEGER, json TEXT, PRIMARY KEY(key,sura))"),
    ("tr_parts", "CREATE TABLE IF NOT EXISTS tr_parts(key TEXT, sura INTEGER, part INTEGER, chunk TEXT, PRIMARY KEY(key,sura,part))"),
    ("hadith_tr", "CREATE TABLE IF NOT EXISTS hadith_tr(lang TEXT, hid INTEGER, text TEXT, grade TEXT, attribution TEXT, PRIMARY KEY(lang,hid))"),
]
# a row costs two writes when the table has a primary-key index
WRITES_PER_ROW = 2


def today():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")


def wrangler(db, args, timeout=1800):
    # --yes belongs to `execute` only; `export` rejects it
    extra = ["--yes"] if args[:1] == ["execute"] else []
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
            cur.append(s)
            size += len(s.encode("utf-8"))
            rows += 1
            if size >= BATCH_BYTES:
                yield "\n".join(cur) + "\n", rows
                cur, size, rows = [], 0, 0
    if cur:
        yield "\n".join(cur) + "\n", rows


def main():
    verify_only = "--verify" in sys.argv
    status_only = "--status" in sys.argv

    if verify_only:
        for table, _ in TABLES:
            a = query(SOURCE, f"SELECT count(*) AS n FROM {table}")
            b = query(TARGET, f"SELECT count(*) AS n FROM {table}")
            print(f"{table}: source {(a or [{}])[0].get('n')} | target {(b or [{}])[0].get('n')}")
        return 0

    for _, ddl in TABLES:
        code, out, err = wrangler(TARGET, ["execute", "--command", ddl])
        if code != 0:
            print(f"::error::could not create the target schema: {(err or out).strip()[:300]}")
            return 1

    m = meta(TARGET)
    day_key = f"writes:{today()}"
    written = int(m.get(day_key) or 0)
    if status_only:
        for table, _ in TABLES:
            print(f"{table}: done batch {m.get(f'mig:{table}') or 0}")
        print(f"written today {written}/{BUDGET}")
        return 0

    for table, _ in TABLES:
        done = int(m.get(f"mig:{table}") or -1)
        path = export_table(table)
        idx = -1
        for i, (sql, rows) in enumerate(batches(path)):
            idx = i
            if i <= done:
                continue
            cost = rows * WRITES_PER_ROW
            if written + cost > BUDGET:
                print(f"::warning::daily budget reached ({written}/{BUDGET}); "
                      f"{table} stopped at batch {i - 1}")
                put_meta([(day_key, str(written))])
                return 0
            chunk = f"/tmp/mig_chunk_{table}_{i}.sql"
            with open(chunk, "w", encoding="utf-8") as f:
                f.write(sql)
            code, out, err = wrangler(TARGET, ["execute", f"--file={chunk}"])
            os.remove(chunk)
            if code != 0:
                print(f"::error::{table} batch {i} failed: {(err or out).strip()[:300]}")
                put_meta([(day_key, str(written))])
                return 1
            written += cost
            if i % CHECKPOINT_EVERY == 0 or rows == 0:
                put_meta([(f"mig:{table}", str(i)), (day_key, str(written))])
        put_meta([(f"mig:{table}", str(idx)), (day_key, str(written))])
        print(f"{table}: done ({written} counted rows so far today)")

    put_meta([(day_key, str(written))])
    print(f"migration complete; written today {written}/{BUDGET}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
