// What an app is told when a list is longer than we keep, and where friend
// and room links lead on an iPhone (there is no app to open).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { renderFriendPage } from "../src/friends.js";
import { renderRoomPage } from "../src/friends_now.js";
import { startServer } from "./real_server.mjs";

let s;
before(async () => (s = await startServer()));
after(() => s?.stop());

test("a shared playlist says how many songs didn't fit", async () => {
  const me = { token: (await s.register({ username: "long_l", inviteCode: (await s.invite("L")).code }, { ip: "5.6.6.1" })).body.token };
  const tracks = (n) => Array.from({ length: n }, (_, i) => ({ id: `yt_${String(i).padStart(11, "a")}`, t: `S${i}`, a: "Ebi", d: 200, u: `https://www.youtube.com/watch?v=${String(i).padStart(11, "a")}` }));
  const big = (await s.post("/share", { name: "Mine", tracks: tracks(620) }, me)).body;
  assert.deepEqual([big.count, big.total, typeof big.code], [500, 620, "string"]);
  const small = (await s.post("/share", { name: "Mine", tracks: tracks(3) }, me)).body;
  assert.deepEqual([small.count, small.total], [3, undefined]);
});

test("friend and room links open the web app on an iPhone", () => {
  const friend = renderFriendPage({ username: "sara", name: "Sara" }, { base: "https://x.example", code: "K7P2QX9M" });
  assert.match(friend, /open\.href = '\/\?f=K7P2QX9M'/);
  const room = renderRoomPage({ song: "A" }, { base: "https://x.example", code: "abcd1234" });
  assert.match(room, /'\/\?j=abcd1234'/);
});
