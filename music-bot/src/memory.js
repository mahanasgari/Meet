// What this process may really use: a container has its own memory limit (the
// machine's total says nothing about it), and everything started from here
// (yt-dlp, ffmpeg, worker threads) counts against the same limit.
import { readFileSync, readdirSync } from "node:fs";
import { totalmem } from "node:os";

const MB = 1048576;
/** The machine's swap is shared: this much of it is left alone. */
const SWAP_KEEP = 100 * MB;
/** This process's own group (a container sees it as the root). */
const GROUP = (() => {
  try {
    const own = /^0::(\/.+)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    if (own) {
      readFileSync(`/sys/fs/cgroup${own}/memory.max`);
      return `/sys/fs/cgroup${own}`;
    }
  } catch {
    // the root, or cgroup v1
  }
  return "/sys/fs/cgroup";
})();
const LIMIT_FILES = [`${GROUP}/memory.max`, "/sys/fs/cgroup/memory/memory.limit_in_bytes"];

/** The container's memory limit in MB (cgroup v2 / v1), or null. */
export function memoryLimitMb(read = (f) => readFileSync(f, "utf8")) {
  for (const f of LIMIT_FILES) {
    try {
      const v = Number(read(f).trim());
      if (Number.isFinite(v) && v > 0 && v < 2 ** 50) return Math.round(v / MB);
    } catch {
      // not this cgroup version, or not in a container
    }
  }
  return null;
}

/**
 * MB in use that can't be given back (what the kernel only keeps as a cache
 * doesn't count: it is dropped when somebody needs the room), or null.
 */
export function memoryUsedMb(read = (f) => readFileSync(f, "utf8")) {
  for (const [stat, current] of [
    [`${GROUP}/memory.stat`, `${GROUP}/memory.current`],
    ["/sys/fs/cgroup/memory/memory.stat", "/sys/fs/cgroup/memory/memory.usage_in_bytes"],
  ]) {
    try {
      const used = Number(read(current).trim());
      const s = read(stat);
      const of = (k) => Number(new RegExp(`^${k} (\\d+)$`, "m").exec(s)?.[1] || 0);
      const cache = (of("total_inactive_file") || of("inactive_file")) + (of("total_active_file") || of("active_file")) + of("slab_reclaimable");
      if (Number.isFinite(used)) return Math.max(0, Math.round((used - cache) / MB));
    } catch {
      // the other version
    }
  }
  return null;
}

/** MB still free under the container's limit; Infinity without one. */
export function memoryFreeMb(read) {
  const limit = memoryLimitMb(read);
  if (limit == null) return Infinity;
  return Math.max(0, limit - (memoryUsedMb(read) ?? 0));
}

/** MB this group may still move to the disk (its own limit, and what the machine has left). */
export function memorySwapFreeMb(read = (f) => readFileSync(f, "utf8")) {
  try {
    const most = read(`${GROUP}/memory.swap.max`).trim();
    const own = most === "max" ? Infinity : Number(most) - Number(read(`${GROUP}/memory.swap.current`).trim());
    const machine = Number(/^SwapFree:\s+(\d+)/m.exec(read("/proc/meminfo"))?.[1] || 0) * 1024 - SWAP_KEEP;
    const free = Math.min(own, machine);
    return Number.isFinite(free) ? Math.max(0, Math.round(free / MB)) : 0;
  } catch {
    return 0; // none, or cgroup v1
  }
}

/** How many programs of this group the system has ended because memory ran out. */
export function systemKills(read = (f) => readFileSync(f, "utf8")) {
  try {
    return Number(/^oom_kill (\d+)$/m.exec(read(`${GROUP}/memory.events`))?.[1] || 0);
  } catch {
    return 0;
  }
}

/** [pid] and every program it has started that still runs. */
export function treePids(pid) {
  const all = [pid];
  for (let i = 0; i < all.length && i < 50; i++) {
    try {
      for (const t of readdirSync(`/proc/${all[i]}/task`)) {
        all.push(...readFileSync(`/proc/${all[i]}/task/${t}/children`, "utf8").split(" ").filter(Boolean).map(Number));
      }
    } catch {
      // gone meanwhile
    }
  }
  return all;
}

/** MB of its own that program [pid] and what it started hold (on the disk too); 0 when it is gone. */
export function treeMb(pid) {
  let kb = 0;
  for (const p of treePids(pid)) {
    try {
      for (const m of readFileSync(`/proc/${p}/status`, "utf8").matchAll(/^(?:RssAnon|RssShmem|VmSwap):\s+(\d+)/gm)) kb += Number(m[1]);
    } catch {
      // gone meanwhile
    }
  }
  return Math.round(kb / 1024);
}

// Read once: a new limit means a new container.
const LIMIT_MB = memoryLimitMb();

/** The room this server plans with: its container's limit, else the machine's. */
export const roomMb = () => LIMIT_MB ?? Math.round(totalmem() / MB);

/** [share] of that room in bytes, never more than [maxMb] (for caches). */
export const cacheBytes = (share, maxMb, room = roomMb()) => Math.floor(Math.min(maxMb, room * share) * MB);

/** A Map that forgets its oldest entries over [maxBytes] or [maxEntries]. */
export class SizedMap {
  constructor({ maxBytes, maxEntries = Infinity }) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.bytes = 0;
    this.map = new Map();
  }
  get size() {
    return this.map.size;
  }
  get(key) {
    return this.map.get(key)?.value;
  }
  delete(key) {
    const e = this.map.get(key);
    if (!e) return false;
    this.bytes -= e.bytes;
    return this.map.delete(key);
  }
  set(key, value, bytes) {
    this.delete(key);
    if (bytes > this.maxBytes / 4) return this;
    this.map.set(key, { value, bytes });
    this.bytes += bytes;
    while (this.bytes > this.maxBytes || this.map.size > this.maxEntries) this.delete(this.map.keys().next().value);
    return this;
  }
}
