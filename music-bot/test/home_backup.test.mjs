// deploy/home-backup/mp-home-backup.sh with fake folders: docker, ssh and
// chown are small stand-ins, bl-store is the real mp-store-receive.sh.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const deploy = fileURLToPath(new URL("../../deploy/home-backup/", import.meta.url));
const skip = ["zstd", "tar", "python3"].some((c) => spawnSync(c, ["--version"]).status !== 0) && "needs zstd, tar and python3";
const DBS = ["shared/shared.db", "pay/payments.db", "sessions/sessions.db", "support/support.db", "legal/reports.db", "friends/friends.db"];
const PICS = ["r_00000000000000a1.jpg", "r_00000000000000b2.png", "r_00000000000000c3.webp"];
let root, shares, open;

const put = (file, text, mode = 0o644) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode });
};

before(() => {
  if (skip) return;
  root = mkdtempSync(join(tmpdir(), "backup-"));
  shares = join(root, "shares");
  put(join(root, "bin/docker"), `#!/bin/bash
case "$1" in
  inspect) echo true ;;
  exec)
    while [ "$1" != music-bot ]; do shift; done; shift
    [ "$1" = node ] || exit 0
    [ "$2" = tg-upload.mjs ] && { echo SENT; exit 0; }
    MP_SHARES="${shares}" exec "${process.execPath}" "\${@:2}" ;;
esac`, 0o755);
  put(join(root, "bin/ssh"), `#!/bin/bash
SSH_ORIGINAL_COMMAND="\${!#}" MP_STORE_DIR="${root}/store" exec bash "${deploy}mp-store-receive.sh"`, 0o755);
  put(join(root, "bin/chown"), "#!/bin/bash\n", 0o755);
  mkdirSync(join(shares, "monitor"), { recursive: true });
  put(join(shares, "pay/pay_prices.json"), "{}");
  put(join(shares, "users/u1.jsonl"), "{}\n");
  put(join(shares, "archive/tg.session"), "secret");
  PICS.forEach((f, i) => {
    put(join(shares, "pay-receipts", f), Buffer.alloc(700_000, i + 1));
    utimesSync(join(shares, "pay-receipts", f), 1000 + i, 1000 + i);
  });
  put(join(shares, "pay-receipts/r_00000000000000d4.jpg.tmp"), "half");
  // Live databases: the server has them open and the row is only in the WAL.
  open = DBS.map((f) => {
    mkdirSync(dirname(join(shares, f)), { recursive: true });
    const db = new DatabaseSync(join(shares, f));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x); INSERT INTO t VALUES('last')");
    return db;
  });
});
after(() => {
  open?.forEach((db) => db.close());
  if (root) rmSync(root, { recursive: true, force: true });
});

function run(env = {}) {
  rmSync(join(root, "store"), { recursive: true, force: true });
  put(join(root, "store/catalog-20260101-003000.tar.zst"), "x"); // bl-store always has some
  const r = spawnSync("bash", [join(deploy, "mp-home-backup.sh")], {
    env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, MP_BACKUP_SHARES: shares, MP_BACKUP_LOG: join(root, "log"), ...env },
  });
  const file = readdirSync(join(root, "store")).find((f) => f.startsWith("data-"));
  const out = mkdtempSync(join(root, "out-"));
  execFileSync("tar", ["--zstd", "-xf", join(root, "store", file), "-C", out]);
  return { code: r.status, out, status: JSON.parse(readFileSync(join(shares, "monitor/backup.json"), "utf8")), log: readFileSync(join(root, "log"), "utf8") };
}

test("payments, receipts and the launch's databases are in it, each one consistent", { skip }, () => {
  const { code, out, status, log } = run({ MP_BACKUP_RECEIPTS_MAX_MB: "1000" });
  assert.equal(code, 0, log);
  assert.equal(status.ok, true);
  for (const f of DBS) {
    assert.deepEqual(readdirSync(join(out, dirname(f))).filter((x) => x.includes(".db")), [f.split("/")[1]], "one file, no WAL");
    const db = new DatabaseSync(join(out, f), { readOnly: true });
    assert.equal(db.prepare("SELECT x FROM t").get().x, "last", f);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    db.close();
  }
  assert.deepEqual(readdirSync(join(out, "pay-receipts")).sort(), PICS);
  assert.deepEqual(readFileSync(join(out, "pay-receipts", PICS[1])), readFileSync(join(shares, "pay-receipts", PICS[1])));
  assert.ok(readdirSync(join(out, "pay")).includes("pay_prices.json"));
  assert.ok(readdirSync(join(out, "users")).includes("u1.jsonl"));
  assert.ok(!readdirSync(out).includes("archive"), "no login secrets");
  assert.ok(!readdirSync(shares).includes("dbbak"), "nothing left on the server");
});

test("receipt pictures stay on home unless a limit is set", { skip }, () => {
  const { code, out, status, log } = run();
  assert.equal(code, 0, log);
  assert.equal(status.ok, true);
  assert.ok(!readdirSync(out).includes("pay-receipts"));
  assert.ok(readdirSync(join(out, "pay")).includes("payments.db"));
});

test("too many receipts: the newest that fit, everything else, and a failed status", { skip }, () => {
  const { code, out, status } = run({ MP_BACKUP_RECEIPTS_MAX_MB: "1" });
  assert.equal(code, 1);
  assert.equal(status.ok, false);
  assert.match(status.detail, /2 oldest receipt pictures did not fit/);
  assert.deepEqual(readdirSync(join(out, "pay-receipts")), [PICS[2]]);
  assert.ok(readdirSync(join(out, "pay")).includes("payments.db"));
});
