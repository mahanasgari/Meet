// Names for the search box while typing: the most listened artists and song
// titles of the catalog, kept in memory as a few long strings with a hard size
// limit. Built by suggest_names_worker.js beside the server; a question only
// looks through the strings. Only public releases and artists go in: nothing
// anybody searched or uploaded.

import { normSearch } from "./search_text.js";

export const MAX_NAMES = 60_000;
export const MAX_BYTES = 8 * 1024 * 1024;
const NAME_CHARS = 80;
const FUZZY_NAMES = 20_000; // a mistake is only forgiven in the best known

const OTHER_SCRIPT = /[^\u0000-\u024f]/;
const PERSIAN = /[؀-ۿ]/;

const FA = { "ب": "b", "پ": "p", "ت": "t", "ط": "t", "ث": "s", "س": "s", "ص": "s", "ج": "j", "چ": "C",
  "خ": "X", "د": "d", "ذ": "z", "ز": "z", "ض": "z", "ظ": "z", "ر": "r", "ژ": "J", "ش": "S", "غ": "q",
  "ق": "q", "ف": "f", "ک": "k", "گ": "g", "ل": "l", "م": "m", "ن": "n" };

/** Consonants in one alphabet: "Dariush" and «داریوش» both give "drS" (the app does the same). */
export function sounds(norm) {
  if (PERSIAN.test(norm)) {
    let out = "";
    for (const c of norm) out += c === " " ? " " : FA[c] ?? (c >= "0" && c <= "9" ? c : "");
    return out.replace(/\s+/g, " ").trim();
  }
  return norm.replace(/sh/g, "S").replace(/ch/g, "C").replace(/kh/g, "X").replace(/zh/g, "J").replace(/gh/g, "q")
    .replace(/[aeiouyhw]/g, "").replace(/\s+/g, " ").trim();
}

/** One searchable string: "\n<key>" per entry, and which name each line is. */
function lines(entries) {
  const at = new Uint32Array(entries.length);
  const item = new Uint32Array(entries.length);
  const alias = new Int32Array(entries.length);
  const parts = new Array(entries.length);
  let pos = 0;
  entries.forEach(([key, i, a], n) => {
    at[n] = pos;
    item[n] = i;
    alias[n] = a;
    parts[n] = `\n${key}`;
    pos += key.length + 1;
  });
  return { text: parts.join(""), at, item, alias };
}

/**
 * [items]: [{ type: "artist"|"song", name, artist?, id?, aliases? }], the most
 * listened first. Stops at [maxNames] names or about [maxBytes].
 */
export function buildNames(items, { maxNames = MAX_NAMES, maxBytes = MAX_BYTES } = {}) {
  const shown = []; // "name\tartist\tid"
  const latin = [], other = [], sound = [];
  const seen = new Set();
  const artists = [];
  let bytes = 0, n = 0;
  const one = (s) => String(s ?? "").replace(/[\t\n]+/g, " ").trim().slice(0, NAME_CHARS);
  for (const it of items) {
    if (n >= maxNames) break;
    const name = one(it.name), artist = one(it.artist);
    const norm = normSearch(name);
    if (!norm) continue;
    const key = it.type === "song" ? normSearch(`${name} ${artist}`) : norm;
    const unique = `${it.type}|${key}`;
    if (seen.has(unique)) continue;
    const line = `${name}\t${artist}\t${it.type === "song" ? one(it.id) : ""}`;
    const keys = [[key, -1]];
    const aliases = [];
    for (const a of it.aliases ?? []) {
      const k = normSearch(a);
      if (!k || k === norm || keys.some((x) => x[0] === k)) continue;
      keys.push([k, aliases.push(one(a)) - 1]);
    }
    const s = sounds(norm);
    // What it takes: the strings (two bytes a letter outside Latin) and the numbers beside them.
    let cost = Buffer.byteLength(line) + 4;
    for (const [k] of keys) cost += (OTHER_SCRIPT.test(k) ? 2 : 1) * (k.length + 1) + 12;
    if (s.length >= 2) cost += s.length + 1 + 12;
    for (const a of aliases) cost += 2 * a.length;
    if (bytes + cost > maxBytes) break;
    bytes += cost;
    seen.add(unique);
    for (const [k, a] of keys) (OTHER_SCRIPT.test(k) ? other : latin).push([k, n, a]);
    if (s.length >= 2) sound.push([s, n, -1]);
    shown.push(line);
    artists.push(aliases.length ? aliases : null);
    n++;
  }
  const showAt = new Uint32Array(n + 1);
  const type = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    showAt[i + 1] = showAt[i] + Buffer.byteLength(shown[i]);
    type[i] = shown[i].endsWith("\t") ? 0 : 1; // a song has its id
  }
  return {
    n, bytes, type, showAt,
    show: new Uint8Array(Buffer.from(shown.join(""))),
    aliases: new Map(artists.flatMap((a, i) => (a ? [[i, a]] : []))),
    latin: lines(latin), other: lines(other), sound: lines(sound),
  };
}

/** The line a position of the text is on. */
function lineAt(at, pos) {
  let lo = 0, hi = at.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (at[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Lines that hold [needle], best known first, until [take] says enough. */
function scan(set, needle, take) {
  for (let pos = set.text.indexOf(needle); pos >= 0;) {
    const line = lineAt(set.at, pos);
    if (take(line) === false) return;
    pos = set.text.indexOf(needle, set.at[line + 1] ?? set.text.length);
  }
}

/** Is [text] from [from] the typed [q] but for one letter wrong, missing, added or swapped? */
function near(text, from, q) {
  let i = 0;
  while (i < q.length && q[i] === text[from + i]) i++;
  if (i === q.length) return true;
  const rest = (a, b) => {
    for (; a < q.length; a++, b++) if (q[a] !== text[from + b]) return false;
    return true;
  };
  return rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1)
    || (i + 1 < q.length && q[i] === text[from + i + 1] && q[i + 1] === text[from + i] && rest(i + 2, i + 2));
}

/**
 * Up to [limit] names for the letters typed: those that start with them, then
 * those with a word that does, then the same sound in the other alphabet,
 * then one mistake away. [isBlocked]: song ids never to name.
 */
export function suggestNames(index, query, { limit = 8, isBlocked = () => false } = {}) {
  const q = normSearch(String(query ?? "").slice(0, 60));
  if (!index || !q) return [];
  const show = Buffer.from(index.show.buffer, index.show.byteOffset, index.show.byteLength);
  const out = [], used = new Set();
  const add = (i, alias) => {
    if (out.length >= limit) return false;
    if (used.has(i)) return true;
    used.add(i);
    const [name, artist, id] = show.toString("utf8", index.showAt[i], index.showAt[i + 1]).split("\t");
    if (index.type[i] === 1) {
      if (!isBlocked(id)) out.push({ type: "song", name, artist });
    } else out.push({ type: "artist", name: alias >= 0 ? index.aliases.get(i)[alias] : name });
    return out.length < limit;
  };
  const own = OTHER_SCRIPT.test(q) ? index.other : index.latin;
  const take = (set) => (line) => add(set.item[line], set.alias[line]);
  scan(own, `\n${q}`, take(own));
  if (out.length < limit) scan(own, ` ${q}`, take(own));
  if (out.length < limit && q.length >= 3) {
    // Only across alphabets: within one, the letters themselves tell.
    const persian = PERSIAN.test(q);
    const s = sounds(q);
    const across = (line) => {
      const i = index.sound.item[line];
      const name = show.toString("utf8", index.showAt[i], index.showAt[i + 1]).split("\t")[0];
      return PERSIAN.test(name) === persian ? true : add(i, -1);
    };
    // Few consonants say little: two must be a whole word, and four letters typed.
    if (s.length >= 3) {
      scan(index.sound, `\n${s}`, across);
      if (out.length < limit) scan(index.sound, ` ${s}`, across);
    } else if (s.length === 2 && q.length >= 4) {
      scan(index.sound, `\n${s}`, (line) => {
        const end = index.sound.at[line] + 1 + s.length;
        return /^[ \n]?$/.test(index.sound.text.charAt(end)) ? across(line) : true;
      });
    }
  }
  if (out.length < limit && q.length >= 4) {
    for (let line = 0; line < own.at.length && out.length < limit; line++) {
      if (own.item[line] >= FUZZY_NAMES) break;
      const end = own.at[line + 1] ?? own.text.length;
      for (let at = own.at[line] + 1; at > 0 && at < end;) {
        if (own.text[at] === q[0] && near(own.text, at, q)) {
          add(own.item[line], own.alias[line]);
          break;
        }
        at = own.text.indexOf(" ", at) + 1;
        if (at > end) break;
      }
    }
  }
  return out;
}

/** The names with answers already given: one per list, cleared with it. */
export class SuggestNames {
  #index = null;
  #answers = new Map();
  #blocks = null;

  constructor({ cache = 500 } = {}) {
    this.cache = cache;
  }

  get size() {
    return this.#index?.n ?? 0;
  }

  use(index) {
    this.#index = index;
    this.#answers.clear();
  }

  /** {names} for GET /search/names; [blocks]: blocked_songs.js's list. */
  answer(query, limit, blocks) {
    const lim = Math.min(Math.max(Math.floor(Number(limit)) || 8, 1), 10);
    if (blocks && blocks.version !== this.#blocks) {
      this.#blocks = blocks.version;
      this.#answers.clear();
    }
    const key = `${lim}|${String(query ?? "").slice(0, 60).trim().toLowerCase()}`;
    let body = this.#answers.get(key);
    if (!body) {
      body = { names: suggestNames(this.#index, query, { limit: lim, isBlocked: (id) => Boolean(blocks?.has(id)) }) };
      if (!this.#index) return body;
      if (this.#answers.size >= this.cache) this.#answers.delete(this.#answers.keys().next().value);
      this.#answers.set(key, body);
    }
    return body;
  }
}
