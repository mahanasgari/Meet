#!/usr/bin/env python3
"""Gives the empty pages inside a SQLite file back to the disk (holes).

  punch-free-pages.py catalog.db           # count only
  punch-free-pages.py catalog.db --punch

Only when nothing has the file open and its -wal is empty: SQLite never reads
the content of the freelist's leaf pages, so only those are punched; the
freelist's own trunk pages stay. Makes room to VACUUM INTO on a full disk.
"""
import ctypes, os, struct, subprocess, sys

path, punch = sys.argv[1], "--punch" in sys.argv[2:]
wal = path + "-wal"
if os.path.exists(wal) and os.path.getsize(wal):
    sys.exit("the -wal is not empty: checkpoint first")
if subprocess.run(["fuser", path], capture_output=True).returncode == 0:
    sys.exit("the file is in use")
fd = os.open(path, os.O_RDWR if punch else os.O_RDONLY)
head = os.pread(fd, 100, 0)
if head[:16] != b"SQLite format 3\0":
    sys.exit("not a SQLite file")
size = struct.unpack(">H", head[16:18])[0]
size = 65536 if size == 1 else size
pages, trunk, count = (struct.unpack(">I", head[o:o + 4])[0] for o in (28, 32, 36))
if size % 4096 or pages * size != os.fstat(fd).st_size:
    sys.exit("unexpected size")
leaves, trunks = [], set()
while trunk:
    if trunk in trunks or not 1 < trunk <= pages:
        sys.exit("bad freelist")
    trunks.add(trunk)
    page = os.pread(fd, size, (trunk - 1) * size)
    trunk, n = struct.unpack(">II", page[:8])
    if n > size // 4 - 2:
        sys.exit("bad freelist")
    leaves += struct.unpack(f">{n}I", page[8:8 + 4 * n])
if len(leaves) + len(trunks) != count or len(set(leaves)) != len(leaves) or trunks & set(leaves):
    sys.exit("the freelist does not add up")
if leaves and not (1 < min(leaves) and max(leaves) <= pages):
    sys.exit("bad freelist")
leaves.sort()
runs = []
for p in leaves:
    if runs and runs[-1][0] + runs[-1][1] == p:
        runs[-1][1] += 1
    else:
        runs.append([p, 1])
print(f"{pages} pages, {len(leaves)} empty ({len(leaves) * size / 1e6:.0f} MB) in {len(runs)} runs")
if punch:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.fallocate.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int64, ctypes.c_int64]
    before = os.fstat(fd).st_blocks * 512
    for p, n in runs:
        if libc.fallocate(fd, 3, (p - 1) * size, n * size):  # PUNCH_HOLE | KEEP_SIZE
            sys.exit(f"fallocate: {os.strerror(ctypes.get_errno())}")
    os.fsync(fd)
    print(f"given back: {(before - os.fstat(fd).st_blocks * 512) / 1e6:.0f} MB")
