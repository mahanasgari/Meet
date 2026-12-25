import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InviteStore, describeInvites, inviteReward, linkCode, renderInvitePage } from "../src/invites.js";

const NOW = Date.parse("2026-12-25T12:00:00Z");

test("invites show how far each friend got: sent, joined, active", () => {
  const inv = new InviteStore(mkdtempSync(join(tmpdir(), "inv-")));
  inv.setDefaultQuota(5);
  const me = "aaaaaaaaaaaa";
  const a = inv.createForUser(me, "Friend");
  const b = inv.createForUser(me, "Friend");
  const c = inv.createForUser(me, "Friend");
  inv.redeem(b.code);
  inv.redeem(c.code);
  const names = { [b.uid]: "neda", [c.uid]: "reza" };
  const seen = { [b.uid]: new Date(NOW - 2 * 86_400_000).toISOString(), [c.uid]: new Date(NOW - 20 * 86_400_000).toISOString() };
  const d = describeInvites(inv.listByCreator(me), {
    usernameOf: (u) => names[u] || null,
    lastSeen: (u) => seen[u] || null,
    base: "https://music.example",
    now: NOW,
  });
  const by = Object.fromEntries(d.map((x) => [x.code, x]));
  assert.equal(by[a.code].status, "sent");
  assert.equal(by[a.code].friend, null);
  assert.equal(by[b.code].status, "active");
  assert.equal(by[b.code].friend, "neda");
  assert.equal(by[c.code].status, "joined");
  assert.equal(by[a.code].link, `https://music.example/i/${a.code.replace("-", "")}`);
  assert.ok(!JSON.stringify(d).includes(b.uid), "no uids leave the server");
  assert.deepEqual(inviteReward(d), { on: false, daysPerFriend: 7, activeFriends: 1, earnedDays: 0 });
  assert.equal(inviteReward(d, { on: true }).earnedDays, 7);
});

test("the invite link page shows the inviter and the code, escaped", () => {
  assert.equal(linkCode("k7p2-qx9m"), "K7P2QX9M");
  const html = renderInvitePage({ username: "sara", name: "<Sara>" }, { base: "https://m.example", code: "K7P2QX9M" });
  assert.match(html, /&#60;Sara&#62; invited you to MiniPlayer/);
  assert.match(html, /K7P2-QX9M/);
  assert.match(html, /miniplayer:\/\/i\/K7P2QX9M/);
  assert.ok(!html.includes("<Sara>"));
  assert.match(renderInvitePage(null, { base: "", code: "K7P2QX9M" }), /no longer works/);
});
