#!/usr/bin/python3
"""Songs taken down, for nginx on the Iran servers (they answer from their
caches without asking anyone).

Reads blocked_songs from the catalog copy this box already has and writes
$mp_blocked (mp-iran.conf, mp-iran-cached.conf; the ids come from mp-ids.conf).
nginx is reloaded only when the list changed. Run every minute by
mp-blocked-map.timer.

  mp-blocked-map          update from the catalog
  mp-blocked-map --init   only create an empty map if there is none (install)
"""
import os
import re
import sqlite3
import subprocess
import sys

DBS = ("/srv/mp-catalog/catalog-full.db", "/srv/mp-slim/slim.db")  # bl-store, bl-iran
OUT = os.environ.get("MP_BLOCKED_OUT", "/etc/nginx/conf.d/mp-blocked-list.conf")
TEST = os.environ.get("MP_BLOCKED_TEST", "nginx -t -q").split()
RELOAD = os.environ.get("MP_BLOCKED_RELOAD", "systemctl reload nginx").split()
ID = re.compile(r"(?:[A-Za-z0-9_-]{11}|up_[a-f0-9]{12})")


def render(ids):
    lines = [
        "# Written by mp-blocked-map from the catalog. Do not edit.",
        'map "$mp_url_vid|$arg_id|$arg_v|$mp_img_vid" $mp_blocked {',
        "    default 0;",
    ]
    # Regexes: plain map keys ignore case, video ids don't.
    lines += [f'    "~(?:^|\\|)(?:yt_)?{i}(?:\\||$)" 1;' for i in sorted(ids) if ID.fullmatch(i)]
    return "\n".join(lines + ["}", ""])


def read(path):
    try:
        with open(path) as f:
            return f.read()
    except FileNotFoundError:
        return None


def write(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(text)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def blocked_ids():
    """The list, or None when this box can't tell (the last map stays)."""
    paths = [os.environ["MP_BLOCKED_DB"]] if "MP_BLOCKED_DB" in os.environ else DBS
    path = next((p for p in paths if os.path.exists(p)), None)
    if not path:
        print("no catalog here")
        return None
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=20)
    try:
        return [str(r[0]) for r in db.execute("SELECT id FROM blocked_songs")]
    except sqlite3.OperationalError as e:
        if "no such table" not in str(e):
            raise
        print(f"{path} has no blocked_songs yet")
        return None
    finally:
        db.close()


def main(argv):
    old = read(OUT)
    if "--init" in argv:
        if old is None:
            write(OUT, render([]))
        return 0
    ids = blocked_ids()
    if ids is None:
        return 0
    new = render(ids)
    if new == old:
        return 0
    write(OUT, new)
    # A refused map or a failed reload: the old one goes back, so the next run tries again.
    if subprocess.run(TEST).returncode == 0 and subprocess.run(RELOAD).returncode == 0:
        print(f"{len(ids)} blocked song(s), nginx reloaded")
        return 0
    if old is None:
        os.remove(OUT)
    else:
        write(OUT, old)
    print("nginx refused the new map: kept the old one", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
