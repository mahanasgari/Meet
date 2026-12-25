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
 * What an account may not do on its plan, e.g. { keepOffline: 100 }. Empty =
 * no limits. Every server check and the app read the numbers from here; none
 * are decided yet, so it is empty for every plan (PLAN_LIMITS_ON is for later).
 */
export function planLimits(/* access */) {
  return {};
}
