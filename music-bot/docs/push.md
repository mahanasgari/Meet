# Notifications for closed apps

Home only (`src/push.js`, `SHARES_DIR/push/push.db`, in the nightly backup);
mirrors pass `/push/*` on. Behind the feature switch `push` (off by default).

**How it works.** Something new → home sends an empty wake-up through Google
(Android), or the browser's own push service → the device asks
`POST /push/pending` → home works out what is waiting from the friends,
support, payment and sign-up data → the device shows it. Google and the
browser makers get an address, a random word and how urgent it is; no name,
title, text, account or kind of message.

## Settings (`/root/music-keys.env` on home, never in the repo)

| | |
|---|---|
| `FCM_KEY_B64` | the Firebase service account's JSON file, `base64 -w0`. A role that may only send messages is enough (Firebase Cloud Messaging API Admin) |
| `PUSH_VAPID_KEY` | our own key for browsers: `node src/push_keys_cli.mjs` prints the line. With another key every browser has to subscribe again |
| `PUSH_SITES` | the web app's addresses, `https://miniplayer.ir,https://music.cloudproducts.ir` |
| `PUSH=0` | turns all of it off, whatever the switch says |

`FCM_SEND_URL` and `FCM_TOKEN_URL` are for tests; only 127.0.0.1 is accepted.

Without a key that way is off: phones look by themselves every 15 minutes,
running apps hear of news through `/connect/poll` at once.

## Requests

| | |
|---|---|
| `GET /push/config` | is it on for this caller; the public half of the browser key |
| `POST /push/device` | a signed-in app (or one waiting for approval, with `request`) registers its key and address |
| `POST /push/address` | the address changed while the app was closed |
| `POST /push/pending` | everything waiting for that device's account |
| `POST /push/act` | "Not now" on a room invite |
| `POST /push/off` | signed out here |
| `GET /admin/api/push` | the numbers on the dashboard's App page |

The device's key only opens these requests, for one account on one device. It
ends with the sign-out, the account, or 60 days without a registration.

## Rules

- One notification per kind (`songs`, `friends`, `accepted`, `support`,
  `plan`, `family`, `account`) and one per room.
- One device of a person makes the sound: the phone or browser used last; a
  computer only when no phone can be reached. If it doesn't
  ask within 30 seconds the next one does, twice at most. An app on screen
  tells it itself; other devices follow after 45 seconds (10 for a room).
- A device is woken at most once in 10 seconds and 60 times an hour (rooms
  excepted). Songs of one friend sound once a minute, requests of one person
  once a day.
- Two wake-ups in a row not answered within 10 minutes: that phone looks by
  itself every 15 minutes until a wake-up is answered again.
- A dead address is dropped, the device stays. A refused key or a service
  that stays away is told to the operator once a day.
- "Your plan ends" is told once per end date, within three days of it,
  between 9 and 21 in Tehran.

Turning it off: the switch (at once, for everybody), or `PUSH=0`. What was
registered stays and works again when it is on.

## The privacy pages

The pages are read from the files at each request, so these lines go in only
**on the day the switch is on for everyone** (for a smaller group, tell that
group), and out again when it is off for good. The test in
`test/legal_pages.test.mjs` that keeps them out goes with the same change.

`src/legal/privacy.en.md`, under the line about Google:

```
- **Notifications:** to wake the app we use Google's, Apple's, Mozilla's or Microsoft's push service. It gets a technical address and no names, texts or songs.
```

`src/legal/privacy.fa.md`, at the same place:

```
- **اعلان‌ها:** برای بیدار کردن برنامه از سرویس اعلان گوگل، اپل، موزیلا یا مایکروسافت استفاده می‌کنیم. این سرویس فقط یک نشانی فنی می‌گیرد، نه نام، متن یا آهنگ.
```

`deploy/iran-front/legal/privacy.html`, before "Where it is stored":

```
<h2>Notifications</h2>
<p>To wake the app we use Google&#39;s, Apple&#39;s, Mozilla&#39;s or Microsoft&#39;s push service. It gets a technical address and no names, texts or songs.</p>
```
