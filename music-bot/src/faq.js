// The public FAQ (/faq). Every word is in FAQ below, one entry per language,
// so a translation is one more entry (Persian: add `fa` with dir "rtl").
export const FAQ = {
  en: {
    dir: "ltr",
    title: "MiniPlayer help",
    guide: "Install guide for every device",
    intro: "Answers to the questions people ask most.",
    sections: [
      {
        id: "install",
        title: "Install",
        items: [
          ["How do I get the app?", "Open the download page you were sent. Android, Windows and Linux have an app; iPhone, iPad and Mac use the web app."],
          ["Android says the app isn’t safe or won’t install", "Allow installing apps from your browser (or Telegram) when asked. If Google Play Protect says it hasn’t seen the app, tap Scan app or Install anyway. On Samsung, Auto Blocker may have to be off while you install. The install guide has every step."],
          ["How do I put it on my iPhone?", "Open the web app link in Safari, sign in, then tap Share and Add to Home Screen. It opens full screen and keeps playing with the screen locked."],
          ["How do I update?", "On Android, Windows and Linux the app tells you when there is a new version. Tap Update. The web app opens the newest version by itself; if it shows an Update card while it’s open, tap it."],
        ],
      },
      {
        id: "sign-in",
        title: "Sign-in",
        items: [
          ["What do I need to get in?", "With an invite code from a friend you’re in right away. No code? Sign up with Google or email and we’ll approve you by hand, usually within a day."],
          ["How do I sign in on a second device?", "Use the same account: your username and password, or the same Google or email sign-in you used before."],
          ["My code or password doesn’t work", "Check the letters and try again. After many wrong tries you have to wait a while. Still stuck? Write to us."],
        ],
      },
      {
        id: "payments",
        title: "Payments",
        items: [
          ["How do I pay?", "If your app shows plans to buy, you pay by card-to-card transfer. Send exactly the amount shown, to the last digit, tap I’ve paid and send a picture of the receipt. A person checks it, usually within a few hours. If you don’t see plans to buy, they aren’t on sale yet."],
          ["I paid but nothing happened", "Open the plan page and check that your receipt picture was sent; if not, send it there. Never show a full card number in the picture. Still nothing after a day? Write to us. Don’t pay twice."],
          ["Can I get a refund?", "Write to us within 3 days of your plan switching on. A full refund is for plans whose paid features were barely used."],
        ],
      },
      {
        id: "offline",
        title: "Offline",
        items: [
          ["Can I listen without internet?", "Yes. Download songs, or turn on Keep offline on a playlist, album or artist while you’re connected. If your plan has a limit on offline songs, the app shows it."],
          ["Where did my downloads go?", "They stay on the device that downloaded them. Deleting the app or its data removes them."],
        ],
      },
      {
        id: "wont-play",
        title: "A song won’t play",
        items: [
          ["First things to try", "Check your internet, then try another song. If only one song fails, search for another version of it."],
          ["Nothing plays at all", "Close the app and open it again, update it, and try with a VPN on and off. If your data package ran out, your provider may block everything until you renew it."],
          ["It still fails", "Send us a message with a screenshot and attach the error log."],
        ],
      },
    ],
    contact: {
      title: "Contact",
      app: "In the app: Settings, then Help & about.",
      bot: "Can’t open the app? Write to us on Telegram:",
      none: "Or ask the person who sent you the app.",
    },
  },
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function renderFaq({ lang = "en", bot = null } = {}) {
  const code = Object.hasOwn(FAQ, lang) ? lang : "en";
  const t = FAQ[code];
  const sections = t.sections
    .map(
      (s) =>
        `<h2 id="${esc(s.id)}">${esc(s.title)}</h2>\n` +
        s.items.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("\n"),
    )
    .join("\n");
  const contact = bot ? `${esc(t.contact.bot)} <a href="https://t.me/${esc(bot)}">@${esc(bot)}</a>` : esc(t.contact.none);
  return `<!doctype html>
<html lang="${code}" dir="${t.dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.title)}</title>
<style>
  :root { --bg:#0d0d0f; --card:#1a1a1e; --line:#2a2a30; --text:#f2f2f4; --muted:#9a9aa3; --accent:#ff2d55; }
  @media (prefers-color-scheme: light) {
    :root { --bg:#f6f5f2; --card:#ffffff; --line:#e4e2dd; --text:#141416; --muted:#6b6b72; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 560px; margin: 0 auto; padding: 32px 16px 56px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  h2 { font-size: 19px; margin: 30px 0 8px; }
  .muted { color: var(--muted); margin: 0; }
  details { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 16px; margin:8px 0; }
  summary { cursor: pointer; font-weight: 600; }
  details p { color: var(--muted); margin: 8px 0 2px; }
  a { color: var(--accent); }
</style>
</head>
<body>
<main>
<h1>${esc(t.title)}</h1>
<p class="muted">${esc(t.intro)}</p>
<p><a href="install">${esc(t.guide)}</a></p>
${sections}
<h2 id="contact">${esc(t.contact.title)}</h2>
<p>${esc(t.contact.app)}</p>
<p>${contact}</p>
</main>
</body>
</html>`;
}
