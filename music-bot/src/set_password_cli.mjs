// Admin: set an account's password through the running server (it keeps
// accounts in memory, so the file can't be edited behind its back).
// The new password comes on stdin, never as an argument (ps shows those):
//   printf '%s' 'NEW-PASSWORD' | ssh bl-de 'docker exec -i music-bot node src/set_password_cli.mjs USERNAME'
// Uses ADMIN_KEY (a server key with the admin scope) when set, else MUSIC_API_TOKEN.
const username = process.argv[2];
let password = "";
for await (const chunk of process.stdin) password += chunk;
password = password.replace(/\r?\n$/, "");
if (!username || !password) {
  console.error("usage: printf '%s' NEW-PASSWORD | node src/set_password_cli.mjs USERNAME");
  process.exit(2);
}
const r = await fetch(`http://127.0.0.1:${process.env.PORT || 4100}/account/admin/password`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.ADMIN_KEY || process.env.MUSIC_API_TOKEN}` },
  body: JSON.stringify({ username, password }),
});
const out = await r.json().catch(() => ({}));
if (!r.ok) {
  console.error(`failed: ${out.error || r.status}${out.error === "bad_password" ? " (8 to 200 characters)" : ""}`);
  process.exit(1);
}
console.log(`password changed for ${username}`);
