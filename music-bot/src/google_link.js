// POST /account/link/google: a Google account for the signed-in account.
// Phones and browsers send Google's ID token; a computer has the browser's
// one-time code, exchanged here once the person is confirmed.
import { exchangeDesktopCode } from "./google_auth.js";
import { Repeats } from "./repeats.js";

const reply = (status, body) => ({ status, body });

export class GoogleLink {
  /** [stillIn](session): that sign-in still counts (Google's answer can take a while). */
  constructor({ accounts, safety, verifier, repeats = new Repeats(), stillIn = () => true, exchange = exchangeDesktopCode }) {
    Object.assign(this, { accounts, safety, verifier, repeats, stillIn, exchange });
    this.running = new Map(); // the same request twice at once: one exchange
  }

  /** Links the [verified] Google account to [session]'s: { status, body }. */
  link(session, body, verified) {
    // Like changing the phone or email: a stolen session alone must
    // not be able to attach the thief's Google account.
    const refusal = this.safety.confirm(session, body);
    if (refusal) return refusal;
    try {
      const r = this.accounts.linkGoogle({
        uid: session.uid,
        googleSub: verified.sub,
        googleEmail: verified.email,
        googleName: verified.name,
        googlePicture: verified.picture,
      });
      return reply(200, { ...r, googleEmail: verified.email });
    } catch (e) {
      const code = String(e.message);
      return reply(code === "google_taken" ? 409 : 400, { error: code });
    }
  }

  /**
   * The same with { code, codeVerifier, redirectUri, password? }. A code works
   * once, so the person is confirmed before Google is asked: after a wrong
   * password it can be sent again. A repeat after a lost answer gets that
   * answer, while the account is still linked to it.
   */
  async byCode(session, body) {
    const refusal = this.safety.confirm(session, body);
    if (refusal) return refusal;
    const { code, codeVerifier, redirectUri } = body;
    const key = Repeats.key(session.uid, "link/google", { code, codeVerifier, redirectUri });
    const before = this.repeats.get(key);
    if (before && this.accounts.record(session.uid)?.googleSub === before.sub) return reply(200, before.answer);
    let work = this.running.get(key);
    if (!work) {
      work = this.#exchangeAndLink(session, body, key).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  async #exchangeAndLink(session, body, key) {
    if (!this.verifier.enabled) return reply(404, { error: "google_disabled" });
    // Without Google's keys the answer couldn't be checked: the code stays unused.
    if (!(await this.verifier.keys()).keys.length) return reply(502, { error: "google_unreachable" });
    const x = await this.exchange(body);
    if (x.error) return reply(x.status, { error: x.error });
    const verified = await this.verifier.verify(x.idToken);
    if (!verified) return reply(401, { error: "bad_google_token" });
    if (!this.stillIn(session)) return reply(401, { error: "unauthorized", signedOut: true });
    const r = this.link(session, body, verified);
    if (r.status === 200) this.repeats.keep(key, { sub: verified.sub, answer: r.body });
    return r;
  }
}
