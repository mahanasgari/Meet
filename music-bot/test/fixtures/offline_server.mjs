// Loaded before src/index.js (node --import) by test/real_server.mjs: the
// packages the tests don't install are stand-ins, and nothing leaves this
// computer. Google's two addresses are answered here with the test's key.
import { registerHooks } from "node:module";

const NAMES = [
  "AccessToken", "AudioFrame", "AudioSource", "LocalAudioTrack", "Room", "RoomEvent", "TrackPublishOptions", "TrackSource",
  "TelegramClient", "StringSession", "Api",
];
const stand = `data:text/javascript,${encodeURIComponent(
  `const Any = class { constructor() { return new Proxy(function () {}, { get: (t, k) => (k === "then" ? undefined : async () => { throw new Error("offline"); }) }); } };
${NAMES.map((n) => `export const ${n} = Any;`).join("\n")}
export const dispose = async () => {};
export default Any;`,
)}`;
registerHooks({
  resolve: (name, ctx, next) =>
    /^(@livekit\/|livekit-server-sdk|telegram(\/|$)|big-integer)/.test(name) ? { url: stand, shortCircuit: true } : next(name, ctx),
});

const used = new Set();
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input.href));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [JSON.parse(process.env.TEST_GOOGLE_JWK)] });
  // The desktop exchange: the test's "code" is the ID token itself.
  // With TEST_GOOGLE_ONCE it takes a moment, works once per code (as Google's),
  // is written to the log, and "down" gets no answer.
  if (url.href === "https://oauth2.googleapis.com/token") {
    const code = new URLSearchParams(init.body).get("code");
    if (process.env.TEST_GOOGLE_ONCE) {
      console.log("[test] google asked");
      await new Promise((r) => setTimeout(r, 200));
      if (code === "down") throw new Error("offline");
      if (used.has(code)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      used.add(code);
    }
    return Response.json({ id_token: code });
  }
  // "{asked}" in it becomes the first four signs of the song asked about.
  if (process.env.TEST_YTM && url.pathname === "/youtubei/v1/next") {
    const asked = /"videoId":"([\w-]{4})/.exec(String(init?.body))?.[1] ?? "";
    return new Response(process.env.TEST_YTM.replaceAll("{asked}", asked), { headers: { "content-type": "application/json" } });
  }
  throw new Error(`offline: ${url.hostname}`);
};
