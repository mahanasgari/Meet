# Feature switches (feature flags)

Ship a feature hidden inside a normal app update, then turn it on later from
the dashboard, for the team first, then testers, then a share of everyone,
then everyone. You don't need a new build, and a kill switch turns it off
again at once.

Code: `src/feature_flags.js` (store, rules, routes), wired in `src/index.js`;
dashboard tab **Features** (`src/dashboard.html`); tests
`test/feature_flags.test.mjs`. App side: `lib/services/feature_flags.dart` in
MiniPlayer (see its `docs/feature-flags.md`).

## A switch

| field | meaning |
|---|---|
| `key` | `[a-z][a-z0-9_]{1,47}`, what the app checks (`Feature.isOn('key')`) |
| `description` | what it is (dashboard only, never sent to the app) |
| `audience` | `off` · `team` · `beta` · `everyone`. Each includes the narrower ones: `beta` = Team + Beta |
| `percent` | 0–100 (default 100): the share of the audience's **own** group that gets it. Narrower groups always have it. `everyone` at 10% = all of Team and Beta + 10% of the rest |
| `minBuild` | lowest app build (the code must be in the build). Unknown build = off |
| `platforms` | `android` `windows` `linux` `web`; none = every device. Unknown device = off |
| `allow` | usernames that always get it, whatever the audience (still subject to kill, build, platform) |
| `killed` | kill switch: off for everyone, settings kept, so un-killing restores the rollout |

The groups are the account groups (`accounts.js` `access(uid).group`, set
in Dashboard → Users → a name). The same groups also pick the tester builds.

**The percentage is stable.** An account is in when
`sha256(uid + ":" + key)` (as a number from 0 to 100) is below `percent`. It's
the same on every server and every request, and raising 10% to 30% keeps the
first 10%. The share is counted by uid, so it doesn't change if the account
changes its username.

**Anonymous callers** (no token) only get `everyone` switches at 100%. They
have no uid for a percentage and no username for the allowlist.

Order of checks: kill → build → platform → allowlist → audience/percentage.

## Where they live, and mirrors

The switches are stored in the synced store (`shared_docs`): collection
`features` (one record per key) and `feature_log` (history, append-only, a
new record per change with `{at, by, key, action, changes}`). They travel to
every mirror with the same change feed as accounts and invites, so a mirror
answers `/features` exactly like home, and it keeps answering while home is
down. The Iran door sends `/extractor/features` to home and falls back to a
mirror like any other `/extractor/` request.

Only **home** changes them. A mirror's dashboard shows them read-only, and its
admin API answers `409 home_only`. On start, home creates the switches for the
work in progress once (all `off`). If you delete one of them, it isn't created
again.

| key | what |
|---|---|
| `payments` | Plans page, paying and receipts (branch plans-payments) |
| `username_change` | changing the username / ID in Settings (branch premium-settings) |
| `premium_settings` | the new Settings pages (branch premium-settings) |
| `invite_rewards` | rewards for inviting friends |
| `recommender_v2_params` | Picks for you sends languages, moods, familiar/new to /recommend v2 |

## API

App (token optional):

- `GET /features?build=92&platform=android` → `{"features":{"payments":true}}`,
  with only the switches that are on. Personal with a token
  (`Cache-Control: private, max-age=60`), anonymous without one
  (`public, max-age=300`). Sends an `ETag`, so a repeat with `If-None-Match`
  gets `304`. A bad token gets `401`.
- `GET /account/me?build=…&platform=…` has the same `features` map.

Admin (`Authorization: Bearer <key with the "admin" scope>`, the same check
as every `/admin/api/*` route, `isMasterToken` → `serverHas(req, "admin")`):

- `GET /admin/api/features` → `{ flags, history (last 100), home, audiences, platforms }`
- `POST /admin/api/features` `{ key, description?, audience?, percent?, minBuild?, platforms?, allow?, killed?, create? }`.
  This creates or edits a switch. Missing fields keep their value. `create: true` refuses a key that exists (409).
  Errors: `bad_key`, `bad_audience`, `bad_percent`, `bad_min_build`, `bad_platforms`, `bad_allow` (400).
- `POST /admin/api/features/delete` `{ key }`
- `GET /admin/api/features/history?key=&limit=`
- `POST /admin/api/features/preview` `{ username | uid, build, platform }` → `{ who, features }`, what that account's app would get.

The history records who made each change: the server key's id (`master` for
`MUSIC_API_TOKEN`), `telegram` or `seed`.

Telegram (home's admin bot): `/features` lists them, and
`/feature payments team|beta|everyone|off|kill|unkill|25%` changes one.

## Rolling a feature out

1. **Hide it.** Wrap the new code in the app with `Feature.isOn('my_key')`
   or `FeatureGate`. Add the key to `FeatureKeys` in the app, and create the
   switch (off) in Dashboard → Features. If the server side is new too, check
   `featureFlags.evaluate({...})` or `flagOn` there as well.
2. **Ship the build** as usual. Nobody sees the feature.
3. **Team**: set the audience to Team, then try it on your own devices
   (Settings → Diagnostics → Feature switches shows what the device sees). Set
   `minBuild` to the first build that has the code.
4. **Beta**: set the audience to Beta (Team keeps it).
5. **10%**: set the audience to Everyone and the slider to 10, then 30, then 50.
   Watch errors and feedback between steps.
6. **Everyone**: set the slider to 100.
7. **Remove the switch**: once it has been at 100% for a while, delete the
   checks in the code, ship the build, and delete the switch. Old builds then
   treat the key as off, so delete it only once nobody runs a build that
   still checks it, or leave it at Everyone for good.

If something goes wrong at any step, use **Kill** on the dashboard or
`/feature key kill` in Telegram. Apps pick up the change within minutes:
when they come back to the front, every 3 hours, and on every `/account/me`.

## Adopting it on another branch (3 lines)

```dart
import '../services/feature_flags.dart';
// a widget:
FeatureGate(feature: FeatureKeys.payments, child: const PlanTile()),
// or code:
if (Feature.isOn(FeatureKeys.usernameChange)) showChangeUsername();
```

Server code (on a request with an account):

```js
if (featureFlags.evaluate({ uid, username, group, build, platform }).payments) { /* new path */ }
```
