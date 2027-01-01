// deploy/home-backup/mp-home-backup.sh with fake folders: docker, ssh and
// chown are small stand-ins, bl-store is the real mp-store-receive.sh.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AccountStore } from "../src/accounts.js";
import { Friends } from "../src/friends.js";
import { ContentReports } from "../src/legal_pages.js";
import { FROM_BACKUP } from "../src/talks.js";

const deploy = fileURLToPath(new URL("../../deploy/home-backup/", import.meta.url));
const skip = ["zstd", "tar", "python3"].some((c) => spawnSync(c, ["--version"]).status !== 0) && "needs zstd, tar and python3";
const DBS = ["shared/shared.db", "pay/payments.db", "sessions/sessions.db", "support/support.db", "legal/reports.db", "friends/friends.db"];
// What was written and said is in no copy (LEFT_OUT in the script).
const ali = "aaaaaaaaaaaa", sara = "bbbbbbbbbbbb", nima = "cccccccccccc";
const accounts = new AccountStore({ dir: mkdtempSync(join(tmpdir(), "backup-accounts-")) });
Object.assign(accounts.data.users, { ali: { uid: ali }, sara: { uid: sara }, nima: { uid: nima } });
const clock = { t: 1_800_000_000_000 };
const store = (file) => new Friends({ file, accounts, on: () => true, threads: () => true, now: () => (clock.t += 1000) });
const song = (c) => ({ id: `yt_${c.repeat(11)}`, title: `Song ${c}`, artist: "Ebi", d: 200 });
let cids = 0;
const say = (f, from, to, text, o) => f.talks.send(from, to, { cid: String(++cids).padStart(16, "0"), text, ...o }).item;
const befriend = (f, a, b) => {
  f.act(a, { action: "request", user: accounts.usernameOf(b) });
  f.act(b, { action: "accept", user: accounts.usernameOf(a) });
};
/** Words of theirs that must be nowhere in a backup. */
const SECRETS = ["Meet me at the old bridge", "Please tell nobody", "an insult nobody should read"];
let live;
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
  mkdirSync(join(shares, "friends"), { recursive: true });
  live = store(join(shares, "friends/friends.db"));
  befriend(live, ali, sara);
  befriend(live, ali, nima);
  for (const x of [ali, sara, nima]) live.talks.opened(x);
  live.songs.send(ali, sara, song("a"), "from me");
  say(live, sara, ali, `${SECRETS[0]}, ${"x".repeat(900)}`, { replyTo: "s1" });
  live.songs.send(sara, ali, song("b"), "an answer", { replyTo: "t1" });
  for (let i = 0; i < 25; i++, clock.t += 3000) say(live, ali, sara, `${SECRETS[1]} ${i} ${"y".repeat(900)}`);
  live.talks.react(sara, ali, "s1", "🔥");
  live.talks.react(ali, sara, "t1", "❤️");
  live.privacy.change(sara, { private: [{ id: "hour1234", agoMs: 0, ms: 3_600_000 }] });
  const reports = new ContentReports({ file: join(shares, "legal/reports.db") });
  reports.add({ kind: "other", type: "message", target: "A message from @ali", details: `Reported:\n@ali: ${SECRETS[2]}`, name: "@sara", contact: "",
    item: { k: "message", id: "t3", uid: ali, show: { words: SECRETS[2] } } });
  reports.add({ kind: "copyright", type: "song", target: "a song", details: "it is mine", name: "N", contact: "c" });
  reports.db.exec("CREATE TABLE t(x); INSERT INTO t VALUES('last')");
  live.db.exec("CREATE TABLE t(x); INSERT INTO t VALUES('last')");
  // Live databases: the server has them open and the row is only in the WAL.
  open = DBS.filter((f) => !/friends\.db|reports\.db/.test(f)).map((f) => {
    mkdirSync(dirname(join(shares, f)), { recursive: true });
    const db = new DatabaseSync(join(shares, f));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x); INSERT INTO t VALUES('last')");
    return db;
  });
});
after(() => {
  live?.db.close();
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

/** Every file of a folder: its path and bytes. */
const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
const all = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));

test("what people wrote to each other is in no copy; friends, songs and choices are", { skip }, () => {
  const inFiles = (dir) => SECRETS.filter((words) => files(dir).some((f) => readFileSync(f).includes(words)));
  assert.deepEqual(inFiles(shares), SECRETS); // the live files have them, before and after
  const { code, out, log } = run();
  assert.equal(code, 0, log);
  assert.deepEqual([inFiles(out), inFiles(shares)], [[], SECRETS]);
  assert.equal(live.talks.page(ali, sara).items.length, 28);

  const copy = new DatabaseSync(join(out, "friends/friends.db"), { readOnly: true });
  const made = "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
  assert.deepEqual(all(copy, made), all(live.db, made)); // the same tables, indexes and triggers
  const empty = ["texts", "text_words", "talk_log"], changed = ["reactions"];
  for (const { name } of all(live.db, "SELECT name FROM sqlite_schema WHERE type = 'table'")) {
    const [has, had] = [copy, live.db].map((d) => all(d, `SELECT * FROM "${name}"`));
    if (empty.includes(name)) assert.deepEqual([has.length, had.length > 0], [0, true], name);
    else if (!changed.includes(name)) assert.deepEqual(has, had, name);
  }
  assert.deepEqual(all(copy, "SELECT kind, item FROM reactions"), [{ kind: "s", item: 1 }]);
  assert.equal(copy.prepare("PRAGMA user_version").get().user_version, FROM_BACKUP);
  copy.close();
  const reports = new DatabaseSync(join(out, "legal/reports.db"), { readOnly: true });
  assert.deepEqual(all(reports, "SELECT type, target, details, name FROM content_reports"), [
    { type: "message", target: "A message from @ali", details: "(The words are not in the backup.)", name: "@sara" },
    { type: "song", target: "a song", details: "it is mine", name: "N" },
  ]);
  assert.deepEqual(all(reports, "SELECT item FROM content_reports").map((r) => JSON.parse(r.item)), [{ k: "message", id: "t3", uid: ali }, null]); // which one, without its words
  reports.close();
});

test("a copy put back: threads show the songs, the apps keep their messages, and no number is given twice", { skip }, () => {
  const { out } = run();
  // After the copy was made: more is said, two become friends, and then the disk is lost.
  say(live, ali, sara, "after the copy");
  live.songs.send(ali, sara, song("c"));
  say(live, ali, nima, "their first");
  const lateSong = live.db.prepare("SELECT MAX(id) AS id FROM songs").get().id;
  const phones = { ali: live.talks.page(ali, sara), sara: live.talks.page(sara, ali), nima: live.talks.page(nima, ali) };
  const old = live.talks.since(sara, ali, phones.sara.cursor);
  assert.deepEqual([old.items, old.restored], [[], undefined]);

  const file = join(out, "friends/friends.db"), twice = join(out, "friends/twice.db");
  copyFileSync(file, twice);
  const f = store(file);
  for (const [uid, other, phone] of [[ali, sara, phones.ali], [sara, ali, phones.sara]]) {
    const r = f.talks.since(uid, other, phone.cursor);
    assert.deepEqual([r.restored, r.reset, r.items.map((i) => i.id), r.can_write], [true, undefined, ["s1", "s2"], true]);
    assert.equal(r.items[1].reply_to, "t1"); // the phone still has it
    assert.deepEqual([r.items[0].reactions, r.quotes], [uid === ali ? { theirs: "🔥" } : { mine: "🔥" }, []]);
    assert.deepEqual(f.talks.since(uid, other, r.cursor).items, []); // from here on as always
  }
  // A thread that began after the copy: nothing here, and nothing to throw away.
  const began = f.talks.since(nima, ali, phones.nima.cursor);
  assert.deepEqual([began.restored, began.items], [true, []]);
  assert.deepEqual(f.talks.list(ali).map((x) => [x.user, x.last.id]), [["sara", "s2"]]);
  assert.deepEqual(f.talks.counts(sara), { texts: 0, reactions: 0 });
  assert.equal(f.privacy.privateLeft(sara) > 0, true);
  // New ones: numbers no phone has.
  const known = new Set([...phones.ali.items, ...phones.sara.items].map((i) => i.id));
  const { cursor } = f.talks.page(sara, ali);
  const next = say(f, ali, sara, "back again", { replyTo: "s1" });
  assert.ok(!known.has(next.id) && Number(next.id.slice(1)) > 1000);
  f.songs.send(ali, sara, song("d"));
  assert.ok(f.db.prepare("SELECT MAX(id) AS id FROM songs").get().id > lateSong);
  assert.deepEqual(f.talks.since(sara, ali, cursor).items.map((i) => i.text ?? i.track.title), ["back again", "Song d"]);
  // A phone that comes only now hears the same, with what is new.
  const late = f.talks.since(sara, ali, phones.sara.cursor);
  assert.deepEqual([late.restored, late.items.length], [true, 4]);
  // Another friendship is another one after that too.
  f.act(ali, { action: "remove", user: "sara" });
  befriend(f, ali, sara);
  assert.equal(f.talks.since(sara, ali, phones.sara.cursor).reset, true);
  // The next start is no second return.
  f.db.close();
  const again = store(file);
  assert.equal(again.db.prepare("PRAGMA user_version").get().user_version, 0);
  assert.equal(again.talks.since(ali, nima, again.talks.page(ali, nima).cursor).restored, undefined);
  // The same copy once more: other numbers than after the first time.
  const songs = again.db.prepare("SELECT MAX(id) AS id FROM songs").get().id;
  const texts = Number(next.id.slice(1));
  again.db.close();
  const second = store(twice);
  clock.t += 60_000;
  assert.ok(Number(say(second, ali, sara, "once more").id.slice(1)) > texts);
  second.songs.send(ali, sara, song("e"));
  assert.ok(second.db.prepare("SELECT MAX(id) AS id FROM songs").get().id > songs);
  assert.equal(second.talks.since(sara, ali, phones.sara.cursor).restored, true);
  second.db.close();
});
