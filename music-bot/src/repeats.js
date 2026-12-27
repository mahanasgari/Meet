// Apps on a bad line send the same request again when its answer got lost.
// For calls that work once (a sign-up, a new password, a new recovery code,
// an invite) the second one gets the first one's answer for a short while.
// In memory only, under a hash: the request itself (passwords) isn't kept.
import { createHash } from "node:crypto";

/**
 * The app's own number for its device, or null: long, random, made up by the
 * app. Addresses, phone names and times are shared by many people, so only
 * this one says that the same device asks again.
 */
export const deviceNumber = (v) => (typeof v === "string" && /^[\w-]{16,64}$/.test(v) ? v : null);

export class Repeats {
  constructor({ keepMs = 2 * 60_000, max = 500, now = Date.now } = {}) {
    Object.assign(this, { keepMs, max, now, kept: new Map() });
  }

  /** [who] sent it (uid or address), [what] it is, and everything in it. */
  static key(who, what, body) {
    return createHash("sha256").update(JSON.stringify([who, what, body])).digest("base64url");
  }

  /** The answer this request got before, or null. */
  get(key, keepMs = this.keepMs) {
    const k = this.kept.get(key);
    return k && this.now() - k.at < Math.min(keepMs, this.keepMs) ? k.answer : null;
  }

  /** Remembers [answer], and gives it back. */
  keep(key, answer) {
    this.kept.delete(key);
    this.kept.set(key, { at: this.now(), answer });
    for (const [k, v] of this.kept) {
      if (this.kept.size <= this.max && this.now() - v.at < this.keepMs) break;
      this.kept.delete(k);
    }
    return answer;
  }
}
