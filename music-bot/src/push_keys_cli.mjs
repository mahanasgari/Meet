// Prints a new key for Web Push: one line for the server's environment file.
//   node src/push_keys_cli.mjs
// Keep a copy: with another key every browser has to subscribe again.
import { generateKeyPairSync } from "node:crypto";
import { publicKey } from "./push_send.js";

const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
console.log(`PUSH_VAPID_KEY=${Buffer.from(JSON.stringify(jwk)).toString("base64url")}`);
console.error(`(public half, not secret: ${publicKey(jwk)})`);
