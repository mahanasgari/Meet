// Launch codes: one invite code that many different people use, up to a
// number the owner sets. Unlike a personal code (invites.js), which has one
// uid, everybody who uses a launch code gets a new uid of their own: a
// "place", kept as an ordinary entry in the invites (so it shows in the
// Users list and can be blocked) with [launch] = the code. Only home gives
// places out; it does so in one step, so the maximum always holds.
import { randomBytes } from "node:crypto";
import { newCode, normalizeCode } from "./invites.js";
import { Repeats, deviceNumber } from "./repeats.js";

/** A place nobody made an account on is given back after this. */
export const PLACE_KEEP_MS = 30 * 86_400_000;
const MAX_PEOPLE = 100_000;
/** A device that asks again this soon (its answer got lost) has its place already. */
const SAME_DEVICE_MS = 30 * 60_000;

export class LaunchCodes {
  /** [backend] (shared_docs) keeps the codes; [readOnly]: a mirror. */
  constructor({ invites, accounts, backend, readOnly = false, now = Date.now }) {
    Object.assign(this, { invites, accounts, backend, readOnly, now });
    this.given = new Repeats({ keepMs: SAME_DEVICE_MS, max: 5000, now: () => this.now() }); // device + code -> uid
    const load = () => Object.assign(Object.create(null), backend.load());
    this.data = load();
    backend.onChange(() => (this.data = load()));
    invites.launch = this; // the sign-up paths ask here first
  }

  get(code) {
    return this.data[normalizeCode(code)] || null;
  }

  #places(key) {
    return Object.values(this.invites.data.invites).filter((e) => e.launch === key);
  }

  /** The place [uid] has on [code], or null. */
  placeOf(code, uid) {
    return (uid && this.#places(normalizeCode(code)).find((e) => e.uid === uid)) || null;
  }

  #given(device, key) {
    return deviceNumber(device) && Repeats.key(device, "launch", key);
  }

  /**
   * The place [device] (the app's own number) just got on [code], or null:
   * { uid, created, refusal }. [refusal]: why it can't be had again. Once it
   * is an account, the number opens nothing (invite_used).
   */
  placeOfDevice(code, device) {
    const key = this.#given(device, normalizeCode(code));
    const place = key && this.placeOf(code, this.given.get(key));
    if (!place) return null;
    const refusal = place.disabled ? "blocked" : this.accounts.usernameOf(place.uid) ? "invite_used" : null;
    return { uid: place.uid, created: place.created, refusal };
  }

  #clean({ label, max, endsAt, paused }) {
    const name = String(label ?? "").trim().slice(0, 60);
    if (!name) throw new Error("bad_label");
    if (!Number.isInteger(max) || max < 1 || max > MAX_PEOPLE) throw new Error("bad_max");
    const end = endsAt ? Date.parse(endsAt) : null;
    if (Number.isNaN(end)) throw new Error("bad_end");
    return { label: name, max, endsAt: end ? new Date(end).toISOString() : null, paused: Boolean(paused) };
  }

  create(input) {
    if (this.readOnly) throw new Error("home_unreachable");
    const fields = this.#clean(input);
    let code;
    do code = newCode();
    while (this.data[code] || this.invites.peek(code));
    this.data[code] = { ...fields, createdAt: new Date(this.now()).toISOString() };
    this.backend.save(this.data);
    return this.describe(code);
  }

  /** Changes what [patch] has (label, max, endsAt, paused); null when unknown. */
  update(code, patch) {
    if (this.readOnly) throw new Error("home_unreachable");
    const key = normalizeCode(code);
    const cur = this.data[key];
    if (!cur) return null;
    this.data[key] = { ...cur, ...this.#clean({ ...cur, ...patch }) };
    this.backend.save(this.data);
    return this.describe(key);
  }

  /**
   * Why nobody new can use [code] now (code_paused, code_ended, code_full), or
   * null. A [device] that has a place already isn't new (placeOfDevice).
   */
  refusal(code, device = null) {
    const key = normalizeCode(code);
    const c = this.data[key];
    if (!c) return "invalid_code";
    const had = this.placeOfDevice(key, device);
    if (had) return had.refusal;
    if (c.paused) return "code_paused";
    if (c.endsAt && this.now() >= Date.parse(c.endsAt)) return "code_ended";
    this.sweep();
    return this.#places(key).length >= c.max ? "code_full" : null;
  }

  /**
   * A new uid with a place on [code], or the one [device] got just now; the
   * check and the taking are one step. Null when refused.
   */
  claim(code, device = null) {
    if (this.readOnly) throw new Error("home_unreachable");
    if (this.refusal(code, device)) return null;
    const key = normalizeCode(code);
    const had = this.placeOfDevice(key, device);
    const uid = had?.uid || randomBytes(6).toString("hex");
    const given = this.#given(device, key);
    if (given) this.given.keep(given, uid);
    if (had) return uid;
    this.invites.member({ uid, name: `${this.data[key].label}: no account yet`, source: "launch", launch: key, now: this.now() });
    return uid;
  }

  /** Gives back places without an account after 30 days; their tokens stop. */
  sweep() {
    if (this.readOnly) return;
    const old = Object.values(this.invites.data.invites).filter((e) => e.launch && this.now() - Date.parse(e.created) > PLACE_KEEP_MS);
    if (!old.length) return;
    const withAccount = this.accounts.uids();
    for (const e of old) if (!withAccount.has(e.uid)) this.invites.remove(e.uid);
  }

  /** For the dashboard: the code, how many joined and who. */
  describe(code) {
    const c = this.data[code];
    const people = this.#places(code)
      .map((e) => ({ uid: e.uid, username: this.accounts.usernameOf(e.uid), at: e.created, blocked: Boolean(e.disabled) }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return { code, ...c, used: people.length, joined: people.filter((p) => p.username).length, refusal: this.refusal(code), people };
  }

  list() {
    this.sweep();
    return Object.keys(this.data).map((c) => this.describe(c)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
}
