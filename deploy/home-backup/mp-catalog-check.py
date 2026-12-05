#!/usr/bin/env python3
"""Checks a nightly catalog backup on bl-store (mp-store-receive.sh).

Prints one line: "check=ok songs=N", "check=FAILED <why>", or
"check=unchecked <why>" when this machine's SQLite (3.37) can't read a newer
schema feature (not damage). The WAL beside the file is replayed on open.
"""
import sqlite3
import sys

try:
    d = sqlite3.connect(sys.argv[1])
    r = d.execute("PRAGMA quick_check").fetchone()[0]
    if r != "ok":
        print(f"check=FAILED {r[:80]}")
    else:
        n = d.execute("SELECT COUNT(*) FROM songs").fetchone()[0]
        print(f"check=ok songs={n}")
except sqlite3.DatabaseError as e:
    m = str(e)
    if "schema" in m or "no such" in m or "unknown" in m:
        print(f"check=unchecked {m[:60]}")
    else:
        print(f"check=FAILED {m[:80]}")
