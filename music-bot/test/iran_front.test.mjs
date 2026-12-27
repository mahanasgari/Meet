// The Iran servers' nginx maps (deploy/iran-front/mp-ids.conf and the one
// mp-blocked-map.py writes), read and evaluated here the way nginx does:
// the first matching regex in the order written, else the default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./temp_dirs.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { youtubeId } from "../src/blocked_songs.js";

const front = new URL("../../deploy/iran-front/", import.meta.url).pathname;
const conf = (name) => readFileSync(join(front, name), "utf8");

function parseMaps(text) {
  const unquote = (s) => s.replace(/^"(.*)"$/, "$1");
  return [...text.matchAll(/^map\s+("[^"]*"|\S+)\s+\$(\w+)\s*\{\n([\s\S]*?)^\}/gm)].map(([, source, name, body]) => {
    const map = { source: unquote(source), name, def: "", rules: [] };
    for (const line of body.split("\n")) {
      const m = /^\s*("(?:\\.|[^"\\])*"|[^\s#]+)\s+("[^"]*"|[^\s;]+);/.exec(line);
      if (!m) continue;
      const [key, value] = [unquote(m[1]), unquote(m[2])];
      if (key === "default") map.def = value;
      else if (key.startsWith("~*")) map.rules.push([new RegExp(key.slice(2), "i"), value]);
      else if (key.startsWith("~")) map.rules.push([new RegExp(key.slice(1)), value]);
      else map.rules.push([new RegExp(`^${key}$`, "i"), value]);
    }
    return map;
  });
}

/** $variables for one request's query string, as nginx would set them. */
function evaluate(maps, query) {
  const byName = new Map(maps.map((m) => [m.name, m]));
  const cache = new Map();
  const get = (name) => {
    if (name === "args") return query;
    if (name.startsWith("arg_")) {
      const hit = query.split("&").map((p) => p.split(/=(.*)/s)).find(([k, v]) => v !== undefined && k.toLowerCase() === name.slice(4));
      return hit?.[1] ?? "";
    }
    if (cache.has(name)) return cache.get(name);
    const map = byName.get(name);
    assert.ok(map, `unknown variable $${name}`);
    const source = expand(map.source);
    let value = map.def;
    let captures = {};
    for (const [re, v] of map.rules) {
      const m = re.exec(source);
      if (m) {
        value = v;
        captures = m.groups || {};
        break;
      }
    }
    const out = value.replace(/\$(\w+)/g, (_, n) => captures[n] ?? get(n));
    cache.set(name, out);
    return out;
  };
  const expand = (s) => s.replace(/\$(\w+)/g, (_, n) => get(n));
  return get;
}

const ID = "dQw4w9WgXcQ";
const OTHER = "AAAAAAAAAAA";
const enc = encodeURIComponent;

const listFile = (ids) => {
  const dir = mkdtempSync(join(tmpdir(), "mp-map-"));
  try {
    const db = new DatabaseSync(join(dir, "c.db"));
    db.exec("CREATE TABLE blocked_songs (id TEXT PRIMARY KEY, reason TEXT, report_id TEXT, blocked_at INTEGER)");
    for (const id of ids) db.prepare("INSERT INTO blocked_songs(id) VALUES(?)").run(id);
    db.close();
    execFileSync("python3", ["-I", join(front, "mp-blocked-map.py")], {
      env: { ...process.env, MP_BLOCKED_DB: join(dir, "c.db"), MP_BLOCKED_OUT: join(dir, "list.conf"), MP_BLOCKED_TEST: "true", MP_BLOCKED_RELOAD: "true" },
    });
    return readFileSync(join(dir, "list.conf"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const maps = parseMaps(conf("mp-ids.conf") + listFile([ID, "up_0123456789ab", 'x" 1; }']));
const ask = (query) => evaluate(maps, query);

test("plain addresses name their video: blocked, cached under it", () => {
  for (const u of [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}&list=RDAMVM${ID}&si=abc`,
    `https://m.youtube.com/watch?x=youtu.be/${OTHER}&v=${ID}`,
    `https://youtu.be/${ID}?si=1`,
    `https://youtu.be//${ID}`,
    `https://youtube.com/v/${ID}`,
    `https://youtube.com/e/${ID}`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}`,
  ]) {
    const $ = ask(`url=${enc(u)}&q=low`);
    assert.equal($("mp_blocked"), "1", u);
    assert.equal($("mp_play_vid"), ID, u);
    assert.equal($("mp_vid"), ID, u);
    assert.equal($("mp_no_keep"), "0", u);
    assert.equal(youtubeId(u), ID, `the server reads it the same: ${u}`);
  }
  for (const q of [`id=${ID}`, `id=yt_${ID}`, `v=${ID}`, "id=up_0123456789ab", `url=${enc(`https://i.ytimg.com/vi/${ID}/hqdefault.jpg`)}`]) {
    assert.equal(ask(q)("mp_blocked"), "1", q);
  }
  assert.equal(ask(`id=${ID.toLowerCase()}`)("mp_blocked"), "0", "ids keep their case");
  assert.equal(ask(`url=${enc(`https://youtu.be/${OTHER}`)}`)("mp_blocked"), "0");
});

test("unclear addresses are neither served from the cache nor stored in it", () => {
  const w = (tail) => `url=${enc(`https://www.youtube.com/${tail}`)}`;
  for (const q of [
    w(`watch?v=%42${OTHER.slice(1)}`),
    w(`watch?%76=${ID}`),
    w(`watch?v=${OTHER}&v=${ID}`),
    w(`watch?x=youtu.be/${OTHER}`),
    w(`watch?v=${OTHER}x`),
    w(`playlist?list=PL123&x=v=${OTHER}`),
    `url=${enc(`https://youtu.be/${OTHER}/../${ID}`)}`,
    `url=${enc(`https://example.com/?u=youtu.be/${OTHER}`)}`,
    `url=${enc(`https://%79outube.com/watch?v=${OTHER}`)}`,
    `URL=${enc(`https://youtu.be/${OTHER}`)}&url=${enc(`https://youtu.be/${ID}`)}`,
    `%75rl=${enc(`https://youtu.be/${ID}`)}&url=${enc(`https://youtu.be/${OTHER}`)}`,
    `url=${enc(`https://youtu.be/${OTHER}`)}&url=${enc(`https://youtu.be/${ID}`)}`,
    `id=${OTHER}`,
  ]) {
    const $ = ask(q);
    assert.equal($("mp_no_keep"), "1", q);
    assert.equal($("mp_play_vid"), "", q);
  }
});

test("other sites' songs keep their own cache entry", () => {
  const u = enc("https://soundcloud.com/artist/a-song?si=1&x=%D8%A7");
  const $ = ask(`url=${u}&q=`);
  assert.equal($("mp_no_keep"), "0");
  assert.equal($("mp_vid"), u);
  assert.equal($("mp_blocked"), "0");
});

test("the map is rewritten only when the list changes, and a refused one is taken back", () => {
  const dir = mkdtempSync(join(tmpdir(), "mp-map-"));
  const out = join(dir, "list.conf");
  const run = (extra, args = []) =>
    execFileSync("python3", ["-I", join(front, "mp-blocked-map.py"), ...args], {
      env: { ...process.env, MP_BLOCKED_DB: join(dir, "c.db"), MP_BLOCKED_OUT: out, MP_BLOCKED_TEST: "true", MP_BLOCKED_RELOAD: `touch ${join(dir, "reloaded")}`, ...extra },
      stdio: "pipe",
    });
  try {
    run({}, ["--init"]);
    const empty = readFileSync(out, "utf8");
    assert.match(empty, /\$mp_blocked \{\n {4}default 0;\n\}/);
    const db = new DatabaseSync(join(dir, "c.db"));
    db.exec("CREATE TABLE other (x)");
    run({}); // a copy without the table: the map stays
    assert.equal(readFileSync(out, "utf8"), empty);
    db.exec("CREATE TABLE blocked_songs (id TEXT PRIMARY KEY)");
    run({});
    assert.equal(existsSync(join(dir, "reloaded")), false, "nothing changed: no reload");
    db.prepare("INSERT INTO blocked_songs VALUES(?)").run(ID);
    assert.throws(() => run({ MP_BLOCKED_TEST: "false" }));
    assert.equal(readFileSync(out, "utf8"), empty);
    run({});
    assert.ok(readFileSync(out, "utf8").includes(ID));
    assert.ok(existsSync(join(dir, "reloaded")));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the confs ask before the cache and keep unclear requests out of it", () => {
  const main = conf("mp-iran.conf");
  assert.equal(main.match(/proxy_cache mp_songs;[^}]*?proxy_cache_key "\$mp_vid\|\$arg_q"/g).length, 4);
  assert.equal(main.match(/proxy_cache_bypass \$mp_no_keep;/g).length, 4);
  assert.equal(main.match(/proxy_no_cache \$mp_live \$mp_no_keep;/g).length, 4);
  assert.equal(main.match(/return 451/g).length, 2);
  assert.equal(conf("mp-iran-cached.conf").match(/return 451/g).length, 2);
});
