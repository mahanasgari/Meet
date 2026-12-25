#!/usr/bin/env python3
"""MiniPlayer Iran store: songs from Bale when the international link is slow.

nginx (mp-iran.conf, location = /extractor/audio) sends songs it doesn't
have yet here, on 127.0.0.1:8091. For each one:

  1. Ask Germany (through nginx's 127.0.0.1:8090/home-audio, which adds the
     address and keeps the listener's login). Sound within 3 s: stream it.
  2. Not yet: if the song is in Bale (our own list of Bale's copies, kept in
     /var/lib/mp-bale/map.db), fetch it from Bale, inside Iran, and stream
     that. It works even with the international link down.
  3. Not in Bale (a new song Germany must download): wait for Germany up to
     12 s in all; then answer 504 and nginx asks the US.

Answers carry Content-Length when known, so nginx never keeps a cut song.
504 means "Germany failed or too slow"; this helper never answers 502 (nginx
uses 502 for "helper not running": it then asks Germany directly).

The Bale bot key is /etc/mp-bale-token (mode 600). The list of Bale copies
comes from Germany every 10 minutes (/prefill/bale-map, the store's key,
added by nginx on 127.0.0.1:8090/bale-map).
"""
import json
import os
import queue
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN = ("127.0.0.1", 8091)
HOME = "http://127.0.0.1:8090"
BALE = "https://tapi.bale.ai"
DB = "/var/lib/mp-bale/map.db"
QUICK_S = 3.0  # Germany's sound within this: use Germany
GERMANY_MAX_S = 12.0  # then the US (new songs come from YouTube)
CHUNK = 64 * 1024
VID = re.compile(r"[A-Za-z0-9_-]{11}")
PASS = ("Content-Type", "Content-Length", "Accept-Ranges", "X-MP-Source", "Content-Disposition")

TOKEN = open("/etc/mp-bale-token").read().strip()
slots = threading.BoundedSemaphore(24)


def log(*a):
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), *a, flush=True)


# ---- the list of songs in Bale -------------------------------------------

def db():
    c = sqlite3.connect(DB, timeout=10)
    c.execute("CREATE TABLE IF NOT EXISTS songs (vid TEXT PRIMARY KEY, file_id TEXT NOT NULL, size INTEGER)")
    c.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)")
    return c


def bale_ref(vid):
    with db() as c:
        r = c.execute("SELECT file_id, size FROM songs WHERE vid=?", (vid,)).fetchone()
    return r


def sync_once():
    c = db()
    after = int((c.execute("SELECT v FROM meta WHERE k='after'").fetchone() or ["0"])[0])
    added = 0
    while True:
        with urllib.request.urlopen(f"{HOME}/bale-map?after={after}&limit=10000", timeout=60) as r:
            page = json.load(r)
        items = page.get("items") or []
        if not items:
            break
        c.executemany("INSERT OR REPLACE INTO songs(vid, file_id, size) VALUES(?,?,?)", items)
        after = int(page.get("next") or after)
        c.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('after', ?)", (str(after),))
        c.commit()
        added += len(items)
        if len(items) < 10000:
            break
    total = c.execute("SELECT COUNT(*) FROM songs").fetchone()[0]
    c.close()
    return added, total


def sync_loop():
    while True:
        try:
            added, total = sync_once()
            if added:
                log(f"[map] +{added}, {total} songs in Bale")
        except Exception as e:  # Germany unreachable: keep the list we have
            log(f"[map] sync failed: {e}")
        time.sleep(600)


# ---- fetching -------------------------------------------------------------

def sniff(head):
    if head[4:8] == b"ftyp":
        return "audio/mp4"
    if head[:4] == b"OggS":
        return "audio/ogg"
    if head[:4] == b"\x1aE\xdf\xa3":
        return "audio/webm"
    if head[:3] == b"ID3" or head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return "audio/mpeg"
    return "audio/mp4"


def germany(query, auth, out):
    """Germany's answer for this song, into [out]: (kind, response, first chunk)."""
    try:
        h = dict(auth)
        r = urllib.request.urlopen(urllib.request.Request(f"{HOME}/home-audio?{query}", headers=h), timeout=180)
        out.put(("germany", "ok", r, r.read(CHUNK)))
    except urllib.error.HTTPError as e:
        try:
            body = e.read()
        except Exception:
            body = b""
        out.put(("germany", "http", e, body))
    except Exception as e:
        out.put(("germany", "err", e, b""))


def bale(ref, out):
    """The song from Bale, into [out]."""
    try:
        r = bale_open(ref[0])
        out.put(("bale", "ok", r, r.read(CHUNK)))
    except Exception as e:
        log(f"bale failed: {e}")
        out.put(("bale", "err", e, b""))


def close_later(out):
    """Germany's answer arrives after Bale won: close it."""
    def run():
        try:
            _, kind, r, _ = out.get(timeout=200)
            if kind == "ok":
                r.close()
        except Exception:
            pass
    threading.Thread(target=run, daemon=True).start()


def bale_open(file_id):
    q = urllib.parse.urlencode({"file_id": file_id})
    with urllib.request.urlopen(f"{BALE}/bot{TOKEN}/getFile?{q}", timeout=8) as r:
        info = json.load(r)
    path = (info.get("result") or {}).get("file_path")
    if not path:
        raise RuntimeError("getFile: no file_path")
    return urllib.request.urlopen(f"{BALE}/file/bot{TOKEN}/{path}", timeout=30)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # body ends with the connection (lengths sent when known)

    def log_message(self, *a):
        pass

    def answer(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def pipe(self, r, first, limit=None):
        n = len(first)
        self.wfile.write(first)
        while True:
            b = r.read(CHUNK)
            if not b:
                break
            self.wfile.write(b)
            n += len(b)
        r.close()
        return n

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        if u.path != "/audio":
            return self.answer(404, b'{"error":"not_found"}')
        args = urllib.parse.parse_qs(u.query)
        # Named by nginx (mp-ids.conf): only when the address clearly is that video.
        named = self.headers.get("X-MP-Vid") or ""
        vid = named if VID.fullmatch(named) else None
        low = args.get("q", [""])[0] == "low"
        ref = bale_ref(vid) if vid and not low else None
        t0 = time.time()
        with slots:
            # Both asked at once (Bale's lookup alone takes a second or two);
            # Germany's sound within 3 s wins, else whichever comes first.
            done = queue.Queue()
            fwd = {k: v for k in ("Authorization", "X-Real-IP", "X-Forwarded-For", "User-Agent", "X-MP-Context")
                   if (v := self.headers.get(k))}
            threading.Thread(target=germany, args=(u.query, fwd, done), daemon=True).start()
            if ref:
                threading.Thread(target=bale, args=(ref, done), daemon=True).start()
            started = {"germany", "bale"} if ref else {"germany"}
            got, pick = {}, None
            quick, last = t0 + QUICK_S, t0 + GERMANY_MAX_S
            while True:
                now = time.time()
                g, b = got.get("germany"), got.get("bale")
                g_ok = g is not None and (g[0] == "ok" or (g[0] == "http" and g[1].code < 500))
                g_failed = g is not None and not g_ok
                b_ok = b is not None and b[0] == "ok"
                if g_ok:
                    pick = "germany"  # Germany answered (within 3 s, or Bale isn't ready)
                    break
                if b_ok and (now >= quick or g_failed):
                    pick = "bale"
                    break
                if g_failed and (not ref or (b is not None and not b_ok)):
                    break  # Germany failed and Bale can't help
                if now >= last or len(got) == len(started):
                    break
                wake = quick if (b_ok and now < quick) else last
                try:
                    src, kind, r, first = done.get(timeout=max(0.02, wake - now))
                    got[src] = (kind, r, first)
                except queue.Empty:
                    pass
            # Close whatever isn't used (now, or when it arrives).
            for src in started - {pick}:
                if src in got:
                    if got[src][0] == "ok":
                        got[src][1].close()
                else:
                    close_later(done)
            if pick is None:
                g = got.get("germany")
                log(f"{vid} no source ({'germany ' + str(g[1]) if g else 'germany too slow'})")
                return self.answer(504, b'{"error":"slow"}')
            kind, r, first = got[pick]
            try:
                if pick == "germany" and kind == "http":
                    return self.answer(r.code, first, r.headers.get("Content-Type") or "application/json")
                self.send_response(200 if pick == "bale" else r.status)
                if pick == "bale":
                    size = int(r.headers.get("Content-Length") or ref[1] or 0)
                    self.send_header("Content-Type", sniff(first))
                    if size:
                        self.send_header("Content-Length", str(size))
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("X-MP-Source", "bale")
                else:
                    for h in PASS:
                        v = r.headers.get(h)
                        if v:
                            self.send_header(h, v)
                self.end_headers()
                tf = time.time() - t0  # first sound handed to nginx
                n = self.pipe(r, first)
                log(f"{vid} {pick} first={tf:.1f}s total={time.time() - t0:.1f}s bytes={n}")
            except (BrokenPipeError, ConnectionResetError):
                r.close()


if __name__ == "__main__":
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    threading.Thread(target=sync_loop, daemon=True).start()
    srv = ThreadingHTTPServer(LISTEN, Handler)
    srv.daemon_threads = True
    log(f"listening on {LISTEN[0]}:{LISTEN[1]}")
    srv.serve_forever()
