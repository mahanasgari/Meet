// How often sign-in and sign-up may be tried. Iranian mobile carriers put
// thousands of people behind one address, so the limits per address are wide
// (they stop floods) and the tight ones are per username, code or email.
// Every number can be set with the environment variable next to it.

const LIMITS = {
  /** Wrong passwords and recovery codes per address, per 10 minutes. */
  loginFails: ["LOGIN_FAILS_PER_10MIN", 100],
  /** Google sign-ins per address, per 10 minutes. */
  google: ["GOOGLE_PER_10MIN", 100],
  /** Username sign-ups (tries) per address, per 10 minutes. */
  register: ["SIGNUP_TRIES_PER_10MIN", 60],
  /** New accounts or requests without an invite code per address, a day. */
  requestsPerDay: ["SIGNUP_PER_IP_DAY", 200],
  /** After this many from one address in a day the bot check gets harder. */
  hardPowAfter: ["SIGNUP_POW_HARD_AFTER", 20],
  /** The bot check: leading zero bits. The app refuses to solve more than 22. */
  powBits: ["SIGNUP_POW_BITS", 17],
  powHardBits: ["SIGNUP_POW_HARD_BITS", 19],
  /** Bot-check puzzles per address, per 10 minutes. */
  challenges: ["SIGNUP_CHALLENGES_PER_10MIN", 200],
  /** Tries with one invite code to make an account, a day. */
  triesPerCode: ["SIGNUP_TRIES_PER_CODE_DAY", 20],
  /** Wrong invite codes per address, per 10 minutes, whatever the way in. */
  redeemFails: ["REDEEM_FAILS_PER_10MIN", 60],
  /** Launch-code places taken without making an account (/invite/redeem) per address, a day. */
  launchPlaces: ["LAUNCH_PLACES_PER_IP_DAY", 200],
  /** Email / SMS code routes per address, per 10 minutes. */
  codeRoutes: ["CODE_ROUTES_PER_10MIN", 200],
  /** Emails and texts sent for one address, per hour (each target and SMS have their own caps). */
  codeSends: ["CODE_SENDS_PER_HOUR", 60],
  /** "Am I approved?" per waiting request / per address, per 10 minutes. */
  pollPerToken: ["SIGNUP_POLLS_PER_TOKEN_10MIN", 40],
  pollPerIp: ["SIGNUP_POLLS_PER_IP_10MIN", 3000],
  /** Requests waiting at once, in all. */
  maxPending: ["SIGNUP_MAX_PENDING", 2000],
};

/** { name: number } with the environment's values over the defaults. */
export function signupLimits(env = process.env) {
  return Object.fromEntries(
    Object.entries(LIMITS).map(([name, [key, fallback]]) => {
      const n = Number(env[key]);
      return [name, Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback];
    }),
  );
}
