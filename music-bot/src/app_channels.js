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

/** The plan in force now: a paid or gift plan past its end is "free". */
export function activePlan(plan, now = Date.now()) {
  if (!plan || !PLANS.includes(plan.id) || plan.id === "free") return { id: "free", until: null };
  if (plan.until && Date.parse(plan.until) <= now) return { id: "free", until: null };
  return { id: plan.id, until: plan.until || null };
}
