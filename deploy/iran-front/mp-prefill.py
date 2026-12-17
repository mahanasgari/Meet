#!/usr/bin/env python3
"""Fills the Iran storage server's song cache ahead of listeners.

Runs on bl-store (systemd mp-prefill). Asks Germany, through the local nginx
(127.0.0.1:8090, which adds the store's key), for songs and fetches each one;
nginx keeps it in the same cache listeners use. Stdlib only, streaming, one
song at a time (the store has 2 GB RAM).

Two jobs:
  backlog  only in the night window (20:30-06:30 UTC = 00:00-10:00 Tehran),
           up to NIGHT_KBS (500 KB/s). Order: songs played in the last 30
           days by play count, then Persian artists' songs, then the newest
           archived songs going back.
  new      every NEW_POLL_S (10 min), all day: songs archived since the last
           poll (/prefill/new), with their covers. Low rate (NEW_KBS, 100
           KB/s; the night rate inside the window).

Stops (rests 1 h) when the song cache is at BUDGET_GB (100) or the disk has
under MIN_FREE_GB (30) free. A song already in nginx's cache is skipped by
looking for its cache file (no request). Output goes to stdout (the unit
appends it to /var/log/mp-prefill.log): events plus one totals line a day.
"""
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

BASE = os.environ.get("PREFILL_BASE", "http://127.0.0.1:8090")
CACHE = os.environ.get("PREFILL_CACHE", "/var/cache/mp/songs")
ART = os.environ.get("PREFILL_ART", "/var/cache/mp/art")
STATE = os.environ.get("PREFILL_STATE", "/var/lib/mp-prefill/state.json")
BUDGET_GB = float(os.environ.get("BUDGET_GB", "100"))
MIN_FREE_GB = float(os.environ.get("MIN_FREE_GB", "30"))
NIGHT_RATE = float(os.environ.get("NIGHT_KBS", "500")) * 1024  # bytes/s
NEW_RATE = float(os.environ.get("NEW_KBS", "100")) * 1024
NIGHT_START = (20, 30)  # UTC
NIGHT_END = (6, 30)
NEW_POLL_S = int(os.environ.get("NEW_POLL_S", "600"))
PHASES = ["played", "persian", "recent"]
NEW_CHUNK = 25  # new songs per round, so the backlog is not starved


def now_utc():
    return datetime.now(timezone.utc)


def log(*a):
    print(now_utc().strftime("%F %T"), *a, flush=True)


def in_night(t=None):
    t = t or now_utc()
    m = t.hour * 60 + t.minute
    s, e = NIGHT_START[0] * 60 + NIGHT_START[1], NIGHT_END[0] * 60 + NIGHT_END[1]
    return m >= s or m < e


def cache_file(root, key, levels=(1, 2)):
    """Path of nginx's cache file for [key] (levels=1:2, md5 of the key)."""
    h = hashlib.md5(key.encode()).hexdigest()
    return os.path.join(root, h[-levels[0]:], h[-levels[0] - levels[1]:-levels[0]], h)


def song_cached(vid):
    return os.path.exists(cache_file(CACHE, f"{vid}|"))


def cover_cached(vid):
    return os.path.exists(cache_file(ART, f"/extractor/thumb|{vid}||"))


def load():
    try:
        with open(STATE) as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    st.setdefault("phase", "played")
    st.setdefault("after", "")
    st.setdefault("songs", 0)
    st.setdefault("bytes", 0)
    st.setdefault("new_after", str(int(time.time() * 1000)))  # older songs: the backlog
    st.setdefault("day", {"date": now_utc().strftime("%F"), "songs": 0, "bytes": 0})
    return st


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


def free_gb():
    return shutil.disk_usage(CACHE).free / 1024**3


def drain(path, timeout):
    """GET [path], read and discard the body. -> (status, X-Edge-Cache, bytes)."""
    with urllib.request.urlopen(BASE + path, timeout=timeout) as r:
        n = 0
        while True:
            chunk = r.read(65536)
            if not chunk:
                break
            n += len(chunk)
        return r.status, r.headers.get("X-Edge-Cache", ""), n


def get_json(path):
    with urllib.request.urlopen(BASE + path, timeout=90) as r:
        return json.load(r)


class Prefill:
    def __init__(self):
        self.st = load()
        self.used = cache_gb()
        self.since_du = 0
        self.fails = 0

    # -- bookkeeping ------------------------------------------------------
    def roll_day(self):
        today = now_utc().strftime("%F")
        d = self.st["day"]
        if d["date"] != today:
            log(f"daily total {d['date']}: {d['songs']} songs, {d['bytes'] / 1024**2:.0f} MB; "
                f"cache {self.used:.1f} GB, free {free_gb():.0f} GB, phase {self.st['phase']}")
            self.st["day"] = {"date": today, "songs": 0, "bytes": 0}
            save(self.st)

    def room(self):
        """True when there is room; else rests an hour."""
        if self.since_du >= 300:
            self.used, self.since_du = cache_gb(), 0
        free = free_gb()
        if self.used >= BUDGET_GB or free < MIN_FREE_GB:
            log(f"resting 1 h: cache {self.used:.1f} GB (budget {BUDGET_GB:.0f}), free {free:.0f} GB (min {MIN_FREE_GB:.0f})")
            time.sleep(3600)
            self.used, self.since_du = cache_gb(), 0
            return False
        return True

    # -- one song ---------------------------------------------------------
    def fetch(self, vid, rate, cover):
        """Fetch one song (and cover). Returns False when Germany looks down/busy."""
        if not song_cached(vid):
            t0 = time.time()
            try:
                code, cache, n = drain(f"/audio?id={urllib.parse.quote(vid)}", 300)
            except urllib.error.HTTPError as e:
                code, cache, n = e.code, "", 0
            except (urllib.error.URLError, OSError) as e:
                code, cache, n = 0, "", 0
                log("audio failed:", vid, e)
            if code in (0, 429, 502, 503, 504):
                self.fails += 1
                time.sleep(60)
                return self.fails < 5
            self.fails = 0
            self.since_du += 1
            if cache != "HIT" and n:
                self.st["songs"] += 1
                self.st["bytes"] += n
                self.st["day"]["songs"] += 1
                self.st["day"]["bytes"] += n
                self.used += n / 1024**3
                time.sleep(max(0.0, n / rate - (time.time() - t0)))
        if cover and not cover_cached(vid):
            try:
                drain(f"/thumb?id={urllib.parse.quote(vid)}", 30)
            except (urllib.error.URLError, OSError):
                pass
        return True

    # -- the two jobs -----------------------------------------------------
    def new_round(self):
        """Poll /prefill/new; fetch up to NEW_CHUNK songs. True when more are waiting."""
        try:
            page = get_json("/new?" + urllib.parse.urlencode({"since": self.st["new_after"], "limit": NEW_CHUNK}))
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("new feed failed:", e)
            return False
        rate = NIGHT_RATE if in_night() else NEW_RATE
        for song in page.get("ids", []):
            if not self.room():
                return False  # the cursor stays: the rest is picked up next time
            if not self.fetch(song["id"], rate, cover=True):
                log("Germany not answering: new feed pauses")
                save(self.st)
                return False
        self.st["new_after"] = page.get("next", self.st["new_after"])
        save(self.st)
        return bool(page.get("more"))

    def backlog_page(self):
        """One page of the backlog (night only). Returns seconds to sleep after (0: keep going)."""
        st = self.st
        try:
            q = urllib.parse.urlencode({"phase": st["phase"], "after": st["after"], "limit": 100})
            page = get_json(f"/list?{q}")
        except (urllib.error.URLError, OSError, ValueError) as e:
            log("list failed:", e)
            return 300
        for song in page.get("ids", []):
            if not in_night():
                save(st)
                return 0  # window closed: this page is re-listed tomorrow (cached songs skip free)
            if not self.room():
                return 0
            if not self.fetch(song["id"], NIGHT_RATE, cover=False):
                log("Germany not answering: resting 10 min")
                save(st)
                return 600
        if page.get("next"):
            st["after"] = page["next"]
        elif st["phase"] != PHASES[-1]:
            st["phase"] = PHASES[PHASES.index(st["phase"]) + 1]
            st["after"] = ""
            log(f"next phase: {st['phase']} ({st['songs']} songs, {st['bytes'] / 1024**3:.1f} GB so far)")
        else:
            save(st)
            log("backlog done")
            return 6 * 3600
        save(st)
        return 0


def main():
    p = Prefill()
    log(f"start: phase {p.st['phase']}, {p.st['songs']} songs so far, cache {p.used:.1f} GB, "
        f"budget {BUDGET_GB:.0f} GB, night {NIGHT_START[0]:02d}:{NIGHT_START[1]:02d}-{NIGHT_END[0]:02d}:{NIGHT_END[1]:02d} UTC")
    last_new = 0.0
    while True:
        p.roll_day()
        if not p.room():
            continue
        if time.time() - last_new >= NEW_POLL_S:
            if p.new_round():
                continue  # more waiting: next round right away
            last_new = time.time()
        if in_night():
            nap = p.backlog_page()
            if nap:
                time.sleep(nap)
        else:
            time.sleep(60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
