// Background questions rest when they are refused again and again: a server
// that is turned away gets nothing from asking on, only more refusals.
const MIN = 60_000;
const REFUSED = /\b(403|429)\b/;

export class Rest {
  /** After [after] refusals in a row [firstMs], then twice as long each time, up to [maxMs]. */
  constructor(what, { after = 3, firstMs = 10 * MIN, maxMs = 120 * MIN, now = () => performance.now(), log = console } = {}) {
    Object.assign(this, { what, after, firstMs, maxMs, now, log });
    this.count = 0;
    this.until = -Infinity;
  }

  resting() {
    return this.now() < this.until;
  }

  refused() {
    if (this.resting() || ++this.count < this.after) return;
    const ms = Math.min(this.maxMs, this.firstMs * 2 ** (this.count - this.after));
    this.until = this.now() + ms;
    this.log.error(`[rest] ${this.what} refused ${this.count} times in a row; resting for ${Math.round(ms / MIN)} min`);
  }

  answered() {
    this.count = 0;
    this.until = -Infinity;
  }

  /** Counts [error] when it is a refusal, and says whether it was one. */
  note(error) {
    const refused = REFUSED.test(String(error?.message || error));
    if (refused) this.refused();
    return refused;
  }
}
