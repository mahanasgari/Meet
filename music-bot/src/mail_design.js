// HTML for MiniPlayer's emails (codes, account notices). Email clients ignore
// most CSS: tables, inline styles, no images (the mark is drawn with a table
// cell), no gradients. Light card on a soft grey page; Gmail's dark mode
// re-tints it on its own. Persian first (right to left), English below.

const RED = "#FA2D48";
const INK = "#111114";
const MUTED = "#6E6E73";
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const FA_FONT = "Vazirmatn,Tahoma,'Segoe UI',Arial,sans-serif";

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The red rounded square with a white play mark, as a table (no image to block). */
const mark = `
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
  <td width="40" height="40" align="center" valign="middle" style="width:40px;height:40px;background:${RED};border-radius:10px;color:#ffffff;font:700 18px/40px ${FONT};">&#9654;&#xFE0E;</td>
  <td style="padding-left:12px;font:700 18px/1 ${FONT};color:${INK};letter-spacing:-0.2px;">MiniPlayer</td>
</tr></table>`;

function page({ preheader, body }) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>MiniPlayer</title>
</head>
<body style="margin:0;padding:0;background:#F2F2F7;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#F2F2F7;">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
    <tr><td style="padding:0 4px 20px;">${mark}</td></tr>
    <tr><td style="background:#ffffff;border-radius:20px;padding:32px 28px;">${body}</td></tr>
    <tr><td align="center" style="padding:20px 12px 0;font:400 12px/1.6 ${FONT};color:#8E8E93;">
      MiniPlayer &middot; <a href="https://miniplayer.ir" style="color:#8E8E93;text-decoration:underline;">miniplayer.ir</a><br>
      You got this because someone used this address in MiniPlayer.
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>`;
}

const fa = (html, style = "") =>
  `<div dir="rtl" style="text-align:right;font-family:${FA_FONT};${style}">${html}</div>`;

const divider = `<div style="height:1px;background:#E5E5EA;margin:24px 0;line-height:1px;font-size:0;">&nbsp;</div>`;

/** A 6-digit code: big, spaced, easy to read and to copy. */
export function codeMailHtml(code) {
  const c = esc(code);
  return page({
    preheader: `Your MiniPlayer code is ${code} — کد شما: ${code}`,
    body: `
<div style="font:800 24px/1.25 ${FONT};color:${INK};letter-spacing:-0.4px;">Your verification code</div>
<div style="font:400 15px/1.5 ${FONT};color:${MUTED};margin-top:8px;">Enter this code in MiniPlayer. It works for 10 minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;">
  <tr><td align="center" style="background:#F2F2F7;border-radius:16px;padding:22px 12px;">
    <div dir="ltr" style="font:700 36px/1 'SF Mono',Menlo,Consolas,'Courier New',monospace;letter-spacing:10px;color:${INK};padding-left:10px;">${c}</div>
  </td></tr>
</table>
<div style="font:400 13px/1.5 ${FONT};color:#8E8E93;">Didn't ask for it? You can ignore this email — nobody can sign in without the code.</div>
${divider}
${fa(`<div style="font-weight:800;font-size:20px;line-height:1.4;color:${INK};">کد تأیید شما</div>
<div style="font-size:15px;line-height:1.8;color:${MUTED};margin-top:6px;">این کد را در مینی‌پلیر وارد کنید: <b dir="ltr" style="color:${INK};font-family:${FONT};letter-spacing:2px;">${c}</b><br>
تا ۱۰ دقیقه معتبر است. اگر شما درخواست نکرده‌اید، این ایمیل را نادیده بگیرید.</div>`)}`,
  });
}

/** "Your email / phone was changed", to the earlier address. */
export function changedMailHtml(field) {
  const en = field === "email" ? "email" : "phone number";
  const faWord = field === "email" ? "ایمیل" : "شماره تلفن";
  return page({
    preheader: `Your MiniPlayer ${en} was changed.`,
    body: `
<div style="font:800 24px/1.25 ${FONT};color:${INK};letter-spacing:-0.4px;">Your ${en} was changed</div>
<div style="font:400 15px/1.6 ${FONT};color:${MUTED};margin-top:8px;">The ${en} on your MiniPlayer account was just changed. If this was you, there's nothing to do.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0;">
  <tr><td style="background:#FFF1F3;border-radius:14px;padding:16px 18px;font:400 14px/1.6 ${FONT};color:${INK};">
    <b style="color:${RED};">Wasn't you?</b> Open MiniPlayer, change your password, then use <b>Settings &rsaquo; Account &rsaquo; Sign out of all devices</b>.
  </td></tr>
</table>
${divider}
${fa(`<div style="font-weight:800;font-size:20px;line-height:1.4;color:${INK};">${faWord} حساب شما تغییر کرد</div>
<div style="font-size:15px;line-height:1.8;color:${MUTED};margin-top:6px;">اگر کار شما نبوده، رمز عبور را عوض کنید و از همه دستگاه‌ها خارج شوید.</div>`)}`,
  });
}
