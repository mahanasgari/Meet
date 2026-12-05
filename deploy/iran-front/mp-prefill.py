#!/usr/bin/env python3
"""Fills the Iran storage server's song cache ahead of listeners.

Runs on bl-store (systemd mp-prefill). Asks Germany, through the local nginx
(127.0.0.1:8090, which adds the store's key), for its archived songs a page at
a time and fetches each one; nginx keeps it in the same cache listeners use.
Order: most played, then Persian artists, then everything (oldest archived
first; when that list ends it waits and checks for newly archived songs).

Gentle on the store's ~8.5 Mbit/s line to the world: about 250 KB/s on
average (half that in Tehran's evening), one song at a time. Stops at
BUDGET_GB so nginx never has to evict songs to make room.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = os.environ.get("PREFILL_BASE", "http://127.0.0.1:8090")
CACHE = os.environ.get("PREFILL_CACHE", "/var/cache/mp/songs")
STATE = os.environ.get("PREFILL_STATE", "/var/lib/mp-prefill/state.json")
BUDGET_GB = float(os.environ.get("BUDGET_GB", "380"))
RATE = float(os.environ.get("RATE_KBS", "250")) * 1024  # bytes/s, on average
PHASES = ["played", "persian", "all"]


def log(*a):
    print(datetime.now(timezone.utc).strftime("%F %T"), *a, flush=True)


def load():
    try:
        with open(STATE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {"phase": "played", "after": "", "songs": 0, "bytes": 0}


def save(st):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f)
    os.replace(tmp, STATE)


def cache_gb():
    total = 0
    for root, _, files in os.walk(CACHE):
        for name in files:
            try:
                total += os.stat(os.path.join(root, name)).st_blocks * 512
            except OSError:
                pass
    return total / 1024**3


def evening():
    """Tehran 18:00-24:00 (UTC+3:30): listeners need the line most."""
    h = (datetime.now(timezone.utc) + timedelta(hours=3, minutes=30)).hour
    return h >= 18


def get(path, timeout):
    with urllib.request.urlopen(BASE + path, timeout=timeout) as r:
        status = r.headers.get("X-Edge-Cache", "")
        n = 0
        while True:
            chunk = r.read(65536)
            if not chunk:
                break
            n += len(chunk)
        return r.status, status, n


def fetch_list(phase, after):
    q = urllib.parse.urlencode({"phase": phase, "after": after, "limit": 200})
    with urllib.request.urlopen(f"{BASE}/list?{q}", timeout=90) as r:
        return json.load(r)


def main():
    st = load()
    log(f"start: phase {st['phase']}, {st['songs']} songs so far")
    used = cache_gb()
    since_du = 0
    while True:
        if since_du >= 200:
            used, since_du = cache_gb(), 0
        if used >= BUDGET_GB:
            log(f"cache at {used:.0f} GB (budget {BUDGET_GB:.0f}): resting 6 h")
            time.sleep(6 * 3600)
            used, since_du = cache_gb(), 0
            continue
        try:
            page = fetch_list(st["phase"], st["after"])
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("list failed:", e)
            time.sleep(300)
            continue
        fails = 0
        for song in page.get("ids", []):
            t0 = time.time()
            try:
                code, cache, n = get(f"/audio?id={song['id']}", timeout=300)
            except urllib.error.HTTPError as e:
                code, cache, n = e.code, "", 0
            except (urllib.error.URLError, OSError) as e:
                code, cache, n = 0, "", 0
                log("audio failed:", song["id"], e)
            if code in (0, 429, 502, 503, 504):
                fails += 1
                if fails >= 5:
                    break  # Germany down or busy: retry this page later
                time.sleep(60)
                continue
            fails = 0
            since_du += 1
            if cache != "HIT" and n:
                st["songs"] += 1
                st["bytes"] += n
                used += n / 1024**3
                # Pace to the average rate (slower in the evening).
                rate = RATE / 2 if evening() else RATE
                time.sleep(max(0.0, n / rate - (time.time() - t0)))
        if fails >= 5:
            log("Germany not answering: resting 10 min")
            save(st)
            time.sleep(600)
            continue
        if page.get("next"):
            st["after"] = page["next"]
        elif st["phase"] != "all":
            st["phase"] = PHASES[PHASES.index(st["phase"]) + 1]
            st["after"] = ""
            log(f"next phase: {st['phase']} ({st['songs']} songs, {st['bytes'] / 1024**3:.1f} GB so far)")
        else:
            save(st)
            time.sleep(3600)  # caught up: new songs are archived all the time
            continue
        save(st)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
