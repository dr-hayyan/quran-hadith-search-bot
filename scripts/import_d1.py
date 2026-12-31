#!/usr/bin/env python3
"""Import data/sql/*.sql into the remote D1 database, safely.

D1 on the free plan allows 100,000 rows written per UTC day and then blocks
writes until 00:00 UTC. A blind re-import is what burned that budget twice
(29 and 30 December 2026). This importer therefore:

  * hashes each chunk file and records it in meta as chunk:<file>, so a chunk
    that already landed is never written again, and an interrupted import
    resumes where it stopped instead of starting over;
  * stops before a chunk that would push today's write count over the daily
    budget (D1_DAILY_ROW_BUDGET, default 30,000 logical rows; D1 counts index
    writes on top, so the real figure is several times higher) and resumes the
    next day;
  * skips the import entirely when the data is unchanged;
  * never touches the hadith tables: they are loaded once from their own
    source and must survive a Qur'an rebuild.

Usage:
    python3 scripts/import_d1.py [--status]

Environment:
    D1_DB_NAME             default quran-hadith
    D1_DAILY_ROW_BUDGET    logical rows per UTC day, default 30000
    D1_IMPORT_FORCE=1      ignore the budget (only for an empty database)
    D1_LOCAL=1             run against the local D1 (wrangler --local), for tests
"""

import datetime
import hashlib
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SQL_DIR = os.path.join(ROOT, "data", "sql")
OUT_DB = os.path.join(ROOT, "data", "quran.sqlite")
DB = os.environ.get("D1_DB_NAME", "quran-hadith")
BUDGET = int(os.environ.get("D1_DAILY_ROW_BUDGET") or 30000)
FORCE = os.environ.get("D1_IMPORT_FORCE") == "1"


def today():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")


def wrangler(args, timeout=900):
    where = "--local" if os.environ.get("D1_LOCAL") == "1" else "--remote"
    cmd = ["npx", "wrangler", "d1", "execute", DB, where, "--yes"] + args
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout, p.stderr


def d1_rows(sql):
    """Run a read query and return its rows, or None when the table is missing."""
    code, out, err = wrangler(["--json", "--command", sql])
    blob = out[out.find("["):] if "[" in out else ""
    if code != 0 or not blob.strip():
        if "no such table" in (out + err):
            return None
        raise RuntimeError(f"D1 query failed: {(err or out).strip()[:400]}")
    try:
        data = json.loads(blob)
    except Exception:
        raise RuntimeError(f"unreadable D1 output: {out.strip()[:300]}")
    if isinstance(data, list) and data and isinstance(data[0], dict):
        return data[0].get("results") or []
    return []


def chunks():
    files = sorted(f for f in os.listdir(SQL_DIR) if f.endswith(".sql"))
    out = []
    for name in files:
        path = os.path.join(SQL_DIR, name)
        raw = open(path, "rb").read()
        text = raw.decode("utf-8", "replace")
        rows = len(re.findall(r"\bINSERT\b", text)) + len(re.findall(r"\bDELETE\b", text))
        out.append({
            "name": name,
            "path": path,
            "sha": hashlib.sha256(raw).hexdigest(),
            "rows": rows,
        })
    return out


def data_hash(files):
    h = hashlib.sha256()
    for f in files:
        h.update(f["name"].encode())
        h.update(f["sha"].encode())
    return h.hexdigest()


def local_trans_count():
    """Number of translations in the freshly built database."""
    try:
        import sqlite3
        if not os.path.exists(OUT_DB):
            return None
        db = sqlite3.connect(OUT_DB)
        try:
            return db.execute("SELECT count(*) FROM trans").fetchone()[0]
        finally:
            db.close()
    except Exception:
        return None


def meta_get(rows):
    return {r["k"]: r["v"] for r in rows or []}


def meta_put(pairs):
    if not pairs:
        return
    stmt = "".join(
        "INSERT OR REPLACE INTO meta(k,v) VALUES('%s','%s');" % (k.replace("'", "''"), v.replace("'", "''"))
        for k, v in pairs
    )
    code, out, err = wrangler(["--command", stmt])
    if code != 0:
        raise RuntimeError(f"could not record progress: {(err or out).strip()[:300]}")


def main():
    status_only = "--status" in sys.argv
    # the Worker reads the static files now, so D1 is no longer on the read
    # path: an import only runs when it is asked for by name
    if not status_only and os.environ.get("IMPORT_DATA") != "1":
        print("D1 import skipped (set IMPORT_DATA=1 to run it)")
        return 0
    files = chunks()
    if not files:
        print("no data/sql files: run scripts/build_data.py first")
        return 1
    local_hash = data_hash(files)
    local_rows = sum(f["rows"] for f in files)
    print(f"local data: {len(files)} chunks, {local_rows} rows, hash {local_hash[:12]}")

    meta_rows = d1_rows("SELECT k,v FROM meta WHERE k LIKE 'chunk:%' OR k = 'data_hash' OR k LIKE 'writes:%'")
    meta = meta_get(meta_rows)
    done = {k[6:]: v for k, v in meta.items() if k.startswith("chunk:")}
    day_key = f"writes:{today()}"
    written_today = int(meta.get(day_key) or 0)

    # A build where some editions failed to download is smaller than what the
    # database already holds. Importing it would rewrite chunks for nothing (and
    # burn the daily write budget), so a degraded build never touches D1.
    remote_trans = d1_rows("SELECT count(*) AS n FROM trans")
    local_trans = local_trans_count()
    if remote_trans and local_trans is not None:
        have = int(remote_trans[0].get("n") or 0)
        if have and local_trans < have:
            print(f"::warning::the build has {local_trans} translations but the database has {have}: "
                  f"a download failed, so nothing is imported this run")
            return 0

    if meta.get("data_hash") == local_hash:
        print("data already imported, nothing to do")
        return 0

    if status_only:
        print(f"imported chunks: {len(done)}/{len(files)}; written today: {written_today}/{BUDGET}")
        return 0

    # A database built before this importer existed has no chunk markers but the
    # rows are already there: adopt the current chunks instead of re-importing.
    if not done:
        counts = d1_rows("SELECT (SELECT count(*) FROM verses) AS v, (SELECT count(*) FROM tr_sura) AS t")
        if counts and counts[0].get("v") and counts[0].get("t"):
            print(f"adopting the existing data ({counts[0]['v']} verses, {counts[0]['t']} translation rows)")
            meta_put([(f"chunk:{f['name']}", f["sha"]) for f in files] + [("data_hash", local_hash)])
            print("markers recorded, no rows imported")
            return 0

    imported = 0
    for f in files:
        if done.get(f["name"]) == f["sha"]:
            continue
        if not FORCE and written_today + f["rows"] > BUDGET:
            print(f"::warning::D1 daily write budget reached ({written_today}/{BUDGET} rows). "
                  f"{len(done)}/{len(files)} chunks imported; the rest resumes tomorrow.")
            print(f"stopping before {f['name']} ({f['rows']} rows)")
            return 0
        print(f"· {f['name']} ({f['rows']} rows)")
        code, out, err = wrangler([f"--file={f['path']}"])
        if code != 0:
            text = (err or out).strip()
            print(f"::error::import of {f['name']} failed: {text[:400]}")
            print("progress is recorded per chunk; the next run resumes from here")
            return 1
        written_today += f["rows"]
        imported += f["rows"]
        meta_put([(f"chunk:{f['name']}", f["sha"]), (day_key, str(written_today))])

    meta_put([("data_hash", local_hash)])
    print(f"imported {imported} rows; written today {written_today}/{BUDGET}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
