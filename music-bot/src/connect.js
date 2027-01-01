// "Play on my other device" (like Spotify Connect): an account's devices
// (phone, PC, web) see each other and send each other commands — move the
// playing queue to another device, then pause / skip / seek / volume it
// from here. Kept in memory on home (like Listen Together rooms): nothing
// to keep once the apps are closed.
//
// Each open app long-polls POST /connect/poll: it says who it is and what
// it's playing, and gets the commands sent to it (or waits up to ~20 s for
// one) plus the account's other devices. POST /connect/send queues a
// command for one of them.

const ONLINE_MS = 45_000; // a device that hasn't polled for this long is gone
const MAX_WAIT_MS = 20_000;
/** Waiting requests of one account; more than that, and the oldest is answered. */
const MAX_WAITING = 60;
const FRONT_MS = 30_000; // one long poll and a bit
const MAX_QUEUED = 50;
const MAX_QUEUED_CHARS = 1_000_000; // a whole queue moved to the device is one command
const MAX_DEVICES = 30;
export const CONNECT_COMMANDS = new Set(["transfer", "handback", "play", "pause", "next", "prev", "seek", "volume", "stop"]);

const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");

export function cleanState(s) {
  if (!s || typeof s !== "object") return null;
  const t = s.track && typeof s.track === "object" ? s.track : null;
  return {
    track: t ? { id: str(t.id, 64), title: str(t.title, 200), artist: str(t.artist, 160), art: str(t.art, 400) || null } : null,
    playing: Boolean(s.playing),
    positionMs: Math.max(0, Math.round(Number(s.positionMs) || 0)),
    durationMs: Math.max(0, Math.round(Number(s.durationMs) || 0)),
    volume: Math.max(0, Math.min(100, Math.round(Number(s.volume) || 0))),
  };
}

/**
 * True when [b] differs from [a] (reported at [aAt]) more than playback moving
 * on: another song, play/pause, volume, duration, or the position more than
 * 3 s away from where [a] would be by [now] (a seek).
 */
export function changed(a, aAt, b, now) {
  if (!a || !b) return a !== b;
  if ((a.track?.id || "") !== (b.track?.id || "")) return true;
  if (a.playing !== b.playing || a.volume !== b.volume || a.durationMs !== b.durationMs) return true;
  if ((a.track?.title || "") !== (b.track?.title || "")) return true;
  const expected = a.positionMs + (a.playing ? Math.max(0, now - aAt) : 0);
  return Math.abs(b.positionMs - expected) > 3000;
}

export class Connect {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** uid -> { devices: Map<id, device>, queues: Map<id, cmd[]>, waiters: Set<fn>, seq } */
    this.users = new Map();
  }

  #user(uid) {
    let u = this.users.get(uid);
    if (!u) {
      // Numbers go on from the clock: after a restart, apps still hold the last
      // number they got and drop anything lower.
      u = { devices: new Map(), queues: new Map(), waiters: new Set(), seq: this.now() };
      this.users.set(uid, u);
    }
    return u;
  }

  /** [device] checks in (name, platform, what it plays, [front]: on screen now; older apps don't say). */
  hello(uid, { id, name, platform, state, front }) {
    const devId = str(id, 64);
    if (!devId) return null;
    const u = this.#user(uid);
    const before = u.devices.get(devId);
    const now = this.now();
    let next = state === undefined ? before?.state ?? null : cleanState(state);
    let nextAt = state === undefined ? before?.stateAt ?? 0 : now;
    // Only a real change counts (song, play/pause, volume, a seek), not the
    // position moving on while it plays: the others work that out from
    // positionMs + stateAt. Counting every poll's position made two devices
    // wake each other in a tight loop (constant requests; phones got hot).
    if (state !== undefined && before?.state && !changed(before.state, before.stateAt, next, now)) {
      next = before.state;
      nextAt = before.stateAt;
    }
    const d = {
      id: devId,
      name: str(name, 60) || before?.name || "Device",
      platform: str(platform, 20) || before?.platform || "",
      seen: now,
      front: front === true,
      away: front === false,
      state: next,
      stateAt: nextAt,
    };
    if (!before && u.devices.size >= MAX_DEVICES) {
      const last = [...u.devices.values()].sort((a, b) => a.seen - b.seen)[0];
      u.devices.delete(last.id);
      u.queues.delete(last.id);
    }
    u.devices.set(devId, d);
    // A new device, or a real playing change: the others hear of it.
    if (!before || before.stateAt !== d.stateAt || before.name !== d.name) this.#wake(u);
    return d;
  }

  /** The account's devices online now (but [except]), newest first. */
  devices(uid, except = null) {
    const u = this.users.get(uid);
    if (!u) return [];
    const now = this.now();
    const out = [];
    for (const d of u.devices.values()) {
      if (now - d.seen > ONLINE_MS) {
        u.devices.delete(d.id);
        u.queues.delete(d.id);
        continue;
      }
      if (d.id !== except) out.push({ id: d.id, name: d.name, platform: d.platform, state: d.state, stateAt: d.stateAt, ...(d.away ? { away: true } : {}) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The ids of [uid]'s devices whose app is on screen (newer apps say so). */
  onScreen(uid) {
    const now = this.now();
    return [...(this.users.get(uid)?.devices.values() || [])].filter((d) => d.front && now - d.seen < FRONT_MS).map((d) => d.id);
  }

  /** Queues [cmd] for device [target] of [uid]. False when it isn't online. */
  send(uid, from, target, cmd, args = {}) {
    if (!CONNECT_COMMANDS.has(cmd)) return false;
    const u = this.users.get(uid);
    if (!u || !this.devices(uid).some((d) => d.id === target)) return false;
    const q = u.queues.get(target) || [];
    q.push({ seq: ++u.seq, cmd, args: args && typeof args === "object" ? args : {}, from: str(from, 64), at: this.now() });
    if (q.length > MAX_QUEUED) q.splice(0, q.length - MAX_QUEUED);
    if (q.length > 1) {
      let chars = 0;
      const from = q.findLastIndex((c) => (chars += JSON.stringify(c.args).length) > MAX_QUEUED_CHARS);
      if (from >= 0) q.splice(0, Math.min(from + 1, q.length - 1)); // the newest always stays
    }
    u.queues.set(target, q);
    this.#wake(u);
    return true;
  }

  /** True while an app of [uid] waits on a poll: what is pushed now arrives. */
  listening(uid) {
    return Boolean(this.users.get(uid)?.waiters.size);
  }

  /** Takes back what no device of [uid] has confirmed yet: every [cmd] whose args [match]. */
  drop(uid, cmd, match) {
    const queues = this.users.get(uid)?.queues;
    for (const [id, q] of queues || []) queues.set(id, q.filter((c) => c.cmd !== cmd || !match(c.args)));
  }

  /** From the server itself: [cmd] for every device of [uid] online now, but [except]. How many got it. */
  push(uid, cmd, args = {}, { except = null } = {}) {
    const online = this.devices(uid, except);
    const u = this.users.get(uid);
    for (const d of online) {
      const q = u.queues.get(d.id) || [];
      q.push({ seq: ++u.seq, cmd, args, from: "", at: this.now() });
      if (q.length > MAX_QUEUED) q.splice(0, q.length - MAX_QUEUED);
      u.queues.set(d.id, q);
    }
    if (online.length) this.#wake(u);
    return online.length;
  }

  /**
   * Commands for [deviceId] after [since]. The device sends back the last
   * seq it got as [since] on its next poll: only then are those dropped (a
   * poll cut off on the way loses nothing).
   */
  take(uid, deviceId, since = 0) {
    const u = this.users.get(uid);
    const q = (u?.queues.get(deviceId) || []).filter((c) => c.seq > since);
    if (u) u.queues.set(deviceId, q);
    return q;
  }

  /**
   * Waits (up to [waitMs]) for a command for [deviceId] or a change among
   * the devices, then answers { commands, devices, key }. [mark](): something
   * else to wait for, a word that changes with it; it is part of the key.
   */
  async poll(uid, deviceId, { since = 0, waitMs = MAX_WAIT_MS, known = null, mark = null } = {}) {
    const u = this.#user(uid);
    const key = () => this.#devicesKey(uid, deviceId) + (mark ? `|${mark()}` : "");
    const ready = () => {
      const q = u.queues.get(deviceId) || [];
      if (q.some((c) => c.seq > since)) return true;
      return known != null && known !== key();
    };
    if (!ready() && waitMs > 0) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          u.waiters.delete(check);
          resolve();
        };
        // Too many wait: the one that waited longest is answered now.
        if (u.waiters.size >= MAX_WAITING) [...u.waiters][0].end();
        const check = () => {
          if (ready()) done();
        };
        const timer = setTimeout(done, Math.min(waitMs, MAX_WAIT_MS));
        timer.unref?.();
        check.end = done;
        u.waiters.add(check);
      });
    }
    return { commands: this.take(uid, deviceId, since), devices: this.devices(uid, deviceId), key: key() };
  }

  /** What a [mark] of [uid]'s polls stands for may have changed: they look again. */
  look(uid) {
    const u = this.users.get(uid);
    if (u) this.#wake(u);
  }

  /** Changes when a device comes, goes or its playing state changes. */
  #devicesKey(uid, except) {
    return this.devices(uid, except)
      .map((d) => `${d.id}:${d.stateAt}`)
      .join(",");
  }

  #wake(u) {
    for (const fn of [...u.waiters]) fn();
  }
}
