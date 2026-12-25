// Which build an account is offered. Three manifests in SHARES/app, all in
// latest.json's format: team.json (every new build), beta.json (builds the
// team tried) and latest.json (everyone). team.json and beta.json are only
// given to signed-in accounts of that group; their files sit in app/files
// under names nobody can guess.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const GROUPS = ["everyone", "beta", "team"];
export const PLANS = ["free", "plus", "family", "gift"];

const READS = { team: ["team", "beta", "latest"], beta: ["beta", "latest"], everyone: ["latest"] };

function manifest(dir, name) {
  try {
    const m = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
    return Number.isInteger(m?.build) && m.files && typeof m.files === "object" ? m : null;
  } catch {
    return null; // nothing published there
  }
}

/**
 * The newest build [group] may have; with [platform] (android-arm64, linux...)
 * only builds that have a file for it, so an Android-only test build doesn't
 * hide a release from a PC. null when there is none.
 */
export function updateFor({ dir, group = "everyone", platform = "" }) {
  let best = null;
  for (const name of READS[group] || READS.everyone) {
    const m = manifest(dir, name);
    if (!m || (platform && !Object.hasOwn(m.files, platform))) continue;
    if (!best || m.build > best.build) best = { ...m, channel: name === "latest" ? "everyone" : name };
  }
  return best;
}

/** How long a paid plan keeps working after its end (renew banner shows). */
export const GRACE_MS = 3 * 86_400_000;

/**
 * The plan in force now: a paid or gift plan past its end is "free". With
 * [graceMs], a plan that ended less than that ago is still in force and says
 * grace: true.
 */
export function activePlan(plan, now = Date.now(), { graceMs = 0 } = {}) {
  if (!plan || !PLANS.includes(plan.id) || plan.id === "free") return { id: "free", until: null };
  const end = plan.until ? Date.parse(plan.until) : null;
  if (end !== null && end <= now) {
    if (graceMs > 0 && end + graceMs > now) return { id: plan.id, until: plan.until, grace: true };
    return { id: "free", until: null };
  }
  return { id: plan.id, until: plan.until || null };
}

/**
 * The numbers of each plan, and the only place they are written: every server
 * check reads them here and the app gets them from /account/me, so changing
 * one needs no new app. A missing number = no limit.
 *   keepOffline   songs kept offline that the listener chose. Counted by the
 *                 app alone, on each device: the server can't see what a
 *                 device holds, so a changed app could go past it.
 *   uploadsSongs  uploaded songs (home refuses more: uploads.js)
 *   jamListeners  guests in a Listen Together room, without its host (home
 *                 refuses more: jam_seats.js)
 *   skipsPerHour  taps on Next in an hour (the app counts them). Choosing a
 *                 song from any list is never limited
 *   allTimeStats  0: the You page shows this week, month and year; the rest
 *                 (all time, hours, moods, languages) comes with a plan
 */
const PAID = { uploadsSongs: 1000, jamListeners: 10 };
export const PLAN_LIMITS = {
  free: { keepOffline: 100, uploadsSongs: 200, jamListeners: 2, skipsPerHour: 15, allTimeStats: 0 },
  plus: PAID,
  family: PAID,
  gift: PAID,
};

/** The numbers of [access]'s plan (accounts.access()); no plan = Free's. */
export function planLimits(access) {
  return { ...(PLAN_LIMITS[access?.plan?.id] || PLAN_LIMITS.free) };
}

/**
 * The limits [uid] is held to now: {} while the switch free_limits is off for
 * them. An account without a username is Free. [plan]: that plan's numbers
 * instead of their own. A switch with a minimum build or a platform needs
 * [build] and [platform], which only /account/me knows: uploads and rooms are
 * then not limited.
 */
export function limitsFor(uid, { accounts, flags, build, platform, plan } = {}) {
  if (!uid || !accounts || !flags) return {};
  const access = accounts.access(uid);
  const on = flags.evaluate({ uid, username: accounts.usernameOf(uid) || null, group: access.group, build, platform });
  if (!on.free_limits) return {};
  return planLimits(plan ? { plan: { id: plan } } : access);
}
