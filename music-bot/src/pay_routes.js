// /pay/* (home only; mirrors forward them, never answer them) and
// /admin/api/pay/* (master token). See payments.js and docs/payments.md.
//
// Listener (signed in, the app's token):
//   GET  /pay/prices                    plans and the price this account pays
//   POST /pay/quote      {plan, months, coupon?}
//   GET  /pay/me                        plan, live order, history, family
//   POST /pay/orders     {plan, months, coupon?}
//   GET  /pay/orders/:id
//   POST /pay/orders/:id/claim  {last4?, ref?, paidAt?}
//   POST /pay/orders/:id/receipt  the picture's bytes (JPEG, PNG, WebP; 3 MB);
//                                 X-MP-Pay-Ref: the tracking number, optional
//   POST /pay/orders/:id/cancel
//   POST /pay/redeem     {code}         gift code or Family link code
//   GET  /pay/family
//   POST /pay/family/invite {username} | link | accept {id} | decline {id}
//        | cancel {id} | remove {member} | leave
// Servers (HMAC, X-MP-Pay-Time + X-MP-Pay-Signature):
//   POST /pay/approve    {id, amount, at?, last4?, ref?}   PAY_APPROVE_KEY
//   POST /pay/shop/codes | /pay/shop/grant | /pay/shop/prices   PAY_SHOP_KEY
import { readableAddress } from "./client_ip.js";
import { MAX_RECEIPT } from "./pay_receipts.js";
import { PayError } from "./payments.js";

const ACCOUNT_ERRORS = new Set(["no_account", "in_family", "no_end_plan", "bad_plan", "bad_days", "self", "no_family", "already_member", "owns_family", "family_full", "not_member", "not_applied"]);

/** The request body as bytes (or the copy a mirror fallback kept). */
export function readRaw(req, limit = 16_384) {
  if (req.mpBody) return Promise.resolve(req.mpBody.length > limit ? null : req.mpBody);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * A picture's bytes, or null when over [limit]. Unlike readRaw it lets a
 * somewhat bigger body finish, so the sender gets the answer instead of a
 * cut connection.
 */
function readPicture(req, limit = MAX_RECEIPT) {
  if (Number(req.headers["content-length"]) > limit) return Promise.resolve(null); // node drops the rest
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
      else chunks = [];
      if (size > limit * 4) {
        resolve(null);
        req.destroy();
      }
    });
    req.on("end", () => resolve(size > limit ? null : Buffer.concat(chunks)));
    req.on("aborted", () => reject(new PayError("upload_cut")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readRaw(req, 8_192);
  if (raw == null) throw new PayError("body_too_large");
  if (!raw.length) return {};
  try {
    const v = JSON.parse(raw.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    throw new PayError("invalid_json");
  }
}

function fail(sendJson, res, e, log) {
  if (e instanceof PayError) {
    const { code, status, message: _m, stack: _s, ...extra } = e;
    return sendJson(res, status, { error: code, ...extra });
  }
  if (ACCOUNT_ERRORS.has(e?.message)) return sendJson(res, 409, { error: e.message });
  log?.error?.("[pay]", e?.stack || e);
  return sendJson(res, 500, { error: "failed" });
}

/**
 * Answers one /pay request. [authUser]: () => uid | false (false: it already
 * answered 401/403). [serverCaller]: () => the server key's id when the
 * request came with one (refused). Always answers [res].
 */
export async function handlePay({ req, res, url, payments, authUser, serverCaller = () => null, ip, sendJson, log = console }) {
  const path = url.pathname.replace(/\/+$/, "");
  // Answers carry the card number and codes: never kept by a cache on the way.
  res.setHeader?.("Cache-Control", "no-store");
  if (!payments) return sendJson(res, 404, { error: "no_payments" });
  try {
    // Server-to-server routes: signed bodies, no listener token.
    if (path === "/pay/approve" || path.startsWith("/pay/shop/")) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "post_only" });
      const raw = await readRaw(req, 16_384);
      if (raw == null) return sendJson(res, 413, { error: "body_too_large" });
      const out = path === "/pay/approve" ? payments.approveWebhook(raw, req.headers) : payments.shop(path, raw, req.headers);
      return sendJson(res, 200, { ok: true, ...out });
    }

    const uid = authUser();
    if (uid === false) return;
    // Listeners only, with their own token: a server key (even one allowed
    // to say X-MP-User) never buys, claims, redeems or changes a family for
    // anyone. Mirrors and the Iran door pass the listener's own token on.
    if (serverCaller()) return sendJson(res, 403, { error: "listener_only" });
    if (!uid) return sendJson(res, 401, { error: "sign_in", message: "Sign in to buy a plan." });

    if (req.method === "GET" && path === "/pay/prices") return sendJson(res, 200, payments.priceList(uid));
    if (req.method === "GET" && path === "/pay/me") return sendJson(res, 200, payments.me(uid));
    if (req.method === "POST" && path === "/pay/quote") {
      if (!payments.limits.quote.hit(uid)) return sendJson(res, 429, { error: "slow_down" });
      const b = await readJson(req);
      return sendJson(res, 200, payments.quote(uid, { plan: b.plan, months: b.months, coupon: b.coupon || null }));
    }
    if (req.method === "POST" && path === "/pay/orders") {
      const b = await readJson(req);
      const out = payments.createOrder(uid, { plan: b.plan, months: b.months, coupon: b.coupon || null }, { ip: readableAddress(ip) });
      return sendJson(res, out.existing ? 200 : 201, out);
    }
    const om = /^\/pay\/orders\/(o_[a-f0-9]{16})(?:\/(claim|cancel))?$/.exec(path);
    if (om) {
      if (!om[2] && req.method === "GET") {
        const order = payments.userOrder(uid, om[1]);
        return order ? sendJson(res, 200, { order }) : sendJson(res, 404, { error: "not_found" });
      }
      if (om[2] && req.method === "POST") {
        const b = await readJson(req);
        const order = om[2] === "claim" ? payments.claim(uid, om[1], b) : payments.cancel(uid, om[1]);
        return sendJson(res, 200, { order });
      }
    }
    const rm = /^\/pay\/orders\/(o_[a-f0-9]{16})\/receipt$/.exec(path);
    if (rm && req.method === "POST") {
      payments.checkReceipt(uid, rm[1]);
      const data = await readPicture(req);
      if (!data) throw new PayError("image_too_big", 413);
      return sendJson(res, 200, { order: payments.uploadReceipt(uid, rm[1], { data, ref: req.headers["x-mp-pay-ref"] }) });
    }
    if (req.method === "POST" && path === "/pay/redeem") {
      const b = await readJson(req);
      return sendJson(res, 200, payments.redeem(uid, b.code, { ip }));
    }
    if (req.method === "GET" && path === "/pay/family") return sendJson(res, 200, payments.familyView(uid));
    const fm = /^\/pay\/family\/(invite|link|accept|decline|cancel|remove|leave)$/.exec(path);
    if (fm && req.method === "POST") {
      const b = await readJson(req);
      switch (fm[1]) {
        case "invite":
          return sendJson(res, 200, { invite: payments.invite(uid, b.username), ...payments.familyView(uid) });
        case "link":
          return sendJson(res, 200, payments.familyLink(uid));
        case "accept":
        case "decline":
          return sendJson(res, 200, payments.answerInvite(uid, b.id, fm[1] === "accept"));
        case "cancel":
          return sendJson(res, 200, payments.cancelInvite(uid, b.id));
        case "remove":
          return sendJson(res, 200, payments.removeMember(uid, b.member));
        case "leave":
          return sendJson(res, 200, payments.leave(uid));
      }
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    return fail(sendJson, res, e, log);
  }
}

/** /admin/api/pay/* for the dashboard. The caller checked the master token. */
export async function handlePayAdmin({ req, res, url, payments, sendJson, log = console }) {
  res.setHeader?.("Cache-Control", "no-store");
  if (!payments) return sendJson(res, 404, { error: "no_payments" });
  const path = url.pathname.replace(/^\/admin\/api\/pay/, "");
  const q = (k) => url.searchParams.get(k) || "";
  try {
    if (req.method === "GET") {
      if (path === "/summary") return sendJson(res, 200, payments.summary());
      if (path === "/orders") return sendJson(res, 200, payments.listOrders({ status: q("status"), q: q("q"), limit: q("limit") }));
      if (path === "/waiting") return sendJson(res, 200, { orders: payments.waitingList() });
      if (path === "/receipt") {
        const pic = payments.receiptPicture(q("id"));
        return pic ? sendJson(res, 200, { type: pic.type, data: pic.data.toString("base64") }) : sendJson(res, 404, { error: "not_found" });
      }
      if (path === "/events") return sendJson(res, 200, { events: payments.events(q("order")) });
      if (path === "/deposits") return sendJson(res, 200, { deposits: payments.deposits({ limit: q("limit") }) });
      if (path === "/codes") return sendJson(res, 200, { codes: payments.listCodes({ limit: q("limit") }) });
      if (path === "/coupons") return sendJson(res, 200, { coupons: payments.listCoupons() });
      return sendJson(res, 404, { error: "not_found" });
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "post_only" });
    const b = await readJson(req);
    const actor = "admin";
    const om = /^\/orders\/(o_[a-f0-9]{16})\/(approve|reject|refund)$/.exec(path);
    if (om) {
      const order = om[2] === "approve" ? payments.approve(om[1], actor, { receipt: b.receipt }) : om[2] === "reject" ? payments.reject(om[1], actor, b.reason, { receipt: b.receipt }) : payments.refund(om[1], actor, b.note);
      log.log?.(`[pay] admin ${om[2]} ${om[1]}`);
      return sendJson(res, 200, { order });
    }
    const cm = /^\/cards\/(\d{1,9})\/(use|edit|remove)$/.exec(path);
    if (path === "/cards" || cm) {
      const cards = !cm ? payments.addCard(b, actor) : cm[2] === "use" ? payments.useCard(cm[1], actor) : cm[2] === "edit" ? payments.editCard(cm[1], b, actor) : payments.removeCard(cm[1], actor);
      log.log?.(`[pay] admin card ${cm ? cm[2] : "add"}`);
      return sendJson(res, 200, { cards });
    }
    if (path === "/deposits/link") return sendJson(res, 200, { order: payments.linkDeposit(b.deposit, b.order, actor) });
    if (path === "/codes") return sendJson(res, 200, payments.createGiftCodes(b, actor));
    if (path === "/codes/disable") return sendJson(res, 200, { disabled: payments.disableBatch(b.batch, actor) });
    if (path === "/coupons") return sendJson(res, 200, { coupon: payments.createCoupon(b, actor) });
    if (path === "/coupons/disable") return sendJson(res, 200, { ok: payments.setCouponDisabled(b.code, b.disabled !== false, actor) });
    if (path === "/grant-testers") return sendJson(res, 200, payments.grantTesters({ days: b.days ?? 90, force: b.force === true }, actor));
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    return fail(sendJson, res, e, log);
  }
}
