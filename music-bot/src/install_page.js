// The public install guide (/install, also /web/install). Every word is in
// GUIDE, one entry per language, so a translation is one more entry.
// Menu names change between phone versions: each step says what the phone
// shows first, and where the setting is only as the way out.
export const INSTALL_PATH = /^(?:\/web)?\/install\/?$/;

export const GUIDE = {
  en: {
    dir: "ltr",
    title: "Install MiniPlayer",
    intro: "Choose your device. It takes about two minutes. With an invite code you’re in right away; without one, sign up and we’ll approve you, usually within a day.",
    download: "Go to the downloads",
    web: "Open the web app",
    devices: [
      {
        id: "android",
        name: "Android",
        link: "download",
        steps: [
          "Open the **download page** on your phone and tap **Download APK**.",
          "Open the downloaded file, from the browser’s downloads or from the Files app.",
          "The first time, the phone says it can’t install apps from this source. Tap **Settings** in that message, turn on **Allow from this source**, then go back.",
          "Tap **Install**. If **Google Play Protect** says it doesn’t know the app, tap **Scan app** or **Install anyway**.",
          "Open MiniPlayer and sign up, or enter your invite code.",
        ],
        help: [
          ["“App not installed”", "Your phone may be an older 32-bit one: use the link **For older phones** on the download page. Also check that the phone has some free space."],
          ["I can’t find the setting", "Open the phone’s Settings, search for **unknown apps**, and allow the browser you downloaded with."],
          ["Is it safe to allow this?", "It lets that one browser install apps. You can turn it off again after installing. Only take MiniPlayer from miniplayer.ir."],
        ],
      },
      {
        id: "samsung",
        name: "Samsung",
        link: "download",
        steps: [
          "Follow the Android steps above first. On many phones that is enough.",
          "If the phone says **Auto Blocker** stopped the install, open **Settings**, then **Security and privacy**, then **Auto Blocker**, and turn it off.",
          "Open the downloaded file again and install MiniPlayer.",
          "Turn **Auto Blocker** back on. MiniPlayer keeps working. You may have to turn it off for a moment when you update the app.",
        ],
        help: [
          ["The music stops after a while", "Open **Settings**, search for **Never sleeping apps**, and add MiniPlayer there."],
        ],
      },
      {
        id: "xiaomi",
        name: "Xiaomi, Redmi and POCO",
        link: "download",
        steps: [
          "Follow the Android steps above first.",
          "If the phone refuses, open **Settings**, search for **Install unknown apps**, choose the browser you downloaded with, and allow it.",
          "Open the file again. The phone may scan it and make you wait some seconds before you can go on. Then tap **Install**.",
        ],
        help: [
          ["The music stops when the screen is off", "Hold the MiniPlayer icon, tap **App info**, then **Battery saver**, and choose **No restrictions**. Turn on **Autostart** on the same page if you see it."],
        ],
      },
      {
        id: "iphone",
        name: "iPhone and iPad",
        link: "web",
        steps: [
          "Open **miniplayer.ir** in **Safari**.",
          "Tap the **Share** button. On newer versions it is behind the three dots **•••** next to the address.",
          "Scroll down and tap **Add to Home Screen**. If you see **Open as Web App**, keep it on. Then tap **Add**.",
          "Open MiniPlayer from its new icon and sign up there, or enter your invite code.",
        ],
        help: [
          ["Is there an App Store app?", "Not now. The web app opens full screen from its own icon."],
          ["I don’t see Add to Home Screen", "Make sure you are in Safari, not in the browser inside Telegram or Instagram."],
        ],
      },
      {
        id: "windows",
        name: "Windows",
        link: "download",
        steps: [
          "On the download page, click **Download installer** and open the file.",
          "If Windows says **Windows protected your PC**, click **More info**, then **Run anyway**. It says this about apps it hasn’t seen often.",
          "Follow the installer, open MiniPlayer and sign up, or enter your invite code.",
        ],
        help: [
          ["I’m not allowed to install apps on this computer", "Use **Portable (no install)**: unzip it anywhere and open **mini_player.exe**. Or use the web app."],
        ],
      },
      {
        id: "linux",
        name: "Linux",
        link: "download",
        steps: [
          "Ubuntu, Debian and Mint: download the **.deb** and open it. Or, in a terminal in the same folder: `sudo apt install ./` followed by the file’s name.",
          "Other systems: download the **.tar.gz**, unpack it and run **mini_player**.",
          "Open MiniPlayer and sign up, or enter your invite code.",
        ],
        help: [],
      },
      {
        id: "other",
        name: "Mac and other computers",
        link: "web",
        steps: ["Open **miniplayer.ir** in Chrome, Edge, Safari or Firefox and sign up, or enter your invite code. There is nothing to install."],
        help: [],
      },
    ],
    end: "The apps tell you when there is a new version.",
    faq: "More help",
  },
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rich = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, '<code dir="ltr">$1</code>');

export function renderInstall({ lang = "en" } = {}) {
  const code = Object.hasOwn(GUIDE, lang) ? lang : "en";
  const t = GUIDE[code];
  const links = { download: ["/download/#download", t.download], web: ["/", t.web] };
  const devices = t.devices
    .map(
      (d) => `<section id="${esc(d.id)}">
<h2>${esc(d.name)}</h2>
<ol>${d.steps.map((s) => `<li>${rich(s)}</li>`).join("")}</ol>
<a class="go" href="${links[d.link][0]}">${esc(links[d.link][1])}</a>
${d.help.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${rich(a)}</p></details>`).join("\n")}
</section>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="${code}" dir="${t.dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.title)}</title>
<style>
  :root { --bg:#0d0d0f; --card:#1a1a1e; --line:#2a2a30; --text:#f2f2f4; --muted:#a3a3ac; --accent:#ff5c7c; --btn:#d81b46; }
  @media (prefers-color-scheme: light) {
    :root { --bg:#f6f5f2; --card:#ffffff; --line:#e4e2dd; --text:#141416; --muted:#5f5f66; --accent:#c4143c; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 600px; margin: 0 auto; padding: 32px 16px 56px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  h2 { font-size: 20px; margin: 0 0 8px; }
  .muted { color: var(--muted); margin: 0; }
  nav { display:flex; flex-wrap:wrap; gap:8px; margin: 18px 0 24px; }
  nav a { display:inline-flex; align-items:center; min-height:44px; padding:0 14px; border:1px solid var(--line); border-radius:22px; background:var(--card); color:var(--text); text-decoration:none; }
  section { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:18px 16px; margin:0 0 14px; scroll-margin-top:12px; }
  ol { margin:0; padding-inline-start:22px; }
  li { margin: 8px 0; }
  code { overflow-wrap:anywhere; }
  .go { display:inline-flex; align-items:center; min-height:44px; margin-top:8px; padding:0 18px; border-radius:12px; background:var(--btn); color:#fff; font-weight:600; text-decoration:none; }
  details { border-top:1px solid var(--line); margin-top:14px; padding-top:12px; }
  summary { cursor:pointer; font-weight:600; }
  details p { color:var(--muted); margin:8px 0 0; }
  p a { color: var(--accent); }
</style>
</head>
<body>
<main>
<h1>${esc(t.title)}</h1>
<p class="muted">${esc(t.intro)}</p>
<nav>${t.devices.map((d) => `<a href="#${esc(d.id)}">${esc(d.name)}</a>`).join("")}</nav>
${devices}
<p class="muted">${esc(t.end)} <a href="faq">${esc(t.faq)}</a></p>
</main>
</body>
</html>`;
}
