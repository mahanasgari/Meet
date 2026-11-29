#!/usr/bin/env python3
"""Status of a MiniPlayer Iran edge for the home panel (every minute, cron).

Writes /var/www/mp-stats/edge.json, which nginx serves at /extractor/edge-stats
to Germany only: memory, load, disk, cache sizes, the last hour's requests
from its access log (Iranian share, cache hits, songs, bytes, 5xx), the VPN
relay (door) and the certificate. Read-only apart from that file.
Usage: mp-edge-stats.py door|storage
"""
import datetime, json, os, subprocess, sys, time

ROLE = sys.argv[1] if len(sys.argv) > 1 else "storage"
OUT = "/var/www/mp-stats/edge.json"
LOG = "/var/log/nginx/mp-door.log" if ROLE == "door" else "/var/log/nginx/mp-iran.log"
CERT = "/etc/letsencrypt/live/%s/fullchain.pem" % ("miniplayer.ir" if ROLE == "door" else "storage.miniplayer.ir")
LAN = {"91.216.159.91", "109.122.251.51"}       # the two Iran servers
MONITOR = {"2.31.7.202"}                        # Germany's monitor


def tree(path):
    files = size = 0
    for root, _, names in os.walk(path):
        for n in names:
            try:
                size += os.lstat(os.path.join(root, n)).st_size
                files += 1
            except OSError:
                pass
    return {"files": files, "bytes": size}


def meminfo():
    m = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            m[k] = int(v.split()[0]) * 1024
    return {"total": m.get("MemTotal"), "free": m.get("MemAvailable")}


def traffic():
    t = {"requests1h": 0, "iran1h": 0, "audio1h": 0, "hits1h": 0, "misses1h": 0, "bytes1h": 0, "errors1h": 0}
    since = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=1)
    try:
        with open(LOG, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 40 * 1024 * 1024))
            lines = f.read().decode("utf-8", "replace").splitlines()[1:]
    except OSError:
        return t
    for line in lines:
        p = line.split(" ")
        if len(p) < 8:
            continue
        try:
            at = datetime.datetime.fromisoformat(p[0])
        except ValueError:
            continue
        if at < since or p[1] in MONITOR:
            continue
        status, sent, cache, uri = p[3], p[4], p[6], p[7].strip('"')
        t["requests1h"] += 1
        if p[2] == "iran=true" and p[1] not in LAN:
            t["iran1h"] += 1
        if uri == "/extractor/audio" and status in ("200", "206"):
            t["audio1h"] += 1
        if cache == "HIT":
            t["hits1h"] += 1
        elif cache in ("MISS", "EXPIRED", "STALE", "UPDATING"):
            t["misses1h"] += 1
        if sent.isdigit():
            t["bytes1h"] += int(sent)
        if status.startswith("5"):
            t["errors1h"] += 1
    return t


def cert_days():
    try:
        out = subprocess.run(["openssl", "x509", "-enddate", "-noout", "-in", CERT], capture_output=True, text=True, timeout=10).stdout
        end = datetime.datetime.strptime(out.strip().split("=", 1)[1], "%b %d %H:%M:%S %Y %Z")
        return max(0, (end - datetime.datetime.utcnow()).days)
    except Exception:
        return None


st = os.statvfs("/")
with open("/proc/uptime") as f:
    up = float(f.read().split()[0])
data = {
    "edge": True,
    "role": ROLE,
    "host": os.uname().nodename,
    "at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "server": {
        "mem": meminfo(),
        "load": [round(x, 2) for x in os.getloadavg()],
        "cpus": os.cpu_count(),
        "disk": {"total": st.f_blocks * st.f_frsize, "free": st.f_bavail * st.f_frsize},
        "hostUptimeS": int(up),
    },
    "traffic": traffic(),
    "cert": {"daysLeft": cert_days()},
}
if ROLE == "storage":
    data["cache"] = {"songs": tree("/var/cache/mp/songs"), "art": tree("/var/cache/mp/art")}
else:
    data["cache"] = {"api": tree("/dev/shm/mp-api")}
    try:
        s = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", "ir-relay"], capture_output=True, text=True, timeout=10).stdout.strip()
        data["relay"] = {"running": s == "true"}
    except Exception:
        data["relay"] = {"running": False}

os.makedirs(os.path.dirname(OUT), exist_ok=True)
tmp = OUT + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f)
os.chmod(tmp, 0o644)
os.replace(tmp, OUT)
