import { test } from "node:test";
import assert from "node:assert/strict";
import { GUIDE, INSTALL_PATH, renderInstall } from "../src/install_page.js";
import { renderFaq } from "../src/faq.js";

test("install guide: every device, its jump link, no leftover markup, no other language", () => {
  const html = renderInstall({ lang: "fa" });
  for (const d of GUIDE.en.devices) assert.ok(html.includes(`id="${d.id}"`) && html.includes(`href="#${d.id}"`), d.id);
  assert.doesNotMatch(html, /\*\*|`|undefined|gradient|[\u0600-\u06ff]/);
  assert.match(html, /Auto Blocker/);
});

test("install guide: its addresses, and the FAQ links to it", () => {
  for (const p of ["/install", "/install/", "/web/install"]) assert.ok(INSTALL_PATH.test(p), p);
  for (const p of ["/installer", "/web/install.js", "/app/install"]) assert.ok(!INSTALL_PATH.test(p), p);
  assert.match(renderFaq(), /href="install"/);
});
