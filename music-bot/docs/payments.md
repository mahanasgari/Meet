# Paid plans: card-to-card payments

MiniPlayer Plus and Family are sold by card-to-card transfer to the owner's
card. There is no payment gateway yet. The listener sends a picture of the
receipt, and an order becomes paid in one of three ways:

1. The admin approves it on the dashboard (**Payments** tab).
2. The admin presses **Approve** under the picture in the admin Telegram bot.
3. Later, and only with `PAY_APPROVE_KEY` set: the owner's own method reports
   the transfer (`POST /pay/approve`, signed).

Payments need only `PAY_CARD_NUMBER` and `PAY_CARD_HOLDER`.

Code: `src/payments.js` (logic and storage), `src/pay_receipts.js` (receipt pictures), `src/pay_prices.js` (prices and
discounts), `src/pay_routes.js` (HTTP), and `accounts.js` (`extendPlan`,
`removePlanDays`, family).

## Where it runs

- **Home only.** The data lives in `SHARES/pay/payments.db`, its own SQLite
  file. It is not a `SharedDocs` collection, so it never syncs to mirrors.
- Mirrors forward `/pay/*` to home (`home_routes.js`) and never answer it
  themselves: `/pay` is not in `LOCAL_WHEN_HOME_DOWN`. When home is down, the
  answer is `502 home_unreachable`.
- The plan itself (`plan: {id, until}`) is written to the account on home and
  reaches the mirrors the usual way, so `/account/me` shows it everywhere.
- The Iran front (`miniplayer.ir`) passes `/extractor/pay/*` through. **Never
  add a cache rule for `/pay`.**

## Environment (in `/root/music-keys.env` on home, never in the repo)

| Variable | What it is |
|---|---|
| `PAY_CARD_NUMBER` | Optional: the first card, read only while no card was ever added. Normally cards are added in the dashboard (Payments > Your cards). Payments are **off** until there is one (`/pay/prices` says `on:false`). Gift codes work either way. |
| `PAY_CARD_HOLDER` | The name shown under that card number. |
| `PAY_APPROVE_KEY` | The secret for the auto-approve webhook, at least 16 characters (use 32+ random ones). Unset = the webhook answers `503 not_configured`. |
| `PAY_SHOP_KEY` | The secret for the shop website (server to server). Unset = off. Must differ from `PAY_APPROVE_KEY` (the same key turns the shop off, with a warning). |
| `PAY_PRICES_FILE` | Optional path of the price file (default `SHARES/pay/pay_prices.json`). |
| `PAYMENTS=0` | Turns the whole module off. |

Make a key with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

The dashboard shows only the card's last 4 digits.

## Prices and discounts: `pay_prices.json`

Every number is in toman. Whatever the file leaves out falls back to the
defaults in `pay_prices.js`. The file is read again every 5 minutes, so no
restart is needed. The app shows only what the server sends.

```json
{
  "plans": {
    "plus":   { "periods": {
      "1":  { "list": 250000,  "launch": 149000, "floor": 119000 },
      "3":  { "list": 690000,  "launch": 379000, "floor": 329000 },
      "12": { "list": 2090000, "launch": 890000, "floor": 849000 } } },
    "family": { "seats": 5, "periods": {
      "1":  { "list": 500000,  "launch": 298000, "floor": 238000 },
      "3":  { "list": 1380000, "launch": 758000, "floor": 658000 },
      "12": { "list": 4180000, "launch": 1780000, "floor": 1698000 } } }
  },
  "launch":  { "start": "2027-01-10", "months": 3 },
  "newUser": { "percent": 40, "payments": 2 },
  "loyalty": { "on": true }
}
```

The JSON above shows the defaults; only `launch.start` there is an example
date. A floor is never above its period's launch price: if the file sets
one higher, the launch price is used as the floor and the server logs a
warning once (the owner's launch price wins).

- **One discount per order: the best one for the buyer.** Discounts never
  stack. The price is always between the floor and the list price.
  - `launch`: everyone, from `launch.start` to `launch.end`. If no end is
    given, the end is `start + months`. If no start is given, the launch starts
    on the day `PAY_CARD_NUMBER` is first set (stored in `payments.db`).
    `"off": true` turns the launch off.
  - `new_user`: `percent` off the list price on the account's first `payments`
    payments (1-12; anything else is 2: the first payment and the first
    renewal). A payment is a paid order of any plan, by card or from the shop
    site, however many months it buys. Refunded ones stay counted; open,
    waiting, expired, cancelled and rejected orders and gift codes don't
    count. A `percent` of 0 turns it off.
  - `code`: a coupon from the dashboard. It takes a percent or a toman amount
    off the list price. It can have a use limit and an end date, and it can be
    limited to some plans or periods. Each account can use a coupon once. A
    use counts when the order is paid; open orders hold their use. A refund
    gives the use back.
  - `loyalty` (price lock): renewing within 3 days after the plan's end keeps
    the price paid last time for the same plan and period. After a payment with
    the `new_user` discount, the price without that discount is kept instead
    (the list price, or the launch or kept price they would have paid). The lock follows the
    plan's end through renewals and gift codes. It is lost once the plan has
    lapsed past the grace period.
  - The 12-month period is cheaper through its list price alone.
- `GET /pay/prices` gives each option as `{months, days, list, price,
  discount, monthly, save}`. `discount` is null or `{kind, until?, code?,
  percent?, off?}`; `new_user` also has `payment` (which one this would be),
  `payments` (how many get it) and `then` (the price of the same choice
  afterwards).

## How a purchase goes

1. The app calls `POST /pay/orders {plan, months, coupon?}`. The server fixes
   the price and adds **1-999 toman**, so the amount is unique among the
   orders of the last 48 hours. That unique amount is what automatic matching
   uses. (An order nobody claimed, once expired or cancelled, gives its amount
   back after 6 hours, so a few accounts can't use up all 999 amounts of a
   price.) The answer has the amount, `card: {number, holder}`, and `expiresAt`
   (30 minutes).
   - An account has one live order. Asking again for the same choice returns
     the same order. A different choice cancels the open order and makes a new
     one. A claimed order blocks new ones (`409 pending_claim`).
2. The listener transfers **exactly** that amount, taps "I've paid" and sends
   a picture of the receipt: `POST /pay/orders/:id/receipt`, see below. The
   order is now `claimed` and waits for the admin: it does not expire and
   keeps its unique amount.
   - Older apps send `POST /pay/orders/:id/claim {last4?, ref?, paidAt?}`
     instead (no picture). Such a claim expires after 72 hours. The admin can
     still approve it.
3. The admin gets the picture on Telegram with **Approve** and **Reject**
   buttons, and it shows first in the Payments tab.
   - **Reject** needs a reason, which the listener sees. For 7 days they can
     send another picture for the same order; it keeps its amount that long.
4. Approval is refused if the order was already paid or refunded, cancelled
   more than 48 hours ago,
   if the listener sent a newer picture than the one being decided, or if the
   account was deleted. Otherwise:
   - The order turns `paid` with one row update. That update is the lock: an
     order applies exactly once.
   - The days go onto the account through `accounts.extendPlan`, which is
     idempotent by order id (`appliedOrders`).
   - Time is added from `max(now, current end)`. Plans of different worth are
     converted: one Family day is worth (Family 1-month list ÷ Plus 1-month
     list) Plus days. An account never drops to a lower plan.
5. The app polls `GET /pay/orders/:id` and shows the result.

Order states: `open → claimed → paid → refunded`, or `rejected`, `expired`
or `cancelled`. A transfer that arrives for an expired or cancelled order is
still approved automatically by the webhook: the money came. A rejected order
needs the admin. A cancelled order still takes a receipt as long as an expired
one does (2 hours after its 30 minutes), and the admin can approve it by hand
for 48 hours. If the discount of such an order (a code, the new-member
price) was used up by other orders meanwhile, the price stays what the payer was
shown and the admin gets a warning.

## Receipts

`POST /pay/orders/:id/receipt`: the body is the picture itself. The optional
header `X-MP-Pay-Ref` is the bank's tracking number. The answer is `{order}`,
where `order.receipt` is `{uploadedAt, status}` and `order.canUpload` says
whether a picture may be sent now.

- JPEG, PNG or WebP, told by the bytes (never by name or type), 3,000,000
  bytes at most. Errors: `bad_image`, `image_too_big`, `card_number` (a whole
  card number was typed as the tracking number; it is refused, not stored),
  `not_open`, `other_order`, `slow_down`, `not_found` (also for someone
  else's order).
- The same picture sent again (a retry) changes nothing. Another one replaces
  it; the replaced file is deleted at once. Limits: 15 tries an hour, 40 a day.
- **Where**: files in `SHARES/pay-receipts/` on home only (folder 0700, files
  0600). They are never synced and nothing serves the folder. Only the admin
  API (`/admin/api/pay/receipt?id=`) and the admin bot read them. Mirrors pass
  uploads on and keep nothing.
- **How long**: a picture is deleted 90 days after the decision. The row (time,
  size, a hash of the picture, tracking number, outcome) stays with the
  payment records. The copy sent to the admin's Telegram chat is not deleted
  by the server.
- **Account deletion**: payment records are kept (orders, events), and receipts
  the same way: the picture goes 90 days after its decision. A receipt still
  waiting can only be rejected then (`no_account`): send the money back.
- **Warnings**: the admin is told when the same picture (byte for byte) or the
  same tracking number was used on another order, or was rejected on this one.
  A cropped or re-saved copy of a picture is not recognised.
- nginx on home must allow 3 MB on `/extractor/` (`client_max_body_size 4m`).
  The app shrinks pictures to at most 1.5 MB, so it also works with 2 MB.

## The auto-approve webhook: `POST /pay/approve`

The owner's method calls this for each transfer that arrives on the card. It
can read bank SMS, a bank app, or anything else.

**Body** (JSON):

```json
{ "id": "bank-sms-2027-01-12-0001", "amount": 149437, "at": "2027-01-12T10:31:00+03:30", "last4": "1234", "ref": "123456" }
```

| Field | |
|---|---|
| `id` | Required. A unique id for this transfer, from the sender (the SMS id, a hash of the SMS, ...). The same id is never counted twice: a repeat gets the first answer back with `duplicate: true`. |
| `amount` | Required. Integer **toman** that arrived. |
| `at` | Optional. When it arrived (ISO). The match window is the orders made in the 48 h before `at`, up to 10 minutes after it. |
| `last4` | Optional. The payer card's last 4 digits, if the bank shows them. |
| `ref` | Optional. The bank reference. |

**Headers:**

- `X-MP-Pay-Time`: unix seconds. It must be within 5 minutes of the server's clock.
- `X-MP-Pay-Signature`: `hex(HMAC-SHA256(PAY_APPROVE_KEY, X-MP-Pay-Time + "." + raw body))`.
  A `sha256=` prefix is accepted too.

**Answer:**

- `200 {ok, result, order, duplicate}`. `result` is one of:
  - `matched`: the order is now paid.
  - `unmatched`: no order has this amount. The transfer is listed on the
    dashboard for the admin.
  - `review`: the claim's last 4 digits differ from `last4`, or more than one
    order fits. The admin decides.
- `401 bad_signature`, `401 stale`, `400 bad_body`, `503 not_configured`.

Replays do nothing new. A signature is good for 5 minutes only, and the same
`id` never pays twice. If the listener claims after their transfer was
reported as `unmatched`, the claim links the transfer and approves the order.

Example (Node 18+):

```js
import { createHmac } from "node:crypto";
const key = process.env.PAY_APPROVE_KEY;
const body = JSON.stringify({ id: "sms-8812", amount: 149437, last4: "1234", at: new Date().toISOString() });
const ts = String(Math.floor(Date.now() / 1000));
const sig = createHmac("sha256", key).update(`${ts}.${body}`).digest("hex");
const r = await fetch("https://music.cloudproducts.ir/extractor/pay/approve", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-MP-Pay-Time": ts, "X-MP-Pay-Signature": sig },
  body,
});
console.log(r.status, await r.json());
```

curl (bash):

```bash
BODY='{"id":"sms-8812","amount":149437,"last4":"1234"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$PAY_APPROVE_KEY" -hex | sed 's/^.* //')
curl -sS https://music.cloudproducts.ir/extractor/pay/approve \
  -H 'Content-Type: application/json' -H "X-MP-Pay-Time: $TS" -H "X-MP-Pay-Signature: $SIG" \
  --data "$BODY"
```

Sign the exact bytes you send: do not re-encode the JSON after signing.

## The shop website (eNamad), server to server

Calls are signed the same way with `PAY_SHOP_KEY` and are idempotent by the
shop's sale `ref`. The shop takes the money itself.

- `POST /pay/shop/prices` with body `{}`: the list prices (no listener).
- `POST /pay/shop/codes {ref, plan, months}` → `{code, days, expiresAt}`.
  Gives one gift code for the buyer. A second call with the same `ref` gets
  `409 ref_used`, and the code is not shown again.
- `POST /pay/shop/grant {ref, plan, months, username, price?}`. Adds the plan
  straight to an account. The order is listed as `kind: shop`. A second call
  with the same `ref` returns the same order with `duplicate: true`.

## Gift codes, Family, testers

- **Gift codes** (dashboard → Payments → Gift codes) have the form
  `MP-XXXX-XXXX-XXXX`. They are random, single use, end after 12 months by
  default, and are shown only once: the database keeps a hash and the last 4
  characters. Listeners redeem them with `POST /pay/redeem {code}`, limited to
  10 tries an hour per account and 30 per IP. A batch can be turned off.
- **Family**: the buyer is the owner and has 4 more seats.
  - The owner invites by username (`/pay/family/invite`) or makes a one-use
    link code `MPF-XXXX-XXXX`, valid 7 days, which the friend types in
    "Redeem a code".
  - Pending invites and links hold a seat.
  - Members follow the owner's end date. A member's own paid time is frozen
    while they are in the family and comes back when they leave or are removed.
    It also comes back by itself (checked every minute) when the family ends:
    the owner's account is deleted, the owner has another plan, or the 3 days
    of grace are over. Within the grace a renewal changes nothing for members.
    After it, members whose own time started are out of the family and need a
    new invite (their time is never frozen again without their yes); members
    without time of their own keep the seat and have Family again at once.
  - A plan set by hand in the dashboard doesn't delete frozen time: that time
    starts when the plan set by hand ends (with "Free": at once).
  - A deleted account's seat and pending invites are free again.
  - Members can't buy or redeem until they leave.
- **Testers**: the "Give Team and Beta 90 days" button runs once and gives
  every Team or Beta account 90 days of Gift.

## Expiry and refunds

- **Grace**: a plan keeps working for 3 days after its end, and `/account/me`
  says `plan.grace: true`. After that the account is Free. Nothing is deleted.
- **Reminders**: the app reads `plan.until` and shows a renew banner 7 days
  before the end, 1 day before, on the day, and during grace.
- **Limits**: `/account/me` has `limits: {}`. No feature is gated yet. When
  limits are decided, `planLimits()` in `app_channels.js` returns them, and
  offline songs above a limit are kept: only new ones are blocked.
- **Refund** (full refund within 72 h if the plan was barely used):
  1. Press **Refund** on the order. The days it added come off the account, and
     its price lock and coupon use are removed.
  2. Send the money back by card by hand and write the bank reference in the note.

## Dashboard: Payments tab

- **Top tiles**: whether payments are on, whether auto-approve is on, today's
  and 30-day totals, waiting claims, and items to look at.
- **To check**: waiting orders, the longest wait first, each with its picture,
  exact amount, plan, username, time, earlier orders and warnings. The menu
  shows how many wait. The bot's `/payments` lists them too.
- **Your cards**: add cards, choose the one new orders show, edit the name or
  note, remove. An open order keeps the card it was made with; "to your card"
  on a waiting order says which card to look at. Every change is sent to the
  owner's Telegram. The card in use can't be removed while there are others.
- **Orders**: filter by state; search by username, amount, card's last 4,
  order id or coupon. Actions: Approve, Reject, Refund, and Timeline (the
  append-only event log). "Apply again" shows on a paid order whose days could
  not be added.
- **Transfers that matched no order**: link one to an order by hand.
- **Coupons** (discount codes) and **Gift codes** (free days).
- **Prices**: the table and launch dates in force (read-only: edit the file).
- **Discounts used**: shows which discount each order used.

## Security

- Every listener route needs the listener's own sign-in token: a server key
  (even one with the `user` scope and `X-MP-User`) gets `403 listener_only`.
  Admin routes need a key with the `admin` scope. Every `/pay` answer has
  `Cache-Control: no-store`. The webhook and the shop use HMAC with a timestamp; repeats
  are recognised by id or ref.
- Prices are decided on the server only. The client sends just plan, period
  and coupon.
- Payer card numbers are never stored, only the last 4 digits they type. The
  owner's card numbers are in payments.db (table `cards`); the dashboard, the
  event log and the messages show the last 4 digits.
- Every state change goes into `events`, which SQLite triggers make
  append-only.
- Rate limits (per account, in memory):
  - orders: 8 an hour, 20 a day
  - claims: 10 an hour
  - receipts: 15 an hour, 40 a day
  - quotes: 60 an hour
  - redeems: 10 an hour (and 30 per IP)
  - family invites: 20 a day

## Rollout

1. Deploy with no `PAY_*` set. Nothing changes for listeners, and gift codes
   already work.
2. Put `pay_prices.json` in `SHARES/pay/` (optional: the defaults are the
   prices above).
3. Set `PAY_CARD_NUMBER` and `PAY_CARD_HOLDER`, then restart.
   - Payments are on, and the launch starts that day unless `launch.start` is set.
4. Press "Give Team and Beta 90 days".
5. When the auto-approve method is ready, set `PAY_APPROVE_KEY` and point the
   method at `/pay/approve`. Until then, approve from Telegram or the dashboard.
6. Backups: the nightly home backup (`deploy/home-backup/mp-home-backup.sh`)
   includes the payment records (`SHARES/pay/`). Receipt pictures are left out
   unless the operator sets `MP_BACKUP_RECEIPTS_MAX_MB`.
