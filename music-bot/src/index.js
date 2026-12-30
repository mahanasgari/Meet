/**
 * Meet Music Bot — isolated process.
 * Joins a LiveKit room and publishes decoded audio from media URLs.
 * YouTube / SoundCloud / etc. are resolved with yt-dlp; direct files use ffmpeg.
 * State is in-memory only. Failures here must not affect the Meet web app.
 */

import http from "node:http";
import { mkdtempSync, writeFileSync, renameSync, rmSync, readFileSync, mkdirSync, appendFileSync, statSync, createReadStream, readdirSync, statfsSync, existsSync, createWriteStream } from "node:fs";
import { cpus, freemem, loadavg, tmpdir, totalmem, uptime as osUptime } from "node:os";
import { join as joinPath } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { promisify } from "node:util";
import { createGzip, gunzip, gzip, gunzipSync } from "node:zlib";
import { AccessToken } from "livekit-server-sdk";
import { weeklyChart } from "./charts.js";
import { discoverNew } from "./discover.js";
import { persianNewItems } from "./fa_new.js";
import { clientIpStatus, configureClientIp, isUnknown } from "./client_ip.js";
import { DONT_COUNT, clientIp, corsAndPackedHeaders, extractBearerOrHeader, notCounted } from "./http_common.js";
import { archivedAnswer, discoverParams, lyricsSongBody, moodSongsAnswer, recommendAnswer, recommendSimilarAnswer, songInfoAnswer, songMetaWithIsrc, trendingAnswer } from "./catalog_reads.js";
import { ArtistFaces, boardItems } from "./onboarding.js";
import { audioFormat } from "./quality.js";
import { clipParams, makeClip } from "./clip.js";
import { renderDownloadPage } from "./download_page.js";
import { ContentReports, handleLegal, legalConfig } from "./legal_pages.js";
import { Metrics, routeKey } from "./metrics.js";
import { appStats, listeningStats, playedIds, trafficStats, userStats } from "./analytics.js";
import { mergeActivity } from "./user_activity.js";
import { Monitor, isEdge, parseServices, slug } from "./monitor.js";
import { ReleasePlan } from "./release_plan.js";
import { TelegramBot, escHtml } from "./telegram_bot.js";
import { updateYtdlp } from "./ytdlp_update.js";
import { dailyReport, weeklyReport } from "./reports.js";
import { ReportStore } from "./error_reports.js";
import { Support } from "./support.js";
import { handleSupport, handleSupportAdmin } from "./support_routes.js";
import { SupportBot } from "./support_bot.js";
import { renderFaq } from "./faq.js";
import { INSTALL_PATH, renderInstall } from "./install_page.js";
import { ASK, BACKGROUND, PLAY, downloaders, killTree, runDownloader, spawn } from "./child.js";
import { heavyJobs } from "./heavy_jobs.js";
import { SizedMap, cacheBytes, memoryLimitMb, systemKills } from "./memory.js";
import { Archive, HomeLink, handleHomeRoute, isClear, isGone, songCaption, songInfoFromYtdlp, videoIdFromUrl } from "./archive.js";
import { Catalog } from "./catalog.js";
import { ChangeFeed, encodeRows, parsePeers, pullOnce, syncPositions } from "./catalog_sync.js";
import { BlockList, NO_BLOCKS, contentIds, handleBlockedAdmin, handleBlockedSync, playableUrl, pullBlocked, telegramBlock, telegramUnblock } from "./blocked_songs.js";
import { start as startStorePush, storePushStatus } from "./store_push.js";
import { startUsersPush } from "./users_push.js";
import { catalogRowIds } from "./catalog_counts.js";
import { SharedDocs, docsBackend } from "./shared_docs.js";
import { FeatureFlags, describeFlag, handleFeatureRoutes, telegramFeature } from "./feature_flags.js";
import { Promos, handlePromoRoutes } from "./promos.js";
import { limitsFor, updateFor } from "./app_channels.js";
import { SEAT_HOLD_MS, guestsOf, isOut, leaveSeat, putOut, refusal, restoreSeats, sit, vacate } from "./jam_seats.js";
import { ProfilePhotos } from "./profile_photos.js";
import { StoreReads } from "./store_reads.js";
import { SongGraph } from "./song_graph.js";
import { PersianDeepCrawler } from "./persian_deep.js";
import { artistSongsPlaylist, interestFor, listedSongIds, playlistIds } from "./interest.js";
import { Recommender } from "./recommend.js";
import { Repeats, deviceNumber } from "./repeats.js";
import { RecommenderV2, chooseRecommender } from "./recommend_v2.js";
import { RecBuilder } from "./rec_neighbors.js";
import { weightsFromEnv, ytWeightFromEnv } from "./rec_signals.js";
import { LastfmClient, LastfmEnricher } from "./lastfm.js";
import { MusicBrainzClient, ListenBrainzClient, MusicBrainzEnricher } from "./musicbrainz.js";
import { HISTORY_COLL, PlayHistory } from "./play_history.js";
import { songLanguages } from "./persian.js";
import { forget as forgetInRoom, hostOnly, hostSeen, locate, mayControl, publicTrack, seen, stamp, talk, trackFor, vote } from "./jam_room.js";
import { Connect, cleanState } from "./connect.js";
import { SongLinks, renderSongPage, expiredPage, assetLinks, fingerprint } from "./song_links.js";
import { Releases, YT_NEWEST_PARAMS } from "./releases.js";
import { Rest } from "./rest.js";
import { ChordStore } from "./chords.js";
import { AccountStore } from "./accounts.js";
import { Friends, renderFriendPage } from "./friends.js";
import { Moderation, handleModeration } from "./moderation.js";
import { Presence } from "./presence.js";
import { handleTalkRoutes } from "./talk_routes.js";
import { FriendsNow, renderRoomPage } from "./friends_now.js";
import { monthsOf } from "./friend_songs.js";
import { PlanGifts } from "./plan_gifts.js";
import { AccountSafety, ownedSyncId } from "./account_safety.js";
import { DeviceSessions, OLDER_ID, deviceDetails } from "./device_sessions.js";
import { Revocations, renewedToken, sessionKeyPair, verifyAnyUserToken } from "./sessions.js";
import { ServerAuth, outgoingServerToken, serverCaller } from "./server_keys.js";
import { imgProxyAllowed, imgProxyType, isPublicHttpUrl } from "./url_guard.js";
import { GoogleVerifier, desktopGoogleOn, exchangeDesktopCode } from "./google_auth.js";
import { GoogleLink } from "./google_link.js";
import { DAILY_SIGNUP_CAP, SignupPow, SignupStore, googleSignIn, passwordSignUp, pendingLogin, pollSignup } from "./signups.js";
import { LaunchCodes, PLACE_KEEP_MS } from "./launch_codes.js";
import { signupLimits } from "./signup_limits.js";
import { CODE_ROUTES, VerifyService } from "./verify_codes.js";
import { PublicPlaylists, EXPLORE_TAGS, MAX_TRACKS, isPublicId } from "./public_playlists.js";
import { isHomeOnlyPath, isReceiptUpload, proxyToHome } from "./home_routes.js";
import { DiscogsClient, DiscogsEnricher } from "./discogs.js";
import { SongLinks as ExtSongLinks, OdesliBusy } from "./odesli.js";
import { smartSearch, toSearchResults, searchWithFallback } from "./smart_search.js";
import { SuggestNames } from "./suggest_names.js";
import { songRelated } from "./song_related.js";
import { browseGroups, tileSongs } from "./song_browse.js";
import { FELT_MOODS, labelName } from "./mood_model.js";
import { handleAnalysis } from "./analysis_routes.js";
import { handlePrefill } from "./prefill_routes.js";
import { handleUploads, handleUploadsAdmin } from "./upload_routes.js";
import { Payments } from "./payments.js";
import { loadPrices } from "./pay_prices.js";
import { handlePay, handlePayAdmin } from "./pay_routes.js";
import { resolveLink } from "./link_resolve.js";
import { VOTES as LYRIC_VOTES } from "./lyric_votes.js";
import { ytCaptions, ytmLyrics } from "./lyrics_extra.js";
import { PlatformPlaylists } from "./platform_playlists.js";
import { taxonomyJson } from "./explore_taxonomy.js";
import { Uploads } from "./uploads.js";
import { ArtistCrawler, crawlWeight } from "./artist_crawl.js";
import { SpotifyClient, SpotifyEnricher } from "./spotify.js";
import {
  detectSource,
  parseCsv,
  parseSpotifyPlaylistId,
  parseSpotifyLink,
  fetchSpotifyEmbed,
  expandSpotifyLink,
  parseApplePlaylist,
  flatPlaylistViaYtdlp,
  fetchSpotifyPlaylist,
  fetchApplePlaylist,
  matchTracks,
  IMPORT_LIMIT,
} from "./import_match.js";
import { DeezerClient, ItunesClient, SongInfoEnricher } from "./song_info.js";
import { downloadVideo, needsVideo, pickOfficialVideo, serveFileRange, serveVideoFromTelegram, videoCandidates, videoCaption, videoKind } from "./video.js";
import { DiskCache } from "./disk_cache.js";
import { TgStore } from "./tg_store.js";
import { poolFromEnv } from "./tg_pool.js";
import { BaleStore, BALE_MAX_DOWNLOAD_BYTES } from "./bale_store.js";
import { UpstreamCache, stableJson } from "./upstream_cache.js";
import { Push } from "./push.js";
import { handlePush } from "./push_routes.js";
import { PushSender } from "./push_send.js";
import { pushSources, watchPayments } from "./push_sources.js";
import {
  InviteStore,
  RateLimiter,
  Usage,
  describeInvites,
  linkCode,
  renderInvitePage,
  normalizeCode,
} from "./invites.js";
import {
  AudioFrame,
  AudioSource,
  LocalAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  dispose,
} from "@livekit/rtc-node";

const PORT = Number(process.env.PORT || 4100);
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const FRAME_SAMPLES = 960; // 20 ms @ 48 kHz (per channel)
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2;
const MAX_QUEUE = 20;
const MAX_URL_LEN = 2048;
const BOT_NAME = "Music Bot";
/** Leave the LiveKit room shortly after the last human participant disconnects. */
const EMPTY_ROOM_GRACE_MS = Number(process.env.EMPTY_ROOM_GRACE_MS || 5_000);
/** Periodic sweep in case a disconnect event is missed. */
const EMPTY_ROOM_SWEEP_MS = Number(process.env.EMPTY_ROOM_SWEEP_MS || 15_000);
const YTDLP_BIN = process.env.YTDLP_PATH || "yt-dlp";
const FFMPEG_BIN = process.env.FFMPEG_PATH || "ffmpeg";
/** Netscape cookies.txt — needed when YouTube bot-checks the server IP. */
const YTDLP_COOKIES = process.env.YTDLP_COOKIES || "";
/** Optional: chrome / firefox / chromium (alternative to YTDLP_COOKIES). */
const YTDLP_BROWSER = process.env.YTDLP_BROWSER || "";
/**
 * Shared secret for MiniPlayer / external clients hitting /search and /audio.
 * Room control endpoints stay on the Docker network and do not need this.
 */

/** Optional outbound proxy for yt-dlp (e.g. Cloudflare WARP on a worker
 * whose own IP YouTube asks to sign in). */
const YTDLP_PROXY = process.env.YTDLP_PROXY || "";
/** Optional: relay YouTube Music API calls (/search, /ytm/*) to this server. */
const YTM_RELAY = (process.env.YTM_RELAY || "").replace(/\/+$/, "");
/**
 * yt-dlp failed because the WARP proxy did (it lost its registration on
 * home, 2026-12-11: every search failed on every server, mirrors relay
 * searches to home). Such calls are worth one try without the proxy.
 */
function proxyFailed(message) {
  return Boolean(YTDLP_PROXY) && /TransportError|bytes missing|Unable to download API page|Connection refused|ProxyError|SOCKS|timed out|EOF occurred/i.test(String(message || ""));
}

function ytdlpNetArgs({ proxy = true } = {}) {
  // Deno (if present) + Node: without a JS runtime YouTube serves fewer
  // formats and flags the server as a bot more often.
  const runtimes = [];
  try {
    if (existsSync("/usr/local/bin/deno") || existsSync("/usr/bin/deno")) runtimes.push("deno");
  } catch {}
  runtimes.push("node");
  return [
    "--js-runtimes",
    runtimes.join(","),
    ...(YTDLP_PROXY && proxy ? ["--proxy", YTDLP_PROXY] : []),
  ];
}

function ytdlpCookieArgs() {
  // Skip a missing/empty path: an empty placeholder makes yt-dlp refuse every extract.
  if (YTDLP_COOKIES) {
    try {
      if (statSync(YTDLP_COOKIES).size > 64) return ["--cookies", YTDLP_COOKIES];
    } catch {
      /* not mounted yet */
    }
  }
  if (YTDLP_BROWSER) return ["--cookies-from-browser", YTDLP_BROWSER];
  return [];
}

/**
 * A MiniPlayer user's YouTube session, sent per request as `X-YT-Cookie`
 * (never stored or logged here), written to a private Netscape cookie file
 * for yt-dlp. The caller must run the returned cleanup when done.
 * @param {string | undefined} header
 * @returns {{ args: string[], cleanup: () => void } | null}
 */
function userCookieArgs(header) {
  if (typeof header !== "string" || !header.includes("=") || header.length > 16_384) {
    return null;
  }
  const lines = ["# Netscape HTTP Cookie File"];
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (!/^[\w.-]+$/.test(name) || /[\t\r\n]/.test(value)) continue;
    lines.push([".youtube.com", "TRUE", "/", "TRUE", expiry, name, value].join("\t"));
  }
  if (lines.length < 2) return null;
  const dir = mkdtempSync(joinPath(tmpdir(), "mp-ck-"));
  const file = joinPath(dir, "cookies.txt");
  writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  return {
    args: ["--cookies", file],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// --- MiniPlayer invites: personal tokens signed with MUSIC_API_TOKEN.
// The home server keeps invites.json; workers (HOME_URL set) fetch the list
// of blocked users from it every few minutes.
const HOME_URL = (process.env.HOME_URL || "").replace(/\/+$/, "");
// YouTube Music InnerTube for home's own reads (set with the song graph).
let ytmTransport = null;
const invites = new InviteStore(process.env.SHARES_DIR || "/shares");
const usage = new Usage(process.env.SHARES_DIR || "/shares");
const userLimiter = new RateLimiter(
  Number(process.env.USER_REQUESTS_PER_10MIN) || 3000,
  10 * 60_000,
);
// Signing in and up (the numbers and why: signup_limits.js).
const TEN_MIN = 10 * 60_000;
const ONE_DAY = 24 * 60 * 60_000;
const LIMITS = signupLimits();
const redeemFailLimiter = new RateLimiter(LIMITS.redeemFails, TEN_MIN);
const guessesOf = (ip) => ({ full: () => redeemFailLimiter.full(ip), miss: () => redeemFailLimiter.hit(ip) });
const launchPlaceLimiter = new RateLimiter(LIMITS.launchPlaces, ONE_DAY);
const loginFailLimiter = new RateLimiter(LIMITS.loginFails, TEN_MIN);
const googleLimiter = new RateLimiter(LIMITS.google, TEN_MIN);
const registerLimiter = new RateLimiter(LIMITS.register, TEN_MIN);
const signupDayLimiter = new RateLimiter(LIMITS.requestsPerDay, ONE_DAY);
const signupCodeLimiter = new RateLimiter(LIMITS.triesPerCode, ONE_DAY);
const challengeLimiter = new RateLimiter(LIMITS.challenges, TEN_MIN);
const signupPow = new SignupPow({ bits: LIMITS.powBits, hardBits: LIMITS.powHardBits });
const pollTokenLimiter = new RateLimiter(LIMITS.pollPerToken, TEN_MIN);
const pollIpLimiter = new RateLimiter(LIMITS.pollPerIp, TEN_MIN);
const codeLimiter = new RateLimiter(LIMITS.codeRoutes, TEN_MIN);
// What a signed-in account may do to itself (password, deletion, invites), per account.
const accountLimiter = new RateLimiter(10, TEN_MIN);
const repeats = new Repeats(); // answers of one-time calls, for a repeat
const redeems = new Repeats({ keepMs: 30 * 60_000 }); // one-time invite codes: whose place it became
const friendPageLimiter = new RateLimiter(120, 10 * 60_000);
const roomPageLimiter = new RateLimiter(120, 10 * 60_000);
// Changing the username: availability checks while typing, and the change.
const usernameCheckLimiter = new RateLimiter(120, 10 * 60_000);
const usernameChangeLimiter = new RateLimiter(5, 60 * 60_000);
// "Your devices", per account: looking at the list, and signing devices out.
const deviceListLimiter = new RateLimiter(60, 10 * 60_000);
const deviceSignOutLimiter = new RateLimiter(30, 10 * 60_000);
const googleVerifier = new GoogleVerifier();
let remoteBlocked = new Set();
// Signs u2 session tokens (sessions.js); unset: logins keep giving u1.
const SESSION_KEY = process.env.SESSION_KEY || "";
// u3 tokens (sessions.js): home signs with the private key, every server
// checks with the public one. Unset: u2 as before.
const { signingKey: SESSION_SIGNING_KEY, verifyKey: SESSION_VERIFY_KEY } = sessionKeyPair({
  signing: process.env.SESSION_SIGNING_KEY || "",
  verify: process.env.SESSION_VERIFY_KEY || "",
});
// Old u1 tokens are checked with this (the shared MUSIC_API_TOKEN unless
// set); LEGACY_TOKENS=0 refuses them once every app has moved to u2/u3.
const LEGACY_USER_KEY = process.env.LEGACY_USER_KEY || process.env.MUSIC_API_TOKEN || "";
const LEGACY_TOKENS_OFF = process.env.LEGACY_TOKENS === "0";
// Who may call this server as a server, and for what (server_keys.js).
const serverAuth = ServerAuth.fromEnv(process.env);
configureClientIp({ env: process.env, serverAuth });
// The key this server sends to the others (SERVER_KEY, else MUSIC_API_TOKEN).
const SERVER_TOKEN = outgoingServerToken(process.env);
// Listeners still on u1 tokens (when it reaches 0, LEGACY_TOKENS=0 is safe): uid -> last seen.
const legacySeen = new Map();
// Signed-out sessions fetched from home (mirrors) and the synced store (set
// with sharedDocs below).
let revocations = new Revocations();
setInterval(() => usage.save(), 60_000).unref();
async function refreshBlocked() {
  if (!HOME_URL) return;
  try {
    const r = await fetch(`${HOME_URL}/app/revoked.json`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) {
      const list = await r.json();
      remoteBlocked = new Set(list.uids || []);
      revocations.setRemote(list);
    }
  } catch {
    // keep the last list
  }
}
refreshBlocked();
setInterval(refreshBlocked, 5 * 60_000).unref();
const isBlocked = (uid) =>
  remoteBlocked.has(uid) || invites.disabledUids().includes(uid);

// --- Admin dashboard: metrics on every server, monitor on the home one.
const SHARES = process.env.SHARES_DIR || "/shares";
const metrics = new Metrics(SHARES);
setInterval(() => {
  try {
    metrics.save();
  } catch (e) {
    // A full disk must not take the server down; the next minute retries.
    console.error("[metrics] save:", e.message);
  }
}, 60_000).unref();

let ytdlpVersion = null;
function readYtdlpVersion() {
  const c = spawn(YTDLP_BIN, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  c.stdout.on("data", (d) => (out += d));
  c.on("close", () => (ytdlpVersion = out.trim() || ytdlpVersion));
  c.on("error", () => undefined);
}
readYtdlpVersion();
setInterval(readYtdlpVersion, 6 * 3600_000).unref();

// Self-update yt-dlp (an old yt-dlp is the usual reason YouTube fails).
const YTDLP_UPDATE_PATH = process.env.YTDLP_UPDATE_PATH || "/opt/yt-dlp/yt-dlp";
let ytdlpLatest = null;
let ytdlpUpdate = null;
async function ytdlpSelfUpdate() {
  if (process.env.YTDLP_AUTO_UPDATE === "0") return;
  const r = await updateYtdlp(YTDLP_UPDATE_PATH, ytdlpVersion);
  ytdlpLatest = r.latest || ytdlpLatest;
  ytdlpUpdate = { at: new Date().toISOString(), ...r };
  if (r.updated) {
    console.log(`[music-bot] yt-dlp updated to ${r.installed}`);
    ytdlpVersion = r.installed;
  } else if (r.error && r.error !== "not writable") {
    console.error("[music-bot] yt-dlp update failed:", r.error);
  }
}
setTimeout(ytdlpSelfUpdate, 3 * 60_000).unref();
setInterval(ytdlpSelfUpdate, 6 * 3600_000).unref();

// YouTube self-test: can this server still get a song? (the same yt-dlp
// options real playback uses, on a tiny public video)
const YT_TEST_URL = process.env.YT_TEST_URL || "https://www.youtube.com/watch?v=jNQXAC9IVRw";
function ytSelfTest() {
  const t0 = Date.now();
  const args = ["-f", "bestaudio/best", "--no-playlist", "--no-warnings", "--get-url", ...ytdlpNetArgs(), ...ytdlpCookieArgs(), YT_TEST_URL];
  void runDownloader(YTDLP_BIN, args, { level: BACKGROUND, waitMs: 5 * 60_000, timeoutMs: 90_000 }).then(({ code, stdout, stderr, error }) => {
    if (error?.status === 503) return; // listeners needed the place: next time
    const ok = code === 0 && stdout.trim().startsWith("http");
    metrics.ytTest(ok, Date.now() - t0, ok ? "" : stderr.trim().split("\n").pop() || `exit ${code}`);
  });
}
if (SERVER_TOKEN) {
  setTimeout(ytSelfTest, 60_000).unref();
  setInterval(ytSelfTest, 15 * 60_000).unref();
}

const startedAt = new Date().toISOString();
/** This server's health and metrics for the dashboard (/admin/stats). */
function serverStats() {
  usage.save();
  let disk = null;
  try {
    const f = statfsSync(SHARES);
    disk = { total: f.blocks * f.bsize, free: f.bavail * f.bsize };
  } catch {
    // unsupported
  }
  return {
    storePush: storePushStatus(),
    storeReads: storeReads?.stats ?? null,
    usersPush: usersPush?.status() ?? null,
    // Key rollout (server_keys.js): listeners seen with an old u1 token in
    // the last 7 days (0 for a while: LEGACY_TOKENS=0 is safe) and how
    // this server checks keys.
    auth: {
      legacyUsers7d: [...legacySeen.values()].filter((t) => Date.now() - t < 7 * 86_400_000).length,
      serverKeys: serverAuth.byHash.size,
      masterAccepted: Boolean(serverAuth.master),
      u3: Boolean(SESSION_VERIFY_KEY),
      u3Signing: Boolean(SESSION_SIGNING_KEY),
      legacyOff: LEGACY_TOKENS_OFF,
    },
    clientIp: clientIpStatus(),
    server: {
      startedAt,
      uptimeS: Math.round(process.uptime()),
      hostUptimeS: Math.round(osUptime()),
      node: process.version,
      ytdlp: ytdlpVersion,
      ytdlpLatest,
      ytdlpUpdate,
      mem: { rss: process.memoryUsage().rss, total: totalmem(), free: freemem() },
      load: loadavg().map((x) => Math.round(x * 100) / 100),
      cpus: cpus().length,
      jamRooms: jamSessions.size,
      disk,
    },
    metrics: metrics.snapshot(),
    usage: usage.data,
    archive: typeof archive !== "undefined" && archive ? archive.localStats() : null,
  };
}

// The home server (no HOME_URL) watches all servers listed in servers.json.
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://music.cloudproducts.ir/extractor").replace(/\/+$/, "");
/** @type {TelegramBot | null} set below on the home server */
let tgBot = null;
/** @type {Push | null} notifications for closed apps: set below on the home server */
let push = null;
const notifyTelegram = (text) => (tgBot ? tgBot.notify(text) : Promise.resolve(false));
const monitor =
  !HOME_URL && SERVER_TOKEN && process.env.MONITOR !== "0"
    ? new Monitor({
        dir: joinPath(SHARES, "monitor"),
        token: SERVER_TOKEN,
        localStats: serverStats,
        notify: notifyTelegram,
        targets: () => {
          let list = [];
          try {
            list = JSON.parse(readFileSync(joinPath(SHARES, "app", "servers.json"), "utf8")).servers || [];
          } catch {
            // none
          }
          return [
            { id: "home", label: "Home", url: PUBLIC_URL, role: "home" },
            ...list
              .filter((s) => s.url && s.url.replace(/\/+$/, "") !== PUBLIC_URL)
              .map((s) => ({ id: slug(s.label), label: s.label, url: s.url.replace(/\/+$/, ""), role: "worker" })),
            ...parseServices(process.env.MONITOR_SERVICES),
          ];
        },
      })
    : null;
monitor?.start();

// --- Telegram admin bot (home server only).
const ago = (iso) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const tehranTime = (iso) => new Date(Date.parse(iso) + 3.5 * 3600_000).toISOString().slice(5, 16).replace("T", " ");
const botCommands = {
  features() {
    const list = featureFlags.list();
    return list.length ? `<b>Feature switches</b>\n${list.map((f) => escHtml(describeFlag(f))).join("\n")}` : "No feature switches yet.";
  },
  feature(arg) {
    return escHtml(telegramFeature(featureFlags, arg, { isHome: !HOME_URL }));
  },
  block(arg) {
    return telegramBlock(catalog?.blocked, arg); // already escaped
  },
  unblock(arg) {
    return escHtml(telegramUnblock(catalog?.blocked, arg));
  },
  status() {
    const d = dashboardData(7);
    if (!d.servers.length) return "No checks yet — give it two minutes.";
    const lines = d.servers.map((s) => {
      const yt = s.yt ? (s.yt.ok ? ` · YouTube ✓ ${(s.yt.ms / 1000).toFixed(1)} s` : " · YouTube ✗") : "";
      const up = s.uptime24h != null ? ` · ${(s.uptime24h * 100).toFixed(1)}% 24h` : "";
      return s.up
        ? `🟢 <b>${escHtml(s.label)}</b> ${s.ms ?? "?"} ms${yt}${up}`
        : `🔴 <b>${escHtml(s.label)}</b> down ${s.downSince ? `since ${ago(s.downSince)}` : ""} (${escHtml(s.error || "no answer")})`;
    });
    const upN = d.servers.filter((s) => s.up).length;
    return `<b>Servers ${upN}/${d.servers.length} up</b>\n${lines.join("\n")}`;
  },
  today() {
    const d = dashboardData(7);
    const last = (a) => (a && a.length ? a[a.length - 1] : {});
    const u = last(d.usageByDay);
    const l = last(d.listening.days);
    const t = last(d.traffic.byDay);
    const errPct = t.n ? ((t.err / t.n) * 100).toFixed(1) : "0";
    return [
      "<b>Today</b> (UTC day)",
      `👥 Active friends: <b>${u.active ?? 0}</b> of ${d.users.length}`,
      `🎵 Plays: <b>${l.plays ?? 0}</b> · skips ${l.skips ?? 0} · ${l.listeners ?? 0} listeners`,
      `⏱ Listening: <b>${Math.round((l.minutes ?? 0) / 6) / 10} h</b>`,
      `📡 Requests: <b>${t.n ?? 0}</b> · errors ${errPct}%${t.audioMs ? ` · songs start in ${(t.audioMs / 1000).toFixed(1)} s` : ""}`,
      "",
      `<b>Last 7 days</b>: ${d.listening.totals.plays} plays, ${Math.round(d.listening.totals.minutes / 60)} h, ${d.listening.totals.songs} songs`,
    ].join("\n");
  },
  users() {
    const d = dashboardData(7);
    if (!d.users.length) return "No invites yet. /invite Name";
    const rows = [...d.users]
      .sort((a, b) => String(b.lastSeen || "").localeCompare(String(a.lastSeen || "")))
      .map((u) => {
        const icon = u.disabled ? "⛔" : !u.redeemed ? "⚪" : u.today ? "🟢" : "🔵";
        return `${icon} <b>${escHtml(u.name)}</b> — ${ago(u.lastSeen)} · ${u.today} today · <code>${escHtml(u.code)}</code>`;
      });
    return `<b>Friends</b> (🟢 active today · 🔵 not today · ⚪ never used · ⛔ blocked)\n${rows.join("\n")}`;
  },
  alerts() {
    const list = monitor ? monitor.recentAlerts(10) : [];
    if (!list.length) return "No alerts yet. All quiet. ✨";
    const icon = { down: "🔴", up: "🟢", warn: "🟠", info: "ℹ️" };
    return `<b>Latest alerts</b>\n${list.map((a) => `${icon[a.level] || ""} ${tehranTime(a.at)} — ${escHtml(a.text)}`).join("\n")}`;
  },
  feedback() {
    const f = dashboardData(7).feedback.slice(0, 3);
    if (!f.length) return "No feedback yet.";
    return f
      .map((e) => `💬 <b>${escHtml(e.from)}</b> · ${ago(e.at)} · ${escHtml(e.platform || "")} ${escHtml(e.version || "")}\n${escHtml(String(e.text).slice(0, 700))}`)
      .join("\n\n");
  },
  invite(arg) {
    const name = arg.trim().slice(0, 60);
    if (!name) return "Send it with a name: <code>/invite Ali</code>";
    const e = invites.create(name);
    dataCache.clear();
    return [
      `✅ Invite for <b>${escHtml(e.name)}</b>: <code>${e.code}</code>`,
      "",
      "Forward this to them:",
      `<code>MiniPlayer — download: ${PUBLIC_URL}/app/\nYour invite code: ${e.code}</code>`,
    ].join("\n");
  },
};
if (monitor && process.env.TELEGRAM_BOT_TOKEN) {
  tgBot = new TelegramBot({
    token: process.env.TELEGRAM_BOT_TOKEN,
    dir: joinPath(SHARES, "monitor"),
    dashboardUrl: `${PUBLIC_URL}/admin/`,
    commands: botCommands,
    chatIds: String(process.env.TELEGRAM_CHAT_ID || "").split(",").map((x) => x.trim()).filter(Boolean),
  });
  tgBot.plan = new ReleasePlan({ dir: joinPath(SHARES, "monitor", "plan"), out: joinPath(SHARES, "app", "next.json") });
  tgBot.plan.start(tgBot);
  tgBot.start();
}

// --- Nightly backup status (written by deploy/mp-backup.sh on the host).
function backupStatus() {
  try {
    return JSON.parse(readFileSync(joinPath(SHARES, "monitor", "backup.json"), "utf8"));
  } catch {
    return null;
  }
}
const BACKUP_STALE_MS = 26 * 3600_000;
let backupAlerted = false;
function checkBackup() {
  if (!monitor) return;
  const b = backupStatus();
  if (!b) return; // backups not set up on this server
  const bad = !b.ok || Date.now() - Date.parse(b.at) > BACKUP_STALE_MS;
  if (bad && !backupAlerted) {
    backupAlerted = true;
    void monitor.alert("warn", null, b.ok ? `No backup since ${tehranTime(b.at)}` : `Backup failed: ${b.detail || "unknown error"}`);
  } else if (!bad && backupAlerted) {
    backupAlerted = false;
    void monitor.alert("up", null, "Backups are working again");
  }
}
setTimeout(checkBackup, 5 * 60_000).unref();
setInterval(checkBackup, 30 * 60_000).unref();

// --- Telegram reports: yesterday (daily) and the last 7 days (weekly).
const DAY_MS = 864e5;
const startOfUtcDay = (t = Date.now()) => Math.floor(t / DAY_MS) * DAY_MS;
function dayTraffic(byDay, keys) {
  const t = { n: 0, err: 0, audio: 0, audioErr: 0, audioMsSum: 0 };
  for (const d of byDay) {
    if (!keys.includes(d.day)) continue;
    t.n += d.n;
    t.err += d.err;
    t.audio += d.audio;
    t.audioErr += d.audioErr;
    t.audioMsSum += (d.audioMs || 0) * d.audio;
  }
  return { n: t.n, err: t.err, audio: t.audio, audioErr: t.audioErr, audioMs: t.audio ? Math.round(t.audioMsSum / t.audio) : null };
}
function dailyReportCtx() {
  const end = startOfUtcDay() - 1; // last millisecond of yesterday
  const date = new Date(end).toISOString().slice(0, 10);
  const d = dashboardData(7);
  const since = Date.now() - DAY_MS;
  return {
    date,
    listening: listeningStats(joinPath(SHARES, "users"), 1, end),
    active: d.users
      .filter((u) => u.days[date])
      .map((u) => ({ name: u.name, requests: u.days[date] }))
      .sort((a, b) => b.requests - a.requests),
    invitesTotal: d.users.length,
    traffic: dayTraffic(d.traffic.byDay, [date]),
    servers: d.servers.map((s) => ({ label: s.label, up: s.up, uptime24h: s.uptime24h, yt: s.yt, role: s.role })),
    alerts: d.alerts.filter((a) => Date.parse(a.at) >= since),
    feedbackCount: d.feedback.filter((f) => String(f.at).slice(0, 10) === date).length,
    backup: backupStatus(),
  };
}
function weeklyReportCtx() {
  const end = startOfUtcDay() - 1;
  const keys = Array.from({ length: 7 }, (_, i) => new Date(end - (6 - i) * DAY_MS).toISOString().slice(0, 10));
  const d = dashboardData(14);
  const listening = listeningStats(joinPath(SHARES, "users"), 7, end);
  const since = Date.now() - 7 * DAY_MS;
  let peak = null;
  const names = ["Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  listening.heat.forEach((row, wd) =>
    row.forEach((n, h) => {
      if (n > 0 && (!peak || n > peak.n)) peak = { n, weekday: names[wd], hour: h };
    }),
  );
  const alertsCount = {};
  for (const a of d.alerts) if (Date.parse(a.at) >= since) alertsCount[a.level] = (alertsCount[a.level] || 0) + 1;
  return {
    from: keys[0],
    to: keys[6],
    listening,
    activeUsers: d.users
      .map((u) => ({
        name: u.name,
        requests: keys.reduce((n, k) => n + (u.days[k] || 0), 0),
        days: keys.filter((k) => u.days[k]).length,
      }))
      .filter((u) => u.requests > 0)
      .sort((a, b) => b.days - a.days || b.requests - a.requests),
    invitesTotal: d.users.length,
    newInvites: d.users.filter((u) => Date.parse(u.created) >= since).length,
    traffic: dayTraffic(d.traffic.byDay, keys),
    uptime: d.servers.map((s) => ({ label: s.label, uptime7d: s.uptime7d })),
    alertsCount,
    heatPeak: peak ? { weekday: peak.weekday, hour: peak.hour } : null,
  };
}
tgBot?.startReports({
  daily: async () => dailyReport(dailyReportCtx()),
  weekly: async () => weeklyReport(weeklyReportCtx()),
});

// One store (TG_STORE_CHANNEL + TG_STORE_BOT_TOKEN), or a pool when
// TG_STORE_TARGETS adds more channel+bot pairs (see tg_pool.js).
function makeTgStore() {
  const minUploadIntervalMs = Number(process.env.TG_UPLOAD_INTERVAL_MS) || 8000;
  const primary = new TgStore({
    apiId: Number(process.env.TG_API_ID),
    apiHash: process.env.TG_API_HASH,
    botToken: process.env.TG_STORE_BOT_TOKEN,
    channelId: Number(process.env.TG_STORE_CHANNEL),
    sessionFile: joinPath(SHARES, "archive", "tg.session"),
    // Default 8s (was 12s). Override with TG_UPLOAD_INTERVAL_MS (per target).
    minUploadIntervalMs,
  });
  return poolFromEnv({ primary, sessionDir: joinPath(SHARES, "archive"), minUploadIntervalMs }) || primary;
}

// --- Song archive (Telegram channel + catalog on the home server).
const ARCHIVE_ON =
  process.env.ARCHIVE !== "0" &&
  Boolean(process.env.TG_API_ID && process.env.TG_API_HASH && process.env.TG_STORE_BOT_TOKEN && process.env.TG_STORE_CHANNEL);
const catalog = ARCHIVE_ON && !HOME_URL ? new Catalog(joinPath(SHARES, "catalog", "catalog.db")) : null;
/** Spotify Web API client for public playlist import (client-credentials). */
const spotifyImportClient =
  process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET
    ? new SpotifyClient({
        clientId: process.env.SPOTIFY_CLIENT_ID,
        clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
      })
    : null;
const appleMusicToken = process.env.APPLE_MUSIC_TOKEN || "";
// A mirror's own copy of the catalog (placed by deploy/catalog-copy.sh, then
// kept in step with home every few seconds): it serves reads by itself, so
// songs, videos and lyrics still play when home is down.
const replicaFile = joinPath(SHARES, "catalog", "catalog.db");
const replica = ARCHIVE_ON && HOME_URL && process.env.CATALOG_REPLICA !== "0" && existsSync(replicaFile) ? new Catalog(replicaFile) : null;
const SYNC_ORIGIN = (process.env.ARCHIVE_SERVER_ID || (HOME_URL ? "worker" : "home")).toLowerCase().replace(/[^a-z0-9-]/g, "-");
const syncDb = catalog || replica;
// Songs taken down (blocked_songs.js): home's list, copies get it by sync. A
// mirror also pulls the whole list from home, so one without a copy (or whose
// copy missed a row) blocks them too.
const blocks = syncDb?.blocked ?? (HOME_URL ? new BlockList(null) : NO_BLOCKS);
if (HOME_URL && SERVER_TOKEN) {
  blocks.follow(joinPath(SHARES, "catalog", "blocked-home.json"));
  const pull = () => pullBlocked(blocks, { homeUrl: HOME_URL, token: SERVER_TOKEN });
  void pull();
  setInterval(pull, 60_000).unref();
}
// Every server syncs with every other one (each pulls the others' changes).
const ALL_PEERS = parsePeers(process.env.SYNC_PEERS, [
  { origin: "home", url: "https://music.cloudproducts.ir/extractor" },
  { origin: "germany", url: "https://hetzshib.buymepizza.ir/extractor" },
  { origin: "united-states", url: "https://usnishback.buymepizza.ir/extractor" },
  { origin: "turkey", url: "https://shabash.buymepizza.ir/extractor" },
]);
const SYNC_PEERS = ALL_PEERS.filter((p) => p.origin !== (process.env.ARCHIVE_SERVER_ID || (HOME_URL ? "worker" : "home")).toLowerCase());
const catalogFeed = syncDb
  ? new ChangeFeed({
      db: syncDb.db,
      outFile: joinPath(SHARES, "catalog", "sync-out.db"),
      origin: SYNC_ORIGIN,
      // 2 days of changes (a mirror away longer starts from a fresh copy):
      // 7 days took 2.3 GB of Germany's 38 GB disk.
      keepMs: (Number(process.env.SYNC_KEEP_DAYS) || 2) * 864e5,
    })
  : null;
// Push every catalog change to the full copy on Iran storage (STORE_PUSH=1).
const storePush = catalogFeed && SYNC_ORIGIN === "home" ? startStorePush({ feed: catalogFeed, relayFile: joinPath(SHARES, "catalog", "store-relay.db") }) : null;
// The listener files (skips, likes) too, for the recommender in Iran.
const usersPush = storePush ? startUsersPush({ dir: joinPath(SHARES, "users") }) : null;
// Songs home no longer keeps are read from the store's full copy (thinning).
const storeReads = catalog && process.env.STORE_READ_URL && SERVER_TOKEN
  ? new StoreReads({ url: process.env.STORE_READ_URL, token: SERVER_TOKEN })
  : null;
// A consistent copy for the nightly backup (the live file is in WAL mode).
// VACUUM INTO takes minutes on home's disk: on a worker thread with its own
// connection, so the server keeps answering meanwhile.
let snapshotting = false;
function snapshotCatalog() {
  if (snapshotting) return;
  const out = joinPath(SHARES, "catalog", "catalog-snapshot.db");
  const src = joinPath(SHARES, "catalog", "catalog.db");
  // The snapshot is as big as the catalog and is written beside the old one.
  // Short of room: the old one goes first; still short: no snapshot. Room
  // means a fifth of the disk still free after writing it (at least 2 GB):
  // on Germany's 38 GB disk a 6 GB snapshot took the space the nightly
  // backup needed (2026-12-05). Turkey and the US keep snapshots too.
  try {
    const fsNow = () => statfsSync(SHARES);
    const free = () => {
      const fs = fsNow();
      return fs.bavail * fs.bsize;
    };
    const total = fsNow().blocks * fsNow().bsize;
    const need = statSync(src).size * 1.1 + Math.max(2 * 1024 ** 3, 0.2 * total);
    if (free() < need + (existsSync(out) ? statSync(out).size : 0)) rmSync(out, { force: true });
    if (free() < need) {
      console.log(`[archive] no catalog snapshot: ${Math.round(free() / 1024 ** 2)} MB free`);
      return;
    }
  } catch {
    return;
  }
  snapshotting = true;
  const t = Date.now();
  heavyJobs.run("catalog snapshot",
    `const { workerData: d } = process.getBuiltinModule("node:worker_threads");
     const { rmSync } = process.getBuiltinModule("node:fs");
     const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
     const { renameSync } = process.getBuiltinModule("node:fs");
     const tmp = d.out + ".tmp";
     rmSync(tmp, { force: true });
     rmSync(tmp + "-journal", { force: true });
     const db = new DatabaseSync(d.src, { readOnly: true });
     db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
     db.close();
     // A journal left by an interrupted run would be taken for this file's.
     rmSync(d.out + "-journal", { force: true });
     renameSync(tmp, d.out); // a peer downloading the old one keeps reading it
     process.getBuiltinModule("node:worker_threads").parentPort.postMessage({ ok: true });`,
    { eval: true, workerData: { src, out }, heapMb: 32, needMb: 60 },
  )
    .then(() => console.log(`[archive] catalog snapshot in ${Math.round((Date.now() - t) / 1000)} s`))
    .catch((e) => console.error("[archive] snapshot:", e.message))
    .finally(() => (snapshotting = false));
}

// Small shared records (invites, accounts, shared playlist codes, song links)
// and Explore's public playlists: on every server, synced like the catalog.
// Their outboxes are kept for good (they're small), so a server that joins
// later still gets everything.
const sharedDocs = ARCHIVE_ON ? new SharedDocs(joinPath(SHARES, "shared", "shared.db")) : null;
const smallFeeds = new Map(); // name -> { feed, db, after }
function addSmallFeed(name, db, after) {
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  const feed = new ChangeFeed({ db, outFile: joinPath(SHARES, "shared", `${name}-out.db`), origin: SYNC_ORIGIN, keepMs: Infinity });
  smallFeeds.set(name, { feed, db, after });
  return feed;
}
if (sharedDocs) {
  addSmallFeed("shared", sharedDocs.db, () => sharedDocs.changed());
  // Home moves its JSON files in once (recorded, so the mirrors get them).
  invites.useBackend(docsBackend(sharedDocs, "invites", { legacyLoad: HOME_URL ? null : () => invites.data.invites }));
}
const syncState = { last: null, at: 0 };
// A server that's down shows up once when it goes, and when it's back.
const syncErrSeen = new Map();
function logSyncErrors(name, result) {
  for (const [o, x] of Object.entries(result || {})) {
    const key = `${name}:${o}`;
    const was = syncErrSeen.get(key);
    if (x.error && was !== x.error) console.error(`[sync] ${name} from ${o}:`, x.error);
    if (!x.error && was) console.log(`[sync] ${name} from ${o}: back`);
    syncErrSeen.set(key, x.error || null);
  }
}
if (catalogFeed) {
  setInterval(() => {
    try {
      catalogFeed.flush();
    } catch (e) {
      console.error("[sync] flush:", e.message);
    }
  }, 5000).unref();
  setInterval(() => catalogFeed.prune(), 3600_000).unref();
}
if (catalog) {
  // Votes on shared lyrics, and who made a change, are kept for a limited time.
  setInterval(() => {
    try {
      catalog.lyricVotes.prune();
    } catch (e) {
      console.error("[lyrics] prune:", e.message);
    }
  }, 6 * 3600_000).unref();
}
setInterval(() => {
  for (const [name, { feed }] of smallFeeds) {
    try {
      feed.flush();
    } catch (e) {
      console.error(`[sync] ${name} flush:`, e.message);
    }
  }
}, 5000).unref();
if (smallFeeds.size && SYNC_PEERS.length) {
  let pullingSmall = false;
  const pullSmall = async () => {
    if (pullingSmall) return;
    pullingSmall = true;
    try {
      for (const [name, { feed, after }] of smallFeeds) {
        const r = await pullOnce(feed, SYNC_PEERS, { token: SERVER_TOKEN, name, onApplied: () => after?.() });
        syncState[name] = r;
        logSyncErrors(name, r);
      }
    } finally {
      pullingSmall = false;
    }
  };
  setTimeout(pullSmall, 8000).unref();
  setInterval(pullSmall, 15_000).unref();
}
if (catalogFeed && SYNC_PEERS.length) {
  // Every server with a catalog pulls the others' changes (home too: what
  // a mirror wrote while home was down comes home this way).
  let pulling = false;
  const pull = async () => {
    if (pulling) return;
    pulling = true;
    try {
      syncState.last = await pullOnce(catalogFeed, SYNC_PEERS, { token: SERVER_TOKEN, onApplied: (o, rows) => storePush?.relay(o, rows) });
      syncState.at = Date.now();
      logSyncErrors("catalog", syncState.last);
    } finally {
      pulling = false;
    }
  };
  setTimeout(pull, 5000).unref();
  setInterval(pull, 15_000).unref();
}
if (replica) {
  // Its own snapshots: another new server can start from this copy.
  setTimeout(snapshotCatalog, 20 * 60_000).unref();
  setInterval(snapshotCatalog, 6 * 3600_000).unref();
  console.log(`[sync] catalog copy on, at ${JSON.stringify(syncPositions(replica.db))}`);
}
const extLinks = catalog ? new ExtSongLinks({ catalog }) : null;
const errorReports = catalog ? new ReportStore({ file: joinPath(SHARES, "reports.jsonl") }) : null;
/** Healthy music servers for peer hand-offs, best first (home only). */
function healthyPeers() {
  if (!monitor) return [];
  return [...monitor.state.values()]
    // Iran edges are nginx in front of Germany: handing them a song loops back.
    .filter((s) => (s.role === "worker" || s.role === "home") && !s.down && s.ok && !s.raw?.edge && !isEdge(s) && s.raw?.metrics?.yt?.[0]?.ok !== false)
    .filter((s) => !s.raw?.archive?.cooling)
    .sort((a, b) => (a.ms ?? 9e9) - (b.ms ?? 9e9))
    .map((s) => ({ id: s.id, url: s.url }));
}
const BALE_ON =
  Boolean(process.env.BALE_BOT_TOKEN && process.env.BALE_STORE_CHANNEL) && process.env.BALE_BACKUP !== "0";
const baleStore = BALE_ON
  ? new BaleStore({
      botToken: process.env.BALE_BOT_TOKEN,
      channelId: process.env.BALE_STORE_CHANNEL,
      minUploadIntervalMs: Number(process.env.BALE_UPLOAD_INTERVAL_MS) || 3000,
      maxDownloadBytes: Number(process.env.BALE_MAX_DOWNLOAD_BYTES) || BALE_MAX_DOWNLOAD_BYTES,
    })
  : null;
const archive = ARCHIVE_ON
  ? new Archive({
      serverId: process.env.ARCHIVE_SERVER_ID || (HOME_URL ? "worker" : "home"),
      home: new HomeLink({ catalog, replica, homeUrl: HOME_URL, token: SERVER_TOKEN, peers: healthyPeers }),
      tg: makeTgStore(),
      bale: baleStore,
      cache: new DiskCache(joinPath(SHARES, "archive", "cache"), {
        maxBytes: (Number(process.env.ARCHIVE_CACHE_GB) || 3) * 1024 ** 3,
      }),
      dir: joinPath(SHARES, "archive"),
      token: SERVER_TOKEN,
      ytdlpBin: YTDLP_BIN,
      ffmpegBin: FFMPEG_BIN,
      ytdlpArgs: () => [...ytdlpNetArgs(), ...ytdlpCookieArgs()],
      jobsPerHour: Number(process.env.ARCHIVE_JOBS_PER_HOUR) || 50,
      parallel: Number(process.env.ARCHIVE_PARALLEL) || 1,
    })
  : null;
archive?.start();
// Listeners' own songs: home only, kept in the archive's channel.
const uploads = catalog && archive
  ? new Uploads({
      dir: joinPath(SHARES, "uploads"),
      store: { uploadAudio: (p, m) => archive.tg.uploadAudio(p, m, { primaryOnly: true }), delete: (id) => archive.tg.delete(id) },
      ffmpeg: FFMPEG_BIN,
      ffprobe: process.env.FFPROBE_PATH || "ffprobe",
    })
  : null;
/** Catalog songs that look like an upload (the reviewer checks it isn't already on MiniPlayer). */
function uploadMatches(artist, title) {
  if (!catalog || !title) return [];
  const out = new Map();
  const exact = artist ? catalog.findSongByName(artist, title) : null;
  if (exact) {
    const card = catalog.songCards([exact]).get(exact);
    if (card) out.set(exact, { videoId: exact, title: card.title, artists: card.artists, archived: card.archived, exact: true });
  }
  for (const s of smartSearch(catalog, `${artist || ""} ${title}`, 5).songs) {
    if (!out.has(s.videoId)) out.set(s.videoId, { videoId: s.videoId, title: s.title, artists: s.artists, archived: s.archived });
  }
  return [...out.values()].slice(0, 5);
}
if (baleStore) console.log(`[archive] bale secondary store on channel ${process.env.BALE_STORE_CHANNEL}`);

if (catalog) {
  // Grow the archive from what friends already listen to (opt-in sync).
  const seed = () => {
    try {
      // Everything anyone played in the last 30 days, most-shared first.
      const ids = playedIds(joinPath(SHARES, "users"), 30);
      const n = catalog.enqueue(ids, "prefetch");
      if (n) console.log(`[archive] queued ${n} songs from listening history`);
    } catch (e) {
      console.error("[archive] seed:", e.message);
    }
  };
  setTimeout(seed, 10 * 60_000).unref();
  setInterval(seed, 6 * 3600_000).unref();
  setTimeout(snapshotCatalog, 15 * 60_000).unref();
  setInterval(snapshotCatalog, 6 * 3600_000).unref();

  // Songs archived before type/quality were recorded: read their metadata
  // again (no download) and refresh the catalog and the channel caption.
  const metaOnly = async (id) => {
    const args = ["-J", "--skip-download", "--no-playlist", "--no-warnings", "-f", "bestaudio[ext=m4a]/bestaudio", ...ytdlpNetArgs(), ...ytdlpCookieArgs(), `https://www.youtube.com/watch?v=${id}`];
    const { stdout } = await runDownloader(YTDLP_BIN, args, { level: BACKGROUND, waitMs: 10 * 60_000, timeoutMs: 60_000 });
    try {
      return JSON.parse(stdout);
    } catch {
      return null;
    }
  };
  let backfilling = false;
  const backfill = async () => {
    if (backfilling || archive?.cooling() || !catalog.missingMeta) return;
    backfilling = true;
    try {
      for (const id of catalog.missingMeta(10)) {
        const j = await metaOnly(id);
        if (!j) continue;
        const info = songInfoFromYtdlp(j);
        const song = catalog.stored(id, info);
        if (song?.msgId && archive?.tg.ready) {
          await archive.tg.editCaption(song.msgId, songCaption(id, { ...info, ...song, quality: info.quality, sourceKind: info.sourceKind }), song.chan).catch((e) => console.error("[archive] caption:", e.message));
        }
        await new Promise((r) => setTimeout(r, 15_000));
      }
    } finally {
      backfilling = false;
    }
  };
  setTimeout(() => void backfill(), 3 * 60_000).unref();
  setInterval(() => void backfill(), 30 * 60_000).unref();

  // Song graph for our own recommendations: YouTube Music's "up next",
  // "you might also like" and similar artists for every archived song.
  const graph = new SongGraph({
    catalog,
    transport: async (path, body) => {
      const r = await fetch(`https://music.youtube.com/youtubei/v1/${path}?prettyPrint=false`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com" },
        body: JSON.stringify({ context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en" } }, ...body }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!r.ok) throw new Error(`ytmusic ${path}: HTTP ${r.status}`);
      return r.json();
    },
  });
  ytmTransport = graph.transport;
  // Persian artists read in full (every song page, album and single), so
  // the archive gets all their songs, not just the top ~100 (persian_deep.js).
  if (process.env.PERSIAN_DEEP !== "0") {
    const deep = new PersianDeepCrawler({ catalog, transport: graph.transport, gapMs: (Number(process.env.PERSIAN_DEEP_GAP_S) || 4) * 1000 });
    setTimeout(() => void deep.step(), 6 * 60_000).unref();
    setInterval(() => void deep.step(), 15_000).unref();
  }
  if (process.env.GRAPH !== "0") {
    setTimeout(() => void graph.tick(), 4 * 60_000).unref();
    // One song per server each tick (about 2 requests per server every
    // 10 s). Every 20 s mapped ~10k songs a day while ~9k a day were
    // archived: the ~113k waiting never shrank (2026-12-11).
    setInterval(() => void graph.tick(), (Number(process.env.GRAPH_EVERY_S) || 10) * 1000).unref();
  }

  // Every artist's YouTube Music page and songs, in rounds that never end
  // (see artist_crawl.js); about 3 days per ~33k artists.
  if (process.env.ARTIST_CRAWL !== "0") {
    let cutoff = Number(catalog.db.prepare("SELECT value FROM meta WHERE key='artist_crawl_cutoff'").get()?.value);
    if (!cutoff) {
      cutoff = Date.now();
      catalog.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('artist_crawl_cutoff',?)").run(String(cutoff));
    }
    const saveCutoff = (t) => catalog.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('artist_crawl_cutoff',?)").run(String(t));
    // Rounds: each finished round crawls the artists it found (ARTIST_CRAWL_ROUNDS=0: stop after one).
    // Every other server fetches artists too, through its InnerTube relay
    // (its own address, X-MP-Hop: no YTM_RELAY bounce). ARTIST_CRAWL_PEERS:
    // comma-separated base URLs, default the sync peers; "0" = only here.
    const crawlPeers = process.env.ARTIST_CRAWL_PEERS === "0" ? [] : (process.env.ARTIST_CRAWL_PEERS
      ? process.env.ARTIST_CRAWL_PEERS.split(",").map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean)
      // Every listed server: labels are stale since home moved (the old main
      // is still listed as "home"), so this server is skipped by its
      // /health answer instead (X-MP-Answered-By).
      : ALL_PEERS.map((p) => p.url)
    ).map((base) => ({
      id: base.replace(/^https?:\/\//, "").split("/")[0],
      base,
      transport: async (path, body) => {
        const r = await fetch(`${base}/ytm/${path}`, {
          method: "POST",
          // X-MP-Crawl: not a listener, so the page's songs aren't queued as "interest".
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SERVER_TOKEN}`, "X-MP-Hop": "1", "X-MP-Crawl": "1" },
          body: JSON.stringify({ context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en" } }, ...body }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!r.ok) throw new Error(`ytmusic ${path} via ${base}: HTTP ${r.status}`);
        return r.json();
      },
    }));
    const artistCrawler = new ArtistCrawler({
      catalog, transport: graph.transport, cutoff, peers: [],
      rounds: process.env.ARTIST_CRAWL_ROUNDS !== "0", onRound: saveCutoff,
      refreshMs: (Number(process.env.ARTIST_REFRESH_DAYS) || 30) * 86400_000,
    });
    // Once: queue the songs of artists crawled before crawl songs were queued.
    if (!catalog.db.prepare("SELECT value FROM meta WHERE key='crawl_queue_backfill'").get()) {
      let n = 0;
      for (const a of catalog.db.prepare("SELECT id, subscribers FROM artists WHERE page_ok=1").all()) {
        const ids = catalog.db.prepare("SELECT video_id FROM song_artists WHERE artist_id=? ORDER BY position, rowid").all(a.id).map((r) => r.video_id);
        n += catalog.enqueue(ids, "crawl", Date.now(), new Map(ids.map((id, i) => [id, crawlWeight(a.subscribers, i)])));
      }
      catalog.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('crawl_queue_backfill','1')").run();
      console.log(`[artists] queued ${n} songs of artists crawled earlier`);
    }
    // Once: re-fetch crawled pages, now also read for their official videos.
    if (!catalog.db.prepare("SELECT value FROM meta WHERE key='artist_videos_pass'").get()) {
      const n = catalog.db.prepare("UPDATE artists SET page_at=NULL, page_ok=NULL WHERE page_ok=1").run().changes;
      catalog.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('artist_videos_pass','1')").run();
      console.log(`[artists] re-fetching ${n} pages for their videos`);
    }
    // Peers join once we know which URL is this server itself (it answers
    // with X-MP-Answered-By = its sync origin) and that they answer.
    if (SERVER_TOKEN) {
      setTimeout(async () => {
        const lanes = [];
        for (const p of crawlPeers) {
          try {
            const r = await fetch(`${p.base}/health`, { signal: AbortSignal.timeout(10_000) });
            if (!r.ok || r.headers.get("x-mp-answered-by") === SYNC_ORIGIN) continue;
            lanes.push({ id: r.headers.get("x-mp-answered-by") || p.id, transport: p.transport });
          } catch {}
        }
        artistCrawler.addPeers(lanes);
        // The song graph uses the same servers (GRAPH_PEERS=0: only here).
        if (process.env.GRAPH_PEERS !== "0") graph.addPeers(lanes);
        console.log(`[artists] crawling through ${lanes.length + 1} servers: here${lanes.map((l) => ", " + l.id).join("")}`);
      }, 30_000).unref();
    }
    const every = (Number(process.env.ARTIST_CRAWL_EVERY_S) || 8) * 1000;
    let idle = false;
    const timer = setInterval(() => {
      artistCrawler.tick().then((more) => {
        if (more) return void (idle = false);
        if (!artistCrawler.rounds) clearInterval(timer);
        if (idle) return; // rounds: waits for new artists or stale pages
        idle = true;
        const st = catalog.artistPageStats(artistCrawler.cutoff);
        console.log(`[artists] done for now: ${st.fetched} pages, ${st.failed} failed, ${st.songs} songs known`);
      }).catch((e) => console.error("[artists]", e.message));
    }, every);
    timer.unref();
  }

  // Spotify metadata (popularity, ISRC, genres) for catalog songs, one lookup
  // per tick; needs an app's client id/secret.
  if (spotifyImportClient) {
    const spotify = new SpotifyEnricher({ catalog, client: spotifyImportClient });
    setInterval(() => {
      spotify.tick().catch((e) => console.error("[spotify]", e.message));
    }, (Number(process.env.SPOTIFY_EVERY_S) || 3) * 1000).unref();
  } else {
    console.log("[spotify] off (no SPOTIFY_CLIENT_ID/SECRET)");
  }

  // Deezer + iTunes info (ISRC, tempo, release date, genre) for catalog songs;
  // free and keyless, one lookup per tick.
  if (process.env.SONG_INFO !== "0") {
    const songInfo = new SongInfoEnricher({ catalog, deezer: new DeezerClient(), itunes: new ItunesClient() });
    setInterval(() => {
      songInfo.tick().catch((e) => console.error("[song-info]", e.message));
    }, (Number(process.env.SONG_INFO_EVERY_S) || 4) * 1000).unref();
  }

  // Last.fm: listeners, tags, similar songs and artists (needs LASTFM_API_KEY).
  if (process.env.LASTFM_API_KEY) {
    console.log("[lastfm] on");
    const lastfm = new LastfmEnricher({ catalog, client: new LastfmClient({ apiKey: process.env.LASTFM_API_KEY }) });
    setInterval(() => {
      lastfm.tick().catch((e) => console.error("[lastfm]", e.message));
    }, (Number(process.env.LASTFM_EVERY_S) || 2.5) * 1000).unref();
  } else {
    console.log("[lastfm] off (no LASTFM_API_KEY)");
  }

  // MusicBrainz + ListenBrainz: canonical ids, artist aliases, listen counts, similar songs/artists.
  // No keys; each client paces itself to one request per second.
  if (process.env.MUSICBRAINZ !== "0") {
    console.log("[musicbrainz] on");
    const mbz = new MusicBrainzEnricher({ catalog, mb: new MusicBrainzClient(), lb: new ListenBrainzClient() });
    setInterval(() => {
      mbz.tick().catch((e) => console.error("[musicbrainz]", e.message));
    }, (Number(process.env.MUSICBRAINZ_EVERY_S) || 3) * 1000).unref();
  }

  // Discogs: release year, genres, styles (needs DISCOGS_TOKEN). One request per 1.1 s.
  if (process.env.DISCOGS_TOKEN) {
    console.log("[discogs] on");
    const discogs = new DiscogsEnricher({ catalog, client: new DiscogsClient({ token: process.env.DISCOGS_TOKEN }) });
    setInterval(() => {
      discogs.tick().catch((e) => console.error("[discogs]", e.message));
    }, (Number(process.env.DISCOGS_EVERY_S) || 3) * 1000).unref();
  } else {
    console.log("[discogs] off (no DISCOGS_TOKEN)");
  }

  // Background copies into the search tables, small batches (2000 / 1000 rows) so the loop never stalls:
  // song_tags from old Last.fm / analysis rows, and the smart-search text index over tracks.
  {
    // Self-throttling: a slice slower than 100 ms (busy disk) halves the next
    // one and doubles the wait; fast slices grow back.
    const batch = (name, fn, maxRows, everyMs) => {
      let rows = Math.min(500, maxRows);
      let wait = everyMs;
      const step = () => {
        let done = false;
        try {
          const t = performance.now();
          done = fn(rows).done;
          const ms = performance.now() - t;
          if (ms > 100) { rows = Math.max(50, rows >> 1); wait = Math.min(60_000, wait * 2); }
          else if (ms < 40) { rows = Math.min(maxRows, rows * 2); wait = Math.max(everyMs, wait >> 1); }
        } catch (e) { console.error(`[${name}]`, e.message); }
        if (done) console.log(`[${name}] done`);
        else setTimeout(step, wait).unref();
      };
      setTimeout(step, everyMs).unref();
    };
    // Paused on home by default: these scans freeze the 1.9 GB box for tens
    // of seconds (Telegram bot + archive GramJS drop). Set HOME_BACKFILLS=1
    // when home has SSD/more RAM, or run them offline.
    if (process.env.HOME_BACKFILLS === "1") {
      batch("song-tags-backfill", (n) => catalog.backfillSongTags(n), 1000, 2000);
      batch("mood-retag", (n) => catalog.retagMoods(n), 500, 2000);
      batch("search-fts", (n) => catalog.ftsFill(n), 2000, 2000);
    } else {
      console.log("[backfills] paused (set HOME_BACKFILLS=1 to run)");
    }
  }

  // Grow the archive around what friends like: every song of the artists
  // they keep coming back to (hourly), and popular Persian playlists for
  // friends without much history yet (weekly). Remembered in seed-state.json.
  const seedStateFile = joinPath(SHARES, "archive", "seed-state.json");
  const seedState = (() => {
    try {
      return JSON.parse(readFileSync(seedStateFile, "utf8"));
    } catch {
      return { artists: {}, playlistsAt: 0 };
    }
  })();
  const saveSeedState = () => {
    try {
      writeFileSync(seedStateFile, JSON.stringify(seedState));
    } catch (e) {
      console.error("[archive] seed state:", e.message);
    }
  };
  const browsePlaylist = async (vlId, limit) =>
    listedSongIds(await graph.transport("browse", { browseId: vlId })).slice(0, limit);

  const seedArtists = async () => {
    try {
      // Artists with 3+ plays in two weeks, most played first.
      const rows = await catalog.topPlayedArtists(Date.now() - 14 * 864e5);
      let done = 0;
      for (const { id } of rows) {
        if (done >= 8) break; // a few artist pages per hour
        if (Date.now() - (seedState.artists[id] || 0) < 7 * 864e5) continue;
        done++;
        seedState.artists[id] = Date.now();
        const page = await graph.transport("browse", { browseId: id });
        const top = listedSongIds(page);
        let queued = catalog.enqueue(top, "interest");
        const all = artistSongsPlaylist(page);
        if (all) queued += catalog.enqueue(await browsePlaylist(all, 150), "prefetch");
        const known = catalog.db.prepare("SELECT video_id FROM song_artists WHERE artist_id=?").all(id).map((r) => r.video_id);
        queued += catalog.enqueue(known, "prefetch");
        if (queued) console.log(`[archive] queued ${queued} songs of artist ${id}`);
      }
      saveSeedState();
    } catch (e) {
      console.error("[archive] artist seed:", e.message);
    }
  };
  setTimeout(() => void seedArtists(), 15 * 60_000).unref();
  setInterval(() => void seedArtists(), 3600_000).unref();

  const PERSIAN_PLAYLIST_QUERIES = ["Persian pop hits", "Iranian top songs", "Persian rap", "Persian love songs", "Persian dance hits"];
  const seedPlaylists = async () => {
    if (Date.now() - (seedState.playlistsAt || 0) < 7 * 864e5) return;
    seedState.playlistsAt = Date.now();
    saveSeedState();
    let queued = 0;
    for (const query of PERSIAN_PLAYLIST_QUERIES) {
      try {
        // "Featured playlists" filter.
        const found = playlistIds(await graph.transport("search", { query, params: "EgeKAQQoADgBagwQDhAKEAMQBBAJEAU=" }));
        for (const vl of found.slice(0, 2)) queued += catalog.enqueue(await browsePlaylist(vl, 60), "prefetch");
      } catch (e) {
        console.error(`[archive] playlist seed "${query}":`, e.message);
      }
    }
    if (queued) console.log(`[archive] queued ${queued} songs from Persian playlists`);
  };
  setTimeout(() => void seedPlaylists(), 25 * 60_000).unref();
  setInterval(() => void seedPlaylists(), 6 * 3600_000).unref();

  // Persian music first (persian.js): daily, find the Persian artists, then
  // move their waiting songs to the front, a few hundred artists at a time.
  if (process.env.PERSIAN_FIRST !== "0") {
    const persianPass = () => {
      const t = Date.now();
      heavyJobs.run("persian artists", new URL("./persian_worker.js", import.meta.url), {
        workerData: { file: joinPath(SHARES, "catalog", "catalog.db") },
        heapMb: 256,
        needMb: 160,
      }).then(async (m) => {
        if (!m.ok) return console.error("[persian]", m.error);
        try {
          catalog.setPersianArtists(m.list);
          const why = {};
          for (const [, r] of m.list) why[r] = (why[r] || 0) + 1;
          const ids = m.list.map(([id]) => id);
          let boosted = 0, added = 0;
          for (let i = 0; i < ids.length; i += 200) {
            const r = catalog.boostPersian(ids.slice(i, i + 200));
            boosted += r.boosted;
            added += r.added;
            await new Promise((ok) => setTimeout(ok, 50)); // let requests through
          }
          console.log(`[persian] ${ids.length} artists (${Object.entries(why).map(([k, v]) => `${k} ${v}`).join(", ")}); ${boosted} waiting songs moved up, ${added} queued, in ${Math.round((Date.now() - t) / 1000)} s`);
        } catch (e) {
          console.error("[persian]", e.message);
        }
      }).catch((e) => console.error("[persian]", e.message));
    };
    // It reads the whole catalog (~9 min of heavy disk reads that slow the
    // server's own queries): daily at a quiet hour (PERSIAN_HOUR_UTC, default
    // 01:00 = 04:30 in Tehran); right after start only if no list yet.
    if (!catalog.db.prepare("SELECT 1 FROM persian_artists LIMIT 1").get()) {
      setTimeout(persianPass, (Number(process.env.PERSIAN_FIRST_DELAY_S) || 600) * 1000).unref();
    }
    const hour = Number(process.env.PERSIAN_HOUR_UTC ?? 1);
    const untilHour = () => {
      const d = new Date();
      d.setUTCHours(hour, 0, 0, 0);
      if (d <= new Date()) d.setUTCDate(d.getUTCDate() + 1);
      return d - Date.now();
    };
    const daily = () => setTimeout(() => { persianPass(); daily(); }, untilHour()).unref();
    daily();
  }
}

// Browse songs (search page before typing, song_browse.js): tiles built once
// a day on a worker thread from this server's catalog (home's, or a
// mirror's copy), kept in song-browse.json so a restart serves them at once.
const SONG_BROWSE_FILE = joinPath(SHARES, "catalog", "song-browse.json");
let songBrowse = null;
const songBrowseCache = new Map();
if (syncDb) {
  try {
    if (existsSync(SONG_BROWSE_FILE)) songBrowse = JSON.parse(readFileSync(SONG_BROWSE_FILE, "utf8"));
  } catch (e) {
    console.warn("[browse] saved tiles unreadable:", e.message);
  }
}
// The build needs ~350 MB on top of the server: home does it, mirrors take
// home's tiles.
const SONG_BROWSE_LOCAL = !HOME_URL && process.env.SONG_BROWSE !== "0" && (memoryLimitMb() ?? 4096) >= (Number(process.env.SONG_BROWSE_MIN_MB) || 512);
if (syncDb && !SONG_BROWSE_LOCAL && HOME_URL) {
  const fetchHome = async () => {
    try {
      const r = await fetch(`${HOME_URL.replace(/\/+$/, "")}/browse/songs/data`, {
        headers: { Authorization: `Bearer ${SERVER_TOKEN}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const built = await r.json();
      if (!built?.tiles || (songBrowse && built.builtAt <= songBrowse.builtAt)) return;
      songBrowse = built;
      songBrowseCache.clear();
      writeFileSync(SONG_BROWSE_FILE, JSON.stringify(built));
      console.log(`[browse] ${Object.keys(built.tiles).length} tiles from home`);
    } catch (e) {
      console.warn("[browse] from home:", e.message);
    }
  };
  setTimeout(fetchHome, 120_000).unref();
  setInterval(fetchHome, 6 * 3600_000).unref();
}
// Names for the search box while typing (suggest_names.js): home only, built
// beside the server some minutes after start and twice a day.
const suggestNames = new SuggestNames();
if (catalog && process.env.SUGGEST_NAMES !== "0") {
  let running = false;
  const build = () => {
    if (running) return;
    running = true;
    heavyJobs.run("search names", new URL("./suggest_names_worker.js", import.meta.url), {
      workerData: { file: joinPath(SHARES, "catalog", "catalog.db") },
      heapMb: Number(process.env.SUGGEST_NAMES_HEAP_MB) || 128,
      // Millions of short-lived rows: a small nursery keeps the process at
      // about 130 MB instead of 300 (800k songs).
      resourceLimits: { maxYoungGenerationSizeMb: 6 },
      needMb: 150,
    }).then((m) => {
      if (!m.ok) throw new Error(m.error);
      suggestNames.use(m.index);
      console.log(`[names] ${m.index.n} names, ${Math.round(m.index.bytes / 1024)} KB, ${Math.round(m.ms / 1000)} s`);
    }).catch((e) => {
      console.error("[names]", e.message); // the list from before stays
      if (!suggestNames.size) setTimeout(build, 3600_000).unref();
    }).finally(() => (running = false));
  };
  setTimeout(build, (Number(process.env.SUGGEST_NAMES_FIRST_DELAY_S) || 300) * 1000).unref();
  setInterval(build, 12 * 3600_000).unref();
}
if (syncDb && SONG_BROWSE_LOCAL) {
  let running = false;
  const build = () => {
    if (running) return;
    running = true;
    heavyJobs.run("browse tiles", new URL("./song_browse_worker.js", import.meta.url), {
      workerData: { file: joinPath(SHARES, "catalog", "catalog.db") },
      // Never let the build crowd the server out.
      heapMb: Number(process.env.SONG_BROWSE_HEAP_MB) || 384,
      needMb: 300,
    }).then((m) => {
      if (!m.ok) return console.error("[browse]", m.error);
      songBrowse = m.built;
      songBrowseCache.clear();
      try {
        writeFileSync(SONG_BROWSE_FILE, JSON.stringify(m.built));
      } catch (e) {
        console.warn("[browse] couldn't save:", e.message);
      }
      console.log(`[browse] ${Object.keys(m.built.tiles).length} tiles from ${m.songs} songs (load ${Math.round(m.loadMs / 1000)} s, build ${Math.round(m.buildMs / 1000)} s)`);
    }).catch((e) => console.error("[browse]", e.message)).finally(() => (running = false));
  };
  // Right after start only when there's nothing (or it's over 2 days old).
  if (!songBrowse || Date.now() - (songBrowse.builtAt || 0) > 2 * 864e5) {
    setTimeout(build, (Number(process.env.SONG_BROWSE_FIRST_DELAY_S) || 900) * 1000).unref();
  }
  // Daily at a quiet hour (02:30 UTC = 06:00 in Tehran by default).
  const hour = Number(process.env.SONG_BROWSE_HOUR_UTC ?? 2.5);
  const untilHour = () => {
    const d = new Date();
    d.setUTCHours(Math.floor(hour), Math.round((hour % 1) * 60), 0, 0);
    if (d <= new Date()) d.setUTCDate(d.getUTCDate() + 1);
    return d - Date.now();
  };
  const daily = () => setTimeout(() => { build(); daily(); }, untilHour()).unref();
  daily();
}

// "New in Persian" (fa_new.js): home builds it every 6 h on a worker (a 20 s
// catalog scan), kept in fa-new.json; mirrors ask home (kept 1 h).
const FA_NEW_FILE = joinPath(SHARES, "catalog", "fa-new.json");
let faNew = null; // { at, list }
try {
  if (existsSync(FA_NEW_FILE)) faNew = JSON.parse(readFileSync(FA_NEW_FILE, "utf8"));
} catch {}
if (catalog && !HOME_URL) {
  let running = false;
  const buildFaNew = () => {
    if (running) return;
    running = true;
    heavyJobs.run("new Persian songs", new URL("./fa_new_worker.js", import.meta.url), {
      workerData: { file: joinPath(SHARES, "catalog", "catalog.db") },
      heapMb: 192,
      needMb: 150,
    }).then((m) => {
      if (!m.ok) return console.error("[fa-new]", m.error);
      faNew = { at: Date.now(), list: m.list };
      try {
        writeFileSync(FA_NEW_FILE, JSON.stringify(faNew));
      } catch {}
      console.log(`[fa-new] ${m.list.length} new Persian songs (${Math.round(m.ms / 1000)} s)`);
    }).catch((e) => console.error("[fa-new]", e.message)).finally(() => (running = false));
  };
  if (!faNew || Date.now() - faNew.at > 6 * 3600_000) setTimeout(buildFaNew, 90_000).unref();
  setInterval(buildFaNew, 6 * 3600_000).unref();
}
// The new listener's artist board (onboarding.js): home answers; photos are
// read in the background the first time they're missing.
let artistFaces = null;
function facesOf() {
  artistFaces ??= new ArtistFaces({ file: joinPath(SHARES, "catalog", "artist-faces.json"), transport: ytmTransport });
  artistFaces.transport ??= ytmTransport;
  return artistFaces;
}
const boardCache = new Map(); // kind -> { at, body }
async function artistBoard(kind) {
  const hit = boardCache.get(kind);
  if (hit && Date.now() - hit.at < 3600_000) return hit.body;
  let body = null;
  if (HOME_URL) {
    try {
      const r = await fetch(`${HOME_URL}/onboarding/artists?kind=${kind}`, {
        headers: { Authorization: `Bearer ${SERVER_TOKEN}` },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) body = await r.json();
    } catch {}
  } else if (catalog?.db) {
    const artistFaces = facesOf();
    const { items, missing } = boardItems(catalog.db, artistFaces, kind);
    if (missing.length) {
      void artistFaces.fill(missing).then((added) => added && boardCache.delete(kind));
    }
    body = { kind, items };
    if (missing.length) {
      boardCache.set(kind, { at: Date.now() - 3600_000 + 120_000, body }); // ask again in 2 min
      return body;
    }
  }
  if (body?.items?.length) boardCache.set(kind, { at: Date.now(), body });
  return body ?? hit?.body ?? { kind, items: [] };
}

/** Mirrors: home's list, asked at most hourly. */
async function faNewList() {
  if (!HOME_URL) return faNew?.list || null;
  if (faNew && Date.now() - faNew.at < 3600_000) return faNew.list;
  try {
    const r = await fetch(`${HOME_URL}/discover/new?lang=fa&limit=80`, {
      headers: { Authorization: `Bearer ${SERVER_TOKEN}` },
      signal: AbortSignal.timeout(8000),
    });
    const j = r.ok ? await r.json() : null;
    if (j?.source === "fa_new" && Array.isArray(j.items)) {
      faNew = {
        at: Date.now(),
        list: j.items.map((i) => ({ id: String(i.id).replace(/^yt_/, ""), title: i.title, artist: i.artist, at: i.at })),
      };
    }
  } catch {}
  return faNew?.list || null;
}

/** Song cards for [ids], in order (ones the catalog doesn't know are left out). */
function browseCards(ids) {
  const cards = syncDb.songCards(ids);
  return ids.map((id) => cards.get(id)).filter((c) => c?.title);
}

// In-house recommender (home only): friends' plays + co-listening + the
// YouTube Music song graph + similar artists. No YouTube requests.
// On every server (synced); mirrors use theirs when home is down.
const accounts = sharedDocs
  ? new AccountStore({
      dir: joinPath(SHARES, "accounts"),
      dataDocs: sharedDocs,
      importData: !HOME_URL,
      // How often a username may change, and how long the old one still leads to the account.
      renameCooldownDays: Number(process.env.USERNAME_COOLDOWN_DAYS ?? 30),
      aliasDays: Number(process.env.USERNAME_ALIAS_DAYS ?? 30),
      // Short usernames are locked: only the dashboard gives them out.
      lockedTo: Number(process.env.USERNAME_LOCKED_TO ?? 6),
      backend: docsBackend(sharedDocs, "accounts", {
        legacyLoad: HOME_URL ? null : () => {
          try {
            return JSON.parse(readFileSync(joinPath(SHARES, "accounts", "accounts.json"), "utf8")).users || {};
          } catch {
            return {};
          }
        },
      }),
    })
  : null;
// Google sign-ups waiting for the admin (registration mode "approval").
const signups = accounts
  ? new SignupStore({
      accounts,
      invites,
      backend: docsBackend(sharedDocs, "signup_requests"),
      onNew: (r) => tgBot?.notifySignup(r),
      onApproved: (r) => push?.happened(`s:${r.id}`, "account"),
      dailyCap: Number(process.env.SIGNUP_DAILY_CAP) || DAILY_SIGNUP_CAP,
      maxPending: LIMITS.maxPending,
      readOnly: Boolean(HOME_URL),
      onCap: (n) => notifyTelegram(`${n} sign-up requests today. They are still taken, without a message each: see the dashboard.`),
    })
  : null;
if (tgBot && !HOME_URL) tgBot.signups = signups;
const launchCodes = accounts ? new LaunchCodes({ invites, accounts, backend: docsBackend(sharedDocs, "launch_codes"), readOnly: Boolean(HOME_URL) }) : null;
if (launchCodes && !HOME_URL) setInterval(() => launchCodes.sweep(), 60 * 60_000).unref();
if (signups && !HOME_URL) setInterval(() => signups.prune(), 60 * 60_000).unref();
// Feature switches (docs/feature-flags.md): synced, so mirrors answer the
// same; only home changes them and makes the known ones (off) once.
const featureFlags = new FeatureFlags({ docs: sharedDocs });
if (!HOME_URL) featureFlags.seed();
// The app each account last asked /account/me with ({ build, platform }).
// Rooms and uploads are checked on calls that don't say it, and a switch for
// newer builds only would count as off there. Unknown (just restarted): off.
const lastApp = new Map();
const appOf = (uid) => lastApp.get(uid) || {};
/** The plan limits [uid] is held to ({} = none): see app_channels.js. */
const limitsOf = (uid, opts = appOf(uid)) => limitsFor(uid, { ...opts, accounts, flags: featureFlags });
// Free Plus days (home only): the welcome gift and the reward for inviting.
const planGifts = accounts && !HOME_URL ? new PlanGifts({ dir: joinPath(SHARES, "pay"), accounts, invites, docs: sharedDocs }) : null;
/** Gives [uid] what is due to them now, as far as their switches are on. */
function giveGifts(uid, asker = {}) {
  const username = planGifts && uid ? accounts.usernameOf(uid) : null;
  if (!username) return;
  const on = featureFlags.evaluate({ ...asker, uid, username, group: accounts.access(uid).group });
  if (on.welcome_plus) planGifts.welcome(uid);
  if (on.invite_rewards) planGifts.reward(uid);
}
const inviteRewardsOn = (uid) => Boolean(planGifts && accounts.usernameOf(uid) && featureFlags.evaluate({ ...appOf(uid), uid, username: accounts.usernameOf(uid), group: accounts.access(uid).group }).invite_rewards);
// House cards for the app's ad slots (promos.js): synced like the switches.
const promos = new Promos({ docs: sharedDocs });
/**
 * May this caller ask for a username account without a code? Approval mode and
 * the switch "signup_queue" for them: most have no account yet, so only an
 * "everyone" switch reaches them; [build] and [platform] are what the app says.
 */
function signupQueueOn(req, { build, platform } = {}) {
  if (!signups || invites.registrationMode() !== "approval") return false;
  const uid = optionalUser(req);
  const username = uid ? accounts.usernameOf(uid) : null;
  const group = username ? accounts.access(uid).group : "everyone";
  return featureFlags.evaluate({ uid, username, group, build, platform }).signup_queue === true;
}
/** Who asks for /features: anonymous without a token, null when a bad one was answered. */
function featureCaller(req, res) {
  if (!extractBearerOrHeader(req)) return { uid: null, username: null, group: "everyone" };
  if (!requireApiToken(req, res)) return null;
  const uid = req.mpUser || null;
  return { uid, username: uid ? accounts?.usernameOf(uid) || null : null, group: uid && accounts ? accounts.access(uid).group : "everyone" };
}
if (sharedDocs) {
  const fetched = revocations.remote;
  revocations = new Revocations({ docs: sharedDocs });
  revocations.remote = fetched;
}
// Friends and profile photos, home only: Beta and Team always, others with
// the switch "friends".
const profilePhotos = accounts && !HOME_URL ? new ProfilePhotos({ dir: joinPath(SHARES, "photos") }) : null;
const photosOn = (uid) => {
  if (!profilePhotos || !uid) return false;
  const { group } = accounts.access(uid);
  return group !== "everyone" || featureFlags.onForAccount("friends", { uid, username: accounts.usernameOf(uid), group });
};
/** The same, for the app asking: older ones (see the switch) don't show it. */
const photosShown = (uid, asker) => {
  if (!photosOn(uid)) return false;
  const { group } = accounts.access(uid);
  return group !== "everyone" || featureFlags.evaluate({ ...asker, uid, username: accounts.usernameOf(uid), group }).friends === true;
};
/** Is switch [key] on for this account? (Messages, reactions, online, the new Friends pages.) */
const switchOn = (key, uid) => {
  const username = uid && accounts ? accounts.usernameOf(uid) : null;
  return Boolean(username) && featureFlags.onForAccount(key, { uid, username, group: accounts.access(uid).group });
};
/** What the red number of [uid] counts, and one word for each list behind it (Friends.marks). */
const friendNews = (uid) => ({ waiting: friends.waiting(uid), songs: friends.songs.unseen(uid), marks: friends.marks(uid) });
/** Does [work]; when it changed a list of the friends pages of [uid], an open app of theirs is asked to look. */
const tellingFriend = (uid, work) => {
  const open = uid && connect.listening(uid) && switchOn("friends_new_look", uid);
  const before = open && JSON.stringify(friends.marks(uid));
  const result = work();
  if (open && JSON.stringify(friends.marks(uid)) !== before) {
    connect.drop(uid, "friends", () => true);
    connect.push(uid, "friends", {});
  }
  return result;
};
const friends = profilePhotos
  ? new Friends({
      file: joinPath(SHARES, "friends", "friends.db"),
      accounts,
      enabled: photosOn,
      photos: (uid) => (photosOn(uid) ? profilePhotos.list(uid) : null),
      threads: (uid) => switchOn("direct_messages", uid),
      on: (key, uid) => switchOn(key, uid),
      onNews: ({ uid, kind, from }) => {
        if (kind === "request") push?.happened(uid, "friends", { from });
        else if (kind === "accepted") push?.news(uid, "friends", "accepted", from);
        else push?.changed(uid);
      },
    })
  : null;
// Friends who have the app open now: in memory only.
const presence = friends ? new Presence({ friends, look: (uid) => connect.look(uid) }) : null;
if (friends) {
  setInterval(() => presence.sweep(), 15_000).unref();
  // Messages past their days: a few at a time, once a day.
  setTimeout(() => void friends.talks.tidy(), 10 * 60_000).unref();
  setInterval(() => void friends.talks.tidy(), 24 * 3600_000).unref();
}
/** What a friend's page is made of (friend_privacy.js), as [viewer]'s app knows it: covers and the artists' pictures for the new look only. */
const friendSources = (viewer) => {
  const look = switchOn("friends_new_look", viewer);
  return {
    playlists: (uid) => !look
      ? publicPlaylists?.mine(uid) || []
      : (publicPlaylists?.shown(uid) || []).map(({ songs, ...p }) => ({ ...p, covers: songs.filter((s) => !blocks.isTrack(s)).map((s) => s.id.slice(3)) })),
    months: playHistory ? (uid, days) => Object.fromEntries(monthsOf(Date.now(), days).map((m) => [m, sharedDocs.get(HISTORY_COLL, `${uid}:${m}`)?.e || []])) : null,
    now: (uid, since) => friendsNow.of(uid, since),
    blocked: (track) => blocks.isTrack(track),
    artistId: !look ? null : (name, song) => {
      try {
        return catalog?.artistIdOfSong(name, song) ?? null;
      } catch {
        return null; // a busy catalogue: the page comes without the picture
      }
    },
  };
};
// Support chat (home only, own database): the app's threads and, with
// SUPPORT_BOT_TOKEN, the public support bot's (docs/support.md).
const support = HOME_URL
  ? null
  : new Support({ file: joinPath(SHARES, "support", "support.db"), onUserMessage: (t, m) => tgBot?.notifySupport(t, m), planOf: (uid) => accounts?.access(uid).plan.id, onReply: (uid) => push?.happened(uid, "support"), onRead: (uid) => push?.changed(uid) });
let supportBot = null;
if (support) {
  if (tgBot) tgBot.support = support;
  setInterval(() => support.prune(), 6 * 3600_000).unref();
  const token = process.env.SUPPORT_BOT_TOKEN || "";
  if (token && token === process.env.TELEGRAM_BOT_TOKEN) {
    console.error("[support] SUPPORT_BOT_TOKEN must be a different bot from the admin bot; support bot off");
  } else if (token) {
    supportBot = new SupportBot({ token, support, faqUrl: `${PUBLIC_URL}/faq` });
    support.sendToChat = (chat, text) => supportBot.send(chat, text);
    void supportBot.start();
  }
}
// Where each account is signed in (home only, never synced).
const deviceSessions = accounts && !HOME_URL
  ? new DeviceSessions({ file: joinPath(SHARES, "sessions", "sessions.db"), revocations })
  : null;
const safety = new AccountSafety({
  sessionKey: SESSION_KEY,
  legacyKey: LEGACY_USER_KEY,
  signingKey: SESSION_SIGNING_KEY,
  verifyKey: SESSION_VERIFY_KEY,
  legacyOff: LEGACY_TOKENS_OFF,
  accounts,
  invites,
  signups,
  revocations,
  devices: deviceSessions,
  dataDir: SHARES,
  isMirror: Boolean(HOME_URL),
  signedOut: (uid) => presence?.signedOut(uid),
  // uploads, publicPlaylists and playHistory are made further down.
  steps: [
    ["play history", (uid) => {
      for (const month of Object.keys(playHistory?.since(uid, 0).months || {})) sharedDocs.delete("play_history", `${uid}:${month}`);
    }],
    ["uploads", async (uid) => {
      for (const song of uploads?.list(uid).songs || []) await uploads.remove(uid, song.id);
    }],
    ["playlists", (uid) => publicPlaylists?.removeOwner(uid)],
    ["photos", (uid) => profilePhotos?.removeAll(uid)],
    ["friends", (uid) => friends?.removeAll(uid)],
    ["friends now", (uid) => friendsNow.removeAll(uid)],
    ["online", (uid) => presence?.removeAll(uid)],
    ["push", (uid) => push?.removeAll(uid)],
    ["rooms", (uid) => {
      for (const s of jamSessions.values()) forgetInRoom(s, uid);
      saveJamSoon();
    }],
    ["support", (uid) => support?.removeAll(uid)],
    ["lyric votes", (uid) => catalog?.lyricVotes.forget(uid)],
    ["usage", (uid) => {
      delete usage.data[uid];
      usage.dirty = true;
      usage.save();
    }],
  ],
});
const googleLink = new GoogleLink({
  accounts, safety, repeats, verifier: googleVerifier,
  stillIn: (session) => !isBlocked(session.uid) &&
    !((session.sid || session.legacy) && revocations.isRevoked(session, { strictLegacy: Boolean(SESSION_KEY || SESSION_SIGNING_KEY) })),
});
if (accounts && !HOME_URL) {
  setTimeout(() => void safety.finishDeletions(), 60_000).unref(); // one a restart cut off
  setInterval(() => void safety.finishDeletions(), 10 * 60_000).unref();
}
// Paid plans by card-to-card transfer (home only, own database, never
// synced to mirrors). Card and keys only from the environment; prices from
// pay_prices.json (docs/payments.md).
const PAY_PRICES_FILE = process.env.PAY_PRICES_FILE || joinPath(SHARES, "pay", "pay_prices.json");
let payPrices = loadPrices(PAY_PRICES_FILE);
const payments = accounts && !HOME_URL && process.env.PAYMENTS !== "0"
  ? new Payments({
      file: joinPath(SHARES, "pay", "payments.db"),
      receiptsDir: joinPath(SHARES, "pay-receipts"),
      accounts,
      prices: () => payPrices,
      card: { number: process.env.PAY_CARD_NUMBER, holder: process.env.PAY_CARD_HOLDER },
      approveKey: process.env.PAY_APPROVE_KEY || "",
      shopKey: process.env.PAY_SHOP_KEY || "",
      notify: {
        claim: (o) => tgBot?.notifyPayment(o, "claim"),
        paid: (o) => tgBot?.notifyPayment(o, "paid"),
        review: (text) => notifyTelegram(`💳 ${text}`),
      },
    })
  : null;
if (payments) {
  if (tgBot) tgBot.payments = payments;
  setInterval(() => {
    try {
      payments.tick();
    } catch (e) {
      console.error("[pay] tick:", e.message);
    }
  }, 60_000).unref();
  try {
    payments.settleFamilies(); // whatever ended while the server was off
  } catch (e) {
    console.error("[pay] families:", e.message);
  }
  // Prices change with the file (checked every 5 minutes; no restart needed).
  setInterval(() => (payPrices = loadPrices(PAY_PRICES_FILE)), 5 * 60_000).unref();
  console.log(`[pay] payments ${payments.on ? "on" : "off (no card: add one in the dashboard)"}; auto-approve ${process.env.PAY_APPROVE_KEY ? "on" : "off"}`);
}
// Payments off: families still end on time.
if (accounts && !HOME_URL && !payments) {
  setInterval(() => {
    try {
      accounts.settleFamilies();
    } catch (e) {
      console.error("[accounts] families:", e.message);
    }
  }, 60_000).unref();
}
// SMS / email codes, sent by the relay on the Iran server (verify_codes.js).
const verify = accounts && !HOME_URL
  ? VerifyService.fromEnv({ accounts, invites, signups, safety, isBlocked, ipPerHour: LIMITS.codeSends, codeLimiter: signupCodeLimiter, alert: notifyTelegram, log: console })
  : null;
// Explore: public playlists (home only, own small database).
// On every server (synced from home); only home answers /explore for now.
const publicPlaylists = sharedDocs ? new PublicPlaylists({ file: joinPath(SHARES, "explore", "playlists.db"), cleanTrack: (t) => cleanShareTrack(t) }) : null;
if (publicPlaylists) addSmallFeed("explore", publicPlaylists.db);
// Explore playlists from YouTube Music, Deezer and Spotify (home only;
// PLATFORM_PLAYLISTS=0 turns it off).
const platformPlaylists =
  publicPlaylists && catalog && process.env.PLATFORM_PLAYLISTS !== "0"
    ? new PlatformPlaylists({
        store: publicPlaylists,
        catalog,
        searchYtm: (q, opts) => songSearchForMatch(q, opts),
        listEntries: (u, opts) => listPlaylistEntries(u, opts),
      })
    : null;
platformPlaylists?.start();
const recommender = catalog ? new Recommender({ catalog, usersDir: joinPath(SHARES, "users"), background: true }) : null;
// The listening model is ready before the first listener asks.
if (recommender) setTimeout(() => recommender.refresh().catch((e) => console.error("[recommend] model:", e.message)), 5_000).unref();
// Recommender v2 (recommend_v2.js: our own signals first, YouTube's related
// lists second). Always made, so /admin/api/recommend/explain can compare;
// the app's routes use it only with RECOMMENDER=v2 (default v1).
const recWeights = weightsFromEnv();
const recommenderV2 = recommender
  ? new RecommenderV2({ catalog, base: recommender, weights: recWeights, ytWeight: ytWeightFromEnv() })
  : null;
const activeRecommender = chooseRecommender(recommender, recommenderV2, process.env.RECOMMENDER);
if (recommender) console.log(`[recommend] answering with ${activeRecommender === recommenderV2 ? "v2" : "v1"}`);
// v2's precomputed neighbours (rec_neighbors table, local to this server):
// on home when v2 is on (REC_BUILD=0 stops it), anywhere with REC_BUILD=1
// (to fill the table before switching). Small timed steps with pauses.
const recEnvNum = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== "" && process.env[k] != null ? Number(process.env[k]) : d);
const recBuilder =
  recommenderV2 && (process.env.REC_BUILD === "1" || (process.env.RECOMMENDER === "v2" && !HOME_URL && process.env.REC_BUILD !== "0"))
    ? new RecBuilder({
        catalog,
        seeds: () => recommenderV2.seedsToBuild(),
        weights: recWeights,
        budgetMs: recEnvNum("REC_BUILD_BUDGET_MS", 40),
        pauseMs: recEnvNum("REC_BUILD_PAUSE_MS", 1500),
        maxSongs: recEnvNum("REC_MAX_SONGS", 40_000),
        k: recEnvNum("REC_NEIGHBORS", 40),
        rebuildDays: recEnvNum("REC_REBUILD_DAYS", 7),
        startDelayMs: recEnvNum("REC_BUILD_DELAY_MS", 10 * 60_000),
      })
    : null;
if (recBuilder?.start()) console.log("[rec-build] neighbour builder scheduled");
// New songs of the artists a friend follows or plays (Home "New from your
// artists"): YouTube newest-first search, confirmed on YouTube Music.
const ytInnertube = (url, client, body) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: new URL(url).origin },
    body: JSON.stringify({ context: { client }, ...body }),
    signal: AbortSignal.timeout(20_000),
  }).then((r) => {
    if (!r.ok) throw new Error(`youtube ${r.status}`);
    return r.json();
  });
// Chord sheets: worked out from the song's audio once, kept on disk.
const chordStore = archive
  ? new ChordStore({ dir: joinPath(SHARES, "chords"), localFile: (id) => archive.localFile(id), ffmpegBin: FFMPEG_BIN })
  : null;

// Ahead of time, one song a minute while nothing else is being worked out:
// the most-played archived songs, so their chord sheets open at once.
// CHORD_AHEAD=1 turns this on. The old plays⋈songs fill froze home ~35 s.
if (chordStore && catalog && process.env.CHORD_AHEAD === "1") {
  let todo = [];
  let nextFill = 0;
  setInterval(() => {
    if (!chordStore.idle) return;
    if (!todo.length) {
      if (Date.now() < nextFill) return;
      nextFill = Date.now() + 6 * 3600_000; // all done: look again in a while
      const top = catalog.db
        .prepare(`SELECT video_id id FROM plays WHERE at>? GROUP BY video_id ORDER BY COUNT(*) DESC LIMIT 500`)
        .all(Date.now() - 30 * 864e5)
        .map((r) => r.id);
      const stored = new Set(catalog.archivedIds(top));
      todo = top
        .filter((id) => stored.has(id) && !chordStore.has(id))
        .filter((id) => {
          const s = catalog.db.prepare("SELECT duration_s FROM songs WHERE video_id=?").get(id);
          return !s || (s.duration_s ?? 0) <= 720;
        })
        .reverse();
      if (!todo.length) return;
    }
    const id = todo.pop();
    if (!chordStore.has(id)) chordStore.get(id).catch((e) => console.error("[chords] ahead", id, e.message));
  }, 60_000).unref();
}

const releases = new Releases({
  file: joinPath(SHARES, "archive", "releases-cache.json"),
  ytSearch: (query) =>
    ytInnertube("https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
      { clientName: "WEB", clientVersion: "2.20251020.01.00", hl: "en", gl: "US" }, { query, params: YT_NEWEST_PARAMS }),
  ytmSongs: (query) =>
    ytInnertube("https://music.youtube.com/youtubei/v1/search?prettyPrint=false",
      { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en" }, { query, params: decodeURIComponent(YTM_SONGS_PARAMS) }),
});

// Public song links live on home, the server behind the public domain.
const songLinks = sharedDocs
  ? new SongLinks({
      file: joinPath(SHARES, "song-links.json"),
      backend: docsBackend(sharedDocs, "song_links", {
        legacyLoad: HOME_URL ? null : () => {
          try {
            return JSON.parse(readFileSync(joinPath(SHARES, "song-links.json"), "utf8"));
          } catch {
            return {};
          }
        },
      }),
    })
  : null;
// "Play on my other device": an account's open apps, in memory on home.
const connect = new Connect();
const friendsNow = new FriendsNow({ hosts: (room, uid) => jamSessions.get(room)?.host === uid });

// Notifications for closed apps (docs/push.md): home only, behind the switch
// "push"; PUSH=0 turns it off here. Without keys no device is woken, and
// phones and running apps still ask by themselves.
const PUSH_ON = process.env.PUSH !== "0";
const PUSH_SITES = (process.env.PUSH_SITES || "https://miniplayer.ir,https://music.cloudproducts.ir").split(",").map((s) => s.trim());
const pushFlag = (who, app) => PUSH_ON && featureFlags.evaluate({ ...who, ...app }).push === true;
const NOBODY = { uid: null, username: null, group: "everyone" }; // waiting for approval: no account yet
const pushOn = (uid) => {
  if (!PUSH_ON) return false;
  if (uid.startsWith("s:")) return featureFlags.onForAccount("push", NOBODY);
  const username = isBlocked(uid) ? null : accounts.usernameOf(uid);
  return Boolean(username) && featureFlags.onForAccount("push", { uid, username, group: accounts.access(uid).group });
};
/** The sign-in a device registered with still works (or its request is still there). */
const pushStillIn = ({ uid, sid, iat }) => {
  if (uid.startsWith("s:")) return ["pending", "approved"].includes(signups.byRequest(uid.slice(2))?.status);
  const legacy = sid === OLDER_ID;
  return Boolean(accounts.usernameOf(uid)) && !revocations.isRevoked({ uid, sid, iat: iat || 0, legacy }, { strictLegacy: Boolean(SESSION_KEY || SESSION_SIGNING_KEY) });
};
/** The rooms friends asked [uid] into that they can still join. */
const pushRooms = (uid) => friendsNow.invitesOf(uid).filter(({ room }) => {
  const s = getJam(room);
  return s && s.host !== uid && !jamClosedTo(s, uid) && !(Date.now() - (s.seats?.[uid]?.at || 0) < SEAT_HOLD_MS);
});
if (accounts && !HOME_URL) {
  try {
    const sender = PushSender.fromEnv(PUSH_ON ? process.env : {}, { sub: PUSH_SITES[0], tell: notifyTelegram });
    push = new Push({
      file: joinPath(SHARES, "push", "push.db"),
      connect,
      sender,
      on: pushOn,
      stillIn: pushStillIn,
      sources: pushSources({
        accounts, friends, support, payments, signups, rooms: pushRooms, friendsOn: photosOn,
        messagesOn: (uid, app = null) => app ? featureFlags.evaluate({ ...app, uid, username: accounts.usernameOf(uid), group: accounts.access(uid).group }).direct_messages === true : switchOn("direct_messages", uid),
        supportOn: (uid) => featureFlags.onForAccount("support_chat", { uid, username: accounts.usernameOf(uid), group: accounts.access(uid).group }),
        isBlocked: (song) => blocks.isTrack(song),
        signedInSince: (uid, at) => Boolean(deviceSessions?.list(uid).some((s) => Date.parse(s.firstSeen) + 1000 > at)),
      }),
    });
    if (payments) watchPayments(payments, push, accounts);
    setInterval(() => {
      try {
        push.tick();
      } catch (e) {
        console.error("[push] tick:", e.message);
      }
    }, 60 * 60_000).unref();
    console.log(`[push] fcm ${sender.can("fcm") ? "on" : "off"}, web ${sender.can("web") ? "on" : "off"}`);
  } catch (e) {
    console.error("[push] off:", e.message);
  }
}

// Every song each account played (History), on all servers.
const playHistory = sharedDocs ? new PlayHistory(sharedDocs) : null;
const SONG_LINK_BASE = (process.env.SONG_LINK_BASE || "https://music.cloudproducts.ir").replace(/\/+$/, "");
// The app's signing certificate(s) (public), for Android App Links.
const APP_CERTS = (process.env.ANDROID_CERT_SHA256 || "bdfecdbc85796c068a5481f86f167923948023bc4f6f5041846d7571e23573cc")
  .split(",")
  .map(fingerprint)
  .filter(Boolean);
// Per-IP budget for the public song pages' audio (a play is a few ranged
// requests): 120 requests per 10 minutes.
const songLinkHits = new Map();
function songLinkAllowed(req) {
  const ip = clientIp(req);
  const now = Date.now();
  let h = songLinkHits.get(ip);
  if (!h || now - h.since > 10 * 60_000) {
    if (songLinkHits.size > 5000) songLinkHits.clear();
    songLinkHits.set(ip, (h = { since: now, n: 0 }));
  }
  return ++h.n <= 120;
}

// Archive ahead of time what we're about to suggest: each friend's picks
// and the closest neighbours of the most-played songs. Queued as low-priority
// "prefetch" jobs, so real plays always go first and the per-server hourly
// download budget (ARCHIVE_JOBS_PER_HOUR) keeps YouTube happy.
if (recommender) {
  const seedFromGraph = async () => {
    try {
      const want = new Set();
      for (const u of recommender.users()) {
        for (const x of activeRecommender.forUser(u.uid, { limit: 25 }).items) if (!x.archived) want.add(x.videoId);
      }
      const top = catalog.db
        .prepare("SELECT video_id FROM plays WHERE at > ? GROUP BY video_id ORDER BY COUNT(*) DESC LIMIT 30")
        .all(Date.now() - 30 * 864e5);
      for (const { video_id } of top) {
        for (const x of activeRecommender.similarTo(video_id, { limit: 10 })) if (!x.archived) want.add(x.videoId);
      }
      // Up next of every archived song: what autoplay picks after them. A
      // scan of every "next" edge (up to 100 s), so it runs on a worker
      // thread with its own read-only connection, not on the server's.
      const upNext = await heavyJobs.run("graph seed", new URL("./heavy_query_worker.js", import.meta.url), {
          workerData: {
            file: joinPath(SHARES, "catalog", "catalog.db"),
            sql: `SELECT r.related_id id FROM related r LEFT JOIN songs s ON s.video_id=r.related_id
              WHERE r.kind='next' AND r.rank < 5 AND s.video_id IS NULL
              GROUP BY r.related_id ORDER BY COUNT(*) DESC LIMIT 300`,
          },
          heapMb: 128,
          needMb: 80,
        })
        .then((m) => (m.ok ? m.rows : (console.error("[archive] graph seed:", m.error), [])))
        .catch((e) => (console.error("[archive] graph seed:", e.message), []));
      for (const { id } of upNext) want.add(id);
      const ids = [...want].filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 600);
      const n = catalog.enqueue(ids, "prefetch");
      if (n) console.log(`[archive] queued ${n} songs from suggestions and the song graph`);
    } catch (e) {
      console.error("[archive] graph seed:", e.message);
    }
  };
  setTimeout(seedFromGraph, 20 * 60_000).unref();
  setInterval(seedFromGraph, 3 * 3600_000).unref();
}

// --- Which video to play for a song (home only). Official audio tracks
// ("art tracks", a still image) are matched once to the song's real music
// video via YouTube Music's video search; the answer is remembered.
const YTM_VIDEOS_PARAMS = decodeURIComponent("EgWKAQIQAWoKEAMQBBAJEAoQBQ%3D%3D");
async function searchYtmVideos(query) {
  const r = await fetch("https://music.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://music.youtube.com" },
    body: JSON.stringify({ context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en" } }, query, params: YTM_VIDEOS_PARAMS }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`video search HTTP ${r.status}`);
  const rows = [];
  const text = (c) => (c?.text?.runs || []).map((x) => x.text).join("");
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (n.musicResponsiveListItemRenderer) {
      const m = n.musicResponsiveListItemRenderer;
      const cols = (m.flexColumns || []).map((c) => text(c.musicResponsiveListItemFlexColumnRenderer));
      const sub = cols.slice(1).join(" • ");
      const d = /(?:^|\D)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*$/.exec(sub);
      const durationS = d ? (d[3] ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : Number(d[1]) * 60 + Number(d[2])) : null;
      // YouTube Music's own label: OMV = official music video, UGC = user
      // upload, ATV = audio track with a still image.
      const videoType = (/MUSIC_VIDEO_TYPE_([A-Z_]+)/.exec(JSON.stringify(m.overlay || m.flexColumns || m)) || [])[1] || null;
      rows.push({ videoId: m.playlistItemData?.videoId, title: cols[0] || "", subtitle: sub, durationS, videoType });
      return;
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(await r.json());
  return rows;
}
const videoMapInflight = new Map();
const videoRest = new Rest("video search");
async function resolveVideo(id) {
  if (!catalog) return { srcId: id };
  const song = catalog.lookup(id);
  if (!song || song.sourceKind !== "ytm_track") return { srcId: id };
  const known = catalog.videoMapGet(id);
  const exclude = known?.rejected || [];
  // A miss is re-checked after a week (the video may be uploaded later).
  if (known && (known.srcId || Date.now() - known.checkedAt < 7 * 864e5)) return { srcId: known.srcId };
  if (!videoMapInflight.has(id)) {
    videoMapInflight.set(
      id,
      (async () => {
        try {
          const artist = (song.artists && song.artists.length ? song.artists : [song.artist]).filter(Boolean).join(", ");
          const rows = await searchYtmVideos(`${song.title} ${artist}`.trim());
          videoRest.answered();
          const pick = pickOfficialVideo(rows, { title: song.title, artist, artists: song.artists, durationS: song.durationS }, { exclude });
          catalog.videoMapSet(id, pick?.videoId || null, pick?.title || null);
          if (pick) console.log(`[video] ${song.title} → ${pick.videoId} (${pick.title})`);
          return { srcId: pick?.videoId || null };
        } catch (e) {
          videoRest.note(e);
          if (!videoRest.resting()) console.error("[video] match:", e.message);
          return { srcId: null };
        } finally {
          videoMapInflight.delete(id);
        }
      })(),
    );
  }
  return videoMapInflight.get(id);
}
// Match songs to their music videos ahead of time, most played first, slowly.
if (catalog) {
  let batch = [];
  let running = false;
  let done = 0;
  const step = async () => {
    if (running || videoRest.resting()) return;
    running = true;
    try {
      if (!batch.length) batch = catalog.nextVideoMatches(100);
      const id = batch.shift();
      if (!id) return;
      await resolveVideo(id);
      if (++done % 100 === 0) console.log(`[video] ahead: ${done} matched so far this run`);
    } catch (e) {
      console.error("[video] ahead:", e.message);
    } finally {
      running = false;
    }
  };
  setTimeout(() => {
    step();
    setInterval(step, (Number(process.env.VIDEO_MATCH_EVERY_S) || 20) * 1000).unref();
  }, 5 * 60_000).unref();
}
if (archive && catalog) {
  archive.home.resolveVideo = resolveVideo;
  // Matches made by an older matcher are redone lazily with the current one.
  const MATCHER = "3";
  const row = catalog.db.prepare("SELECT value FROM meta WHERE key='video_matcher'").get();
  if (row?.value !== MATCHER) {
    catalog.videoMapResetMatches();
    catalog.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('video_matcher',?)").run(MATCHER);
    console.log("[video] video matches reset for matcher v" + MATCHER);
  }
}
/** "Wrong video" from a listener: never pick that video for this song again. */
// The "Videos" list: music videos a listener can choose from for a song.
// Searches are kept a week (they're only a quick YouTube Music search).
const videoSearchCache = new SizedMap({ maxBytes: cacheBytes(0.01, 6) });
async function videoChoices(id, hint, uid) {
  const song = catalog?.lookup(id) || null;
  const info = {
    title: song?.title || hint.title || "",
    artist: (song?.artists?.length ? song.artists.join(", ") : song?.artist) || hint.artist || "",
    artists: song?.artists || null,
    durationS: song?.durationS || hint.durationS || null,
  };
  if (!info.title) return { items: [], current: null, mine: null };
  const query = `${info.title} ${info.artist}`.trim();
  let hit = videoSearchCache.get(query);
  if (!hit || Date.now() - hit.at > 7 * 864e5) {
    hit = { at: Date.now(), rows: await searchYtmVideos(query) };
    videoSearchCache.set(query, hit, JSON.stringify(hit.rows).length * 2);
  }
  const map = catalog?.videoMapGet(id);
  let items = videoCandidates(hit.rows, info, { exclude: map?.rejected || [] });
  // A song that is itself a video upload is one of the choices.
  if (song && needsVideo(song) && !items.some((x) => x.videoId === id)) {
    items.unshift({ videoId: id, title: song.title, channel: song.artist || "", durationS: song.durationS || null, kind: videoKind({ title: song.title }), score: 1 });
  }
  const current = song ? (await resolveVideo(id).catch(() => ({ srcId: null }))).srcId : null;
  const { counts, mine } = catalog ? catalog.videoVotes(id, uid) : { counts: {}, mine: null };
  // The song's default first, then the most chosen, then the best match.
  items = items
    .map((x) => ({ ...x, votes: counts[x.videoId] || 0, isDefault: x.videoId === current }))
    .sort((a, b) => b.isDefault - a.isDefault || b.votes - a.votes || b.score - a.score);
  if (items[0]) items[0].best = true;
  return { items, current, mine };
}

async function reportVideo(id) {
  if (!catalog) return { ok: false };
  catalog.videoMapReject(id);
  const r = await resolveVideo(id);
  return { ok: true, srcId: r.srcId };
}

// --- Listening sync files (shares/users/<sync id>.jsonl) and which invite
// each sync id belongs to (users/links.json), so the recommender can join a
// friend's plays on the server with their skips and likes from the app.
const syncLinksPath = () => joinPath(SHARES_DIR, "users", "links.json");
function readSyncLinks() {
  try {
    return JSON.parse(readFileSync(syncLinksPath(), "utf8"));
  } catch {
    return {};
  }
}
/**
 * The owner's devices use the master secret, not an invite: like /recommend,
 * take them to be the heaviest listener.
 */
const chart = { at: 0, items: null, making: null }; // GET /charts/weekly
let owner = { at: 0, uid: null }; // counting everybody's plays each time was slow
function ownerUid() {
  if (!owner.uid || Date.now() - owner.at > 10 * 60_000) owner = { at: Date.now(), uid: recommender?.users()[0]?.uid || null };
  return owner.uid;
}
/** [restrict]: the caller is that user, not the server secret: only their own files. */
function storeSyncLines(syncId, lines, user, { restrict = false } = {}) {
  if (!lines.length) return;
  const id = restrict ? ownedSyncId(readSyncLinks(), syncId, user) : syncId;
  mkdirSync(joinPath(SHARES_DIR, "users"), { recursive: true });
  appendFileSync(joinPath(SHARES_DIR, "users", `${id}.jsonl`), lines.join("\n") + "\n");
  if (/^[a-f0-9]{12}$/.test(user || "")) {
    const links = readSyncLinks();
    if (links[id] !== user) {
      links[id] = user;
      writeFileSync(syncLinksPath(), JSON.stringify(links));
    }
  }
}
function unlinkSyncUser(id) {
  const links = readSyncLinks();
  if (!(id in links)) return;
  delete links[id];
  writeFileSync(syncLinksPath(), JSON.stringify(links));
}

// --- Music video requests.
let videoJobs = 0;
// Videos downloaded here and still uploading: id → { path, users }. Later
// listeners play the same file instead of downloading it again.
const videoTemp = new Map();
// Videos being downloaded here: id → { progress, done: Promise<entry|null> }.
// A download runs on its own (not tied to one listener's connection), so a
// listener who waits on /video/prepare, or reconnects, doesn't start it over.
const videoDownloads = new Map();
// Failed downloads, kept a minute so /video/prepare can say so: id → message.
const videoFailures = new Map();

/** Starts (or joins) downloading video [id] here; resolves to its temp entry, or null on failure. */
function startVideoDownload(id) {
  const running = videoDownloads.get(id);
  if (running) return running;
  const home = archive.home;
  const sid = archive.serverId;
  const job = { progress: 0, done: null };
  videoJobs++;
  videoFailures.delete(id);
  job.done = (async () => {
    let v;
    try {
      v = await downloadVideo(id, {
        ytdlpBin: YTDLP_BIN,
        ffmpegBin: FFMPEG_BIN,
        ytdlpArgs: [...ytdlpNetArgs(), ...ytdlpCookieArgs()],
        tmpDir: tmpdir(),
        onProgress: (p) => (job.progress = p),
      });
    } catch (e) {
      videoJobs--;
      videoDownloads.delete(id);
      console.error(`[video] ${id} download failed (${e.kind}):`, e.message);
      videoFailures.set(id, { at: Date.now(), none: e.kind === "none" });
      if (e.kind === "busy") return null; // not tried: nothing to remember
      await Promise.resolve(home.videoFailed(id, sid, String(e.message).slice(0, 200), { none: e.kind === "none" })).catch(() => undefined);
      return null;
    }
    job.progress = 1;
    // Listeners play the temp file while it uploads; it's deleted once the
    // upload and every listener are done.
    const entry = {
      path: v.path,
      users: 1, // the upload
      release: () => {
        if (--entry.users > 0) return;
        if (videoTemp.get(id) === entry) videoTemp.delete(id);
        rmSync(v.path, { force: true });
        if (v.thumbPath) rmSync(v.thumbPath, { force: true });
      },
    };
    videoTemp.set(id, entry);
    videoDownloads.delete(id);
    (async () => {
      try {
        if (!archive.tg.ready) await archive.tg.connect();
        const r = await archive.tg.uploadVideo(v.path, {
          title: v.title,
          artist: v.artist,
          durationS: v.durationS,
          width: v.width,
          height: v.height,
          thumbPath: v.thumbPath,
          caption: videoCaption(id, v),
        });
        await home.videoStored(id, { msgId: r.msgId, size: r.size, width: v.width, height: v.height, vcodec: v.vcodec, acodec: v.acodec, durationS: v.durationS, formatId: v.formatId, server: sid });
        console.log(`[video] ${id} archived (${Math.round(r.size / 1048576)} MB)`);
      } catch (e) {
        console.error(`[video] ${id} upload failed:`, e.message);
        await Promise.resolve(home.videoFailed(id, sid, `upload: ${e.message}`.slice(0, 200), {})).catch(() => undefined);
      } finally {
        videoJobs--;
        // New listeners go to the channel (or a fresh try) from now on; ones
        // still playing the file keep it until they finish.
        if (videoTemp.get(id) === entry) videoTemp.delete(id);
        entry.release();
      }
    })();
    return entry;
  })();
  videoDownloads.set(id, job);
  return job;
}

function serveVideoTemp(req, res, entry, sid) {
  entry.users++;
  res.once("close", entry.release);
  serveFileRange(req, res, entry.path, { mime: "video/mp4", source: `youtube:${sid}:archiving` });
}

/**
 * Is video [id] ready to play here? Starts its download when nobody has
 * it. {state: ready | downloading | none | busy | failed, progress?}.
 */
async function prepareVideo(id) {
  if (videoTemp.has(id)) return { state: "ready" };
  const job = videoDownloads.get(id);
  if (job) return { state: "downloading", progress: job.progress };
  const failed = videoFailures.get(id);
  if (failed && Date.now() - failed.at < 60_000) return { state: failed.none ? "none" : "failed" };
  const c = await archive.home.videoClaim(id, archive.serverId).catch(() => null);
  if (c?.action === "stored") return { state: "ready" };
  if (c?.action === "none") return { state: "none" };
  if (c?.action === "wait") return { state: "downloading", progress: null, elsewhere: true }; // another server
  if (c?.action !== "download") return { state: "busy" };
  if (videoJobs >= 2) {
    await Promise.resolve(archive.home.videoFailed(id, archive.serverId, "busy", {})).catch(() => undefined);
    return { state: "busy" };
  }
  startVideoDownload(id);
  return { state: "downloading", progress: 0 };
}

async function handleVideo(req, res, id) {
  const home = archive.home;
  const sid = archive.serverId;
  const tmp = videoTemp.get(id);
  if (tmp) return serveVideoTemp(req, res, tmp, sid);
  const running = videoDownloads.get(id);
  if (running) {
    const entry = await running.done;
    if (req.destroyed) return;
    if (entry) return serveVideoTemp(req, res, entry, sid);
    sendJson(res, 502, { error: "video_failed" });
    return;
  }
  // Someone else is downloading it: wait (up to ~90 s) until it's stored.
  let c = await home.videoClaim(id, sid).catch(() => null);
  for (let i = 0; c?.action === "wait" && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    if (req.destroyed) return;
    c = await home.videoClaim(id, sid).catch(() => null);
  }
  if (c?.action === "stored" && c.video?.msgId) {
    try {
      if (!archive.tg.ready) await archive.tg.connect();
      await serveVideoFromTelegram(req, res, archive.tg, c.video.msgId, { size: c.video.size, source: `telegram:${sid}` });
    } catch (e) {
      console.error("[video] telegram:", e.message);
      if (!res.headersSent) sendJson(res, 502, { error: "video_unavailable" });
    }
    return;
  }
  if (c?.action !== "download") {
    sendJson(res, c?.action === "none" ? 404 : 503, { error: c?.action === "none" ? "no_video" : "video_busy" });
    return;
  }
  if (videoJobs >= 2) {
    await Promise.resolve(home.videoFailed(id, sid, "busy", {})).catch(() => undefined);
    sendJson(res, 503, { error: "video_busy" });
    return;
  }
  const entry = await startVideoDownload(id).done;
  if (req.destroyed) return;
  if (entry) return serveVideoTemp(req, res, entry, sid);
  sendJson(res, 502, { error: "video_failed" });
}

// --- Backups: copy every archived song and video into each backup channel
// (Telegram forwards server-side: no re-upload, nothing on disk). Channels
// come from TG_BACKUP_CHANNEL (comma-separated) and from the admin bot
// (forward any post from a channel to it).
const backupChannels = () => [
  ...new Set([
    ...String(process.env.TG_BACKUP_CHANNEL || "").split(",").map((x) => x.trim()).filter(Boolean),
    ...(tgBot?.state.backupChannels || []),
  ]),
];
const BACKUP_CHANNEL = process.env.TG_BACKUP_CHANNEL || "";
// TG_BACKUP_ENABLE=1 turns this on. Off by default on home: needsBackupIn
// cold scans froze the bot (~30 s) and dropped Telegram/archive.
if (catalog && archive && process.env.TG_BACKUP_ENABLE === "1") {
  let backingUp = false;
  const backupTick = async () => {
    const channels = backupChannels();
    if (backingUp || !channels.length || !archive.tg.ready) return;
    backingUp = true;
    try {
      for (const ch of channels) {
        for (const item of catalog.needsBackupIn(ch, 3)) {
          try {
            const copy = await archive.tg.forwardTo(item.msgId, ch, item.chan);
            catalog.markBackupIn(item.kind, item.videoId, ch, copy);
          } catch (e) {
            console.error(`[backup] ${ch}:`, e.message);
            break; // try this channel again next minute
          }
        }
      }
    } finally {
      backingUp = false;
    }
  };
  setTimeout(() => void backupTick(), 2 * 60_000).unref();
  setInterval(() => void backupTick(), 60_000).unref();
}

// --- Bale secondary archive: re-upload recent Telegram songs that fit the
// Bot API getFile cap (~20 MB). Off when BALE_BOT_TOKEN / channel unset.
if (catalog && archive?.bale) {
  // Bale mirror of the whole archive. It used to copy 2 songs a minute and
  // only songs from the last week (857 a day, 4% of the archive). Now one
  // song after another: the newest songs first, then the backlog oldest
  // first (a cursor, so a song that fails is passed over), the next song's
  // Telegram copy downloading while the current one uploads. The Bale store
  // spaces uploads (BALE_UPLOAD_INTERVAL_MS) and waits out Bale's 429s.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  const maxBytes = () => archive.bale.maxDownloadBytes || BALE_MAX_DOWNLOAD_BYTES;
  // One read-only query on a worker thread (own connection), so a long walk
  // never freezes the server. Fails soft: no rows, walk retried next minute.
  const workerQuery = (file, sql, args) =>
    heavyJobs.run("backlog walk", new URL("./heavy_query_worker.js", import.meta.url), { workerData: { file, sql, args }, heapMb: 64, needMb: 50 })
      .then((m) => {
        if (m.ok && m.ms > 30000) console.log(`[bale] backlog walk ${m.ms} ms (worker thread)`);
        return m.ok ? m.rows : (console.error("[bale] backlog walk:", m.error), []);
      })
      .catch((e) => (console.error("[bale] backlog walk:", e.message), []));
  let cursor = null; // backlog walk; back to the start once it reaches the end
  let baleRunning = false;
  const baleLoop = async () => {
    if (baleRunning || !archive.bale) return;
    baleRunning = true;
    const ch = archive.bale.backupChannel;
    try {
      for (;;) {
        if (!archive.bale.ready) {
          await archive.bale.connect().catch(() => undefined);
          if (!archive.bale.ready) break;
        }
        const now = Date.now();
        const resting = (x) => (baleRest.get(x.videoId) || 0) > now;
        const fresh = catalog.needsBaleBackup(ch, 4, maxBytes()).filter((x) => !resting(x)).slice(0, 2);
        const seen = new Set(fresh.map((x) => x.videoId));
        // On a worker thread: the walk can read the whole stored index (12-15 s).
        const walk = await catalog.baleBacklogAsync(ch, 8, maxBytes(), cursor, workerQuery);
        // The walk moves on past resting songs too (from the unfiltered rows).
        if (walk.length) cursor = walk[walk.length - 1].cursor;
        else cursor = null; // walked to the end: next pass rechecks what failed
        const backlog = walk.filter((x) => !seen.has(x.videoId) && !resting(x));
        if (baleRest.size > 5000) for (const [k, t] of baleRest) if (t <= now) baleRest.delete(k);
        const batch = [...fresh, ...backlog];
        if (!batch.length) {
          if (walk.length) continue; // only resting songs here: keep walking
          break;
        }
        let failed = 0;
        let next = archive.localFile(batch[0].videoId).catch(() => null);
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          const path = await next;
          next = i + 1 < batch.length ? archive.localFile(batch[i + 1].videoId).catch(() => null) : null;
          if (!path) {
            failed++;
            baleRest.set(item.videoId, Date.now() + 3600_000); // a song that failed rests an hour
            console.error(`[bale] ${item.videoId}: no local file`);
            continue;
          }
          try {
            const info = catalog.lookup(item.videoId) || {};
            if (await archive.mirrorToBale(item.videoId, path, info, item.size)) baleMirrored++;
          } catch (e) {
            failed++;
            baleRest.set(item.videoId, Date.now() + 3600_000);
            console.error(`[bale] ${item.videoId}:`, e.message);
          }
        }
        if (baleMirrored && baleMirrored % 100 === 0) console.log(`[bale] ${baleMirrored} songs mirrored since start`);
        // Everything in a batch failing (Bale or Telegram down): back off.
        if (failed >= batch.length) {
          await sleep(5 * 60_000);
          break;
        }
      }
    } finally {
      baleRunning = false;
    }
  };
  let baleMirrored = 0;
  const baleRest = new Map(); // video id -> no retry before (ms)
  setTimeout(() => void baleLoop(), 90_000).unref();
  setInterval(() => void baleLoop(), 60_000).unref();
}

let dashboardHtml = null;
function dashboardPage() {
  if (!dashboardHtml || process.env.DASHBOARD_DEV) {
    dashboardHtml = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
  }
  return dashboardHtml;
}

const dataCache = new Map();

// Archive stats come from a worker thread (see stats_worker.js), refreshed at
// most every 10 minutes; the dashboard shows the last result meanwhile.
const archiveStatsCache = new Map(); // days -> { at, data, busy }
function archiveStats(days) {
  const c = archiveStatsCache.get(days) ?? { at: 0, data: null, busy: false };
  archiveStatsCache.set(days, c);
  if (!c.busy && Date.now() - c.at > 10 * 60_000) {
    c.busy = true;
    heavyJobs.run("archive stats", new URL("./stats_worker.js", import.meta.url), {
      heapMb: 192,
      needMb: 100,
      workerData: {
        file: joinPath(SHARES, "catalog", "catalog.db"),
        days,
        channels: backupChannels(),
        bale: archive?.bale ? { channel: archive.bale.backupChannel, maxBytes: archive.bale.maxDownloadBytes || BALE_MAX_DOWNLOAD_BYTES } : null,
      },
    })
      .then((m) => {
        if (m.ok) { c.data = m.data; c.at = Date.now(); dataCache.delete(days); }
        else console.error("[stats] archive:", m.error);
      })
      .catch((e) => console.error("[stats] archive:", e.message))
      .finally(() => { c.busy = false; });
  }
  return c.data;
}

/** Everything the dashboard shows, for the last [days] days. */
/**
 * Every server's usage counts, each machine once: home is also watched as
 * "germany" and "germany-cloudflare" (same process, same startedAt), which
 * tripled every user's requests.
 */
function uniqueUsages() {
  const local = serverStats();
  const out = { home: local.usage };
  const seen = new Set([local.server.startedAt]);
  for (const s of monitor ? monitor.state.values() : []) {
    const started = s.raw?.server?.startedAt;
    if (!s.raw?.usage || s.id === "home" || (started && seen.has(started))) continue;
    if (started) seen.add(started);
    out[s.id] = s.raw.usage;
  }
  return out;
}

/** Everything known about one listener, for the dashboard's user page. */
function userActivityData(uid) {
  const invite = invites.list().find((e) => e.uid === uid) || null;
  const username = accounts?.usernameOf(uid) || null;
  const profile = username ? accounts.profile(username) : null;
  const serverPlays = [];
  if (catalog) {
    const rows = catalog.db
      .prepare(`SELECT p.at, p.video_id id, p.ctx, p.server srv, p.source src, s.title st, s.artist sa, s.duration_s sd,
          t.title tt, t.artists_json tj, t.duration_s td
        FROM plays p LEFT JOIN songs s ON s.video_id = p.video_id LEFT JOIN tracks t ON t.video_id = p.video_id
        WHERE p.uid = ? ORDER BY p.at`)
      .all(uid);
    for (const r of rows) {
      let ta = "";
      try {
        ta = (JSON.parse(r.tj || "[]") || []).map((x) => x?.name).filter(Boolean).join(", ");
      } catch {
        // no artists
      }
      serverPlays.push({ at: r.at, id: r.id, t: r.st || r.tt || "", a: r.sa || ta, d: r.sd || r.td || null, ctx: r.ctx, srv: r.srv, src: r.src });
    }
  }
  const syncEvents = [];
  const links = readSyncLinks();
  for (const [syncId, owner] of Object.entries(links)) {
    if (owner !== uid || !/^[A-Za-z0-9_-]{1,64}$/.test(syncId)) continue;
    let text = "";
    try {
      text = readFileSync(joinPath(SHARES_DIR, "users", `${syncId}.jsonl`), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        syncEvents.push(JSON.parse(line));
      } catch {
        // a torn line
      }
    }
  }
  const history = playHistory ? Object.values(playHistory.since(uid, 0).months).flat() : [];
  const merged = mergeActivity({ serverPlays, syncEvents, history });

  const usages = uniqueUsages();
  const usage = { days: {}, servers: {}, lastSeen: null, kinds: {}, hours: {} };
  // One machine can be watched under several names (home, germany,
  // germany-cloudflare): the same record, counted once.
  const seenRecs = new Set();
  for (const [server, data] of Object.entries(usages)) {
    const rec = data?.[uid];
    if (!rec) continue;
    const sig = JSON.stringify(rec.days || {});
    if (seenRecs.has(sig)) continue;
    seenRecs.add(sig);
    if (rec.lastSeen && (!usage.lastSeen || rec.lastSeen > usage.lastSeen)) usage.lastSeen = rec.lastSeen;
    for (const [d, n] of Object.entries(rec.days || {})) {
      usage.days[d] = (usage.days[d] || 0) + n;
      usage.servers[server] = (usage.servers[server] || 0) + n;
    }
    for (const [d, kinds] of Object.entries(rec.kinds || {})) {
      const out = (usage.kinds[d] ||= {});
      for (const [k, n] of Object.entries(kinds)) out[k] = (out[k] || 0) + n;
    }
    for (const [d, hours] of Object.entries(rec.hours || {})) {
      const out = (usage.hours[d] ||= new Array(24).fill(0));
      (Array.isArray(hours) ? hours : []).forEach((n, i) => (out[i] += Number(n) || 0));
    }
  }
  const lyricFixes = catalog
    ? catalog.db
        .prepare("SELECT created_at at, video_id id, title t, artist a, kind, status FROM lyric_timing WHERE uid = ? ORDER BY created_at DESC LIMIT 200")
        .all(uid)
    : [];
  const up = uploads ? uploads.list(uid).songs : [];
  return {
    uid,
    name: invite?.name || null,
    code: invite?.code || null,
    invitedAt: invite?.created || null,
    disabled: Boolean(invite?.disabled),
    username,
    accountCreatedAt: profile?.createdAt || null,
    access: username ? accounts.access(uid) : null,
    frozenTime: username ? accounts.frozenTime(uid) : null,
    lastLoginAt: profile?.lastLoginAt || null,
    usage,
    ...merged,
    sources: { server: serverPlays.length, sync: syncEvents.length, history: history.length },
    uploads: up.map((u) => ({ id: u.id, title: u.title, artist: u.artist, visibility: u.visibility, size: u.size, createdAt: u.createdAt })),
    lyricFixes,
  };
}

function dashboardData(days) {
  const hit = dataCache.get(days);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  const state = monitor ? [...monitor.state.values()] : [];
  const snaps = {};
  const usages = {};
  for (const s of state) {
    if (s.raw?.metrics) snaps[s.id] = s.raw.metrics;
    if (s.raw?.usage) usages[s.id] = s.raw.usage;
  }
  if (!snaps.home) {
    const local = serverStats();
    snaps.home = local.metrics;
    usages.home = local.usage;
  }
  const up24 = monitor?.uptime(24) || {};
  const up7 = monitor?.uptime(24 * 7) || {};
  const ytHistory = {};
  const servers = state.map((s) => {
    const yt = s.raw?.metrics?.yt || [];
    if (yt.length) ytHistory[s.id] = yt.slice(0, 60);
    return {
      id: s.id,
      label: s.label,
      url: s.url,
      role: s.role,
      up: !s.down,
      ms: s.ms,
      checkedAt: s.checkedAt,
      error: s.error,
      downSince: s.downSince,
      uptime24h: up24[s.id] ?? null,
      uptime7d: up7[s.id] ?? null,
      stats: s.raw?.server || null,
      edge: s.raw?.edge ? { role: s.raw.role, at: s.raw.at, cache: s.raw.cache, traffic: s.raw.traffic, relay: s.raw.relay, cert: s.raw.cert } : null,
      archive: s.raw?.archive || null,
      probes: s.probes || null,
      probeHistory: s.probeHistory || [],
      yt: yt[0] || null,
    };
  });
  let latest = null;
  try {
    latest = JSON.parse(readFileSync(joinPath(SHARES, "app", "latest.json"), "utf8"));
  } catch {
    // nothing published
  }
  let feedback = [];
  try {
    const dir = joinPath(SHARES, "feedback");
    feedback = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, 100)
      .map((f) => {
        try {
          const e = JSON.parse(readFileSync(joinPath(dir, f), "utf8"));
          return { file: f, at: e.at, from: e.from, text: e.text, version: e.version, platform: e.platform, hasLog: Boolean(e.log) };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    // none yet
  }
  const data = {
    generatedAt: new Date().toISOString(),
    days,
    telegram: { configured: Boolean(tgBot?.linked), bot: tgBot ? tgBot.username : null },
    servers,
    history: monitor ? monitor.history(7) : {},
    ytHistory,
    ...trafficStats(snaps, days),
    ...userStats(invites.list(), uniqueUsages(), days),
    listening: listeningStats(joinPath(SHARES, "users"), days),
    app: { latest, ...appStats(snaps, days) },
    feedback,
    alerts: monitor ? monitor.recentAlerts(200) : [],
    backup: backupStatus(),
    archive: catalog
      ? (() => {
          const a = archiveStats(days) ?? { computing: true };
          // Bale: the counts from the worker plus what the store says now.
          const bale = archive?.bale
            ? { ...(a.bale || {}), on: true, ready: Boolean(archive.bale.ready), served: archive.counters?.bale ?? 0 }
            : { on: false };
          return { ...a, bale, backupChannel: backupChannels().length > 0 };
        })()
      : null,
  };
  dataCache.set(days, { at: Date.now(), data });
  return data;
}

/** Does the request carry a server key with [scope] (server_keys.js)? */
function serverHas(req, scope) {
  return serverAuth.has(extractBearerOrHeader(req), scope);
}

/** The owner's / admin's key (MUSIC_API_TOKEN until MASTER_TOKEN_OFF=1, or a key with "admin"). */
function isMasterToken(req) {
  return serverHas(req, "admin");
}

/**
 * Whose token came along on a route that needs none (signing in), or null.
 * An old, signed-out or blocked one counts as none: it must not stop anybody
 * from signing in.
 */
function optionalUser(req) {
  const token = extractBearerOrHeader(req);
  if (!token) return null;
  const session = verifyAnyUserToken({
    sessionKey: SESSION_KEY,
    legacyKey: LEGACY_USER_KEY,
    verifyKey: SESSION_VERIFY_KEY,
    legacyOff: LEGACY_TOKENS_OFF,
    token,
  });
  if (!session || isBlocked(session.uid)) return null;
  return revocations.isRevoked(session, { strictLegacy: Boolean(SESSION_KEY || SESSION_SIGNING_KEY) }) ? null : session.uid;
}

const RENEW_PATHS = /^(?:\/extractor)?\/(account\/(me|data|history|invites)|sync\/(events|user)|connect\/(poll|send)|reports)$/;

/**
 * Check MUSIC_API_TOKEN or a MiniPlayer user token (from an invite). When
 * [optional], missing token is allowed (in-compose Meet app).
 */
function requireApiToken(req, res, { optional = false } = {}) {
  if (!serverAuth.configured) return true;
  const got = extractBearerOrHeader(req);
  // A peer server handing over a friend's request says whose it is (X-MP-User).
  const server = serverCaller(serverAuth, got, req.headers["x-mp-user"]);
  if (server) {
    if (server.mpUser) req.mpUser = server.mpUser;
    req.mpServer = server.id;
    return true;
  }
  if (optional && !got) return true;
  const session = verifyAnyUserToken({
    sessionKey: SESSION_KEY,
    legacyKey: LEGACY_USER_KEY,
    verifyKey: SESSION_VERIFY_KEY,
    legacyOff: LEGACY_TOKENS_OFF,
    token: got,
  });
  if (session) {
    const { uid } = session;
    if (isBlocked(uid)) {
      // A deleted account: the app goes back to the first screen instead of
      // showing an account that is gone.
      const deleted = !HOME_URL && accounts && invites.isRemoved(uid) && !accounts.usernameOf(uid);
      if (deleted) sendJson(res, 401, { error: "unauthorized", signedOut: true });
      else sendJson(res, 403, { error: "blocked" });
      return false;
    }
    if (revocations.isRevoked(session, { strictLegacy: Boolean(SESSION_KEY || SESSION_SIGNING_KEY) })) {
      // signedOut: the app goes back to the first screen.
      sendJson(res, 401, { error: "unauthorized", signedOut: true });
      return false;
    }
    if (!userLimiter.hit(uid)) {
      sendJson(res, 429, { error: "slow_down" });
      return false;
    }
    usage.touch(uid, new Date(), String(req.url || "").split("?")[0]);
    if (session.legacy) {
      if (legacySeen.size > 50_000) legacySeen.clear();
      legacySeen.set(uid, Date.now());
    }
    req.mpUser = uid;
    req.mpSession = session;
    if (deviceSessions) {
      try {
        const at = new URL(req.url || "/", "http://local");
        const says = /^(?:\/extractor)?\/(account\/(me|devices)|features)$/.test(at.pathname);
        deviceSessions.seen(session, says ? deviceDetails(at.searchParams) : {});
      } catch (e) {
        console.error("[devices]", e.message); // never refuses a request
      }
    }
    // Sliding renewal. Only home (a mirror may not have heard of a sign-out
    // yet) and only where no shared cache keeps the answer (the Iran front
    // caches many reads for everyone, headers included).
    if (!HOME_URL && RENEW_PATHS.test(String(req.url || "").split("?")[0])) {
      const fresh = renewedToken({ sessionKey: SESSION_KEY, signingKey: SESSION_SIGNING_KEY, session });
      if (fresh) res.setHeader("X-MP-New-Token", fresh);
    }
    return true;
  }
  sendJson(res, 401, { error: "unauthorized" });
  return false;
}


// /privacy, /terms, /refunds, /report (home only; off until LEGAL_PAGES=1 and
// the LEGAL_* values are set, see legal_pages.js).
const legalVars = HOME_URL ? null : legalConfig();
const contentReports = legalVars ? new ContentReports({ file: joinPath(SHARES, "legal", "reports.db") }) : null;
// What the operator does with a report (/admin/api/reports*, moderation.js).
const moderation = contentReports && accounts
  ? new Moderation({
      reports: contentReports, accounts, friends,
      tell: (uid, line) => support?.notice(uid, accounts.usernameOf(uid), line),
      changed: (uid) => {
        connect.look(uid);
        push?.read(uid);
      },
    })
  : null;
/** Keeps report [r] from inside the app; false: there are too many. The operator's chat is told that there is one, never what it says. */
function keepReport(r, ip) {
  if (contentReports.add(r, { ip }) === null) return false;
  if (contentReports.alert()) notifyTelegram("🚩 Something was reported. Dashboard → Reports").catch(() => {});
}

/** Hosts that need yt-dlp (page URLs, not raw media files). */
const EXTRACTOR_HOST_RE =
  /(^|\.)((youtube|music\.youtube)\.com|youtu\.be|soundcloud\.com|bandcamp\.com|vimeo\.com)$/i;

/** @type {Map<string, RoomSession>} */
const sessions = new Map();

/**
 * @typedef {object} QueueItem
 * @property {string} url
 * @property {string | null} title
 */

/**
 * @typedef {object} RoomSession
 * @property {string} roomId
 * @property {QueueItem[]} queue
 * @property {QueueItem | null} current
 * @property {'idle'|'playing'|'paused'} status
 * @property {string | null} lastError
 * @property {import('@livekit/rtc-node').Room | null} room
 * @property {import('@livekit/rtc-node').AudioSource | null} source
 * @property {import('@livekit/rtc-node').LocalAudioTrack | null} track
 * @property {import('node:child_process').ChildProcess | null} ffmpeg
 * @property {import('node:child_process').ChildProcess | null} extractor
 * @property {boolean} stopping
 * @property {number} playGeneration
 * @property {Promise<void> | null} pump
 * @property {ReturnType<typeof setTimeout> | null} emptyTimer
 */

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function isValidRoomId(value) {
  return typeof value === "string" && /^[a-z0-9]{8,40}$/.test(value);
}

/**
 * Headers for another site's answer passed on from this address (lyrics
 * hosts): never as a page here (the web app shares this address), only data.
 */
function relayedHeaders(type) {
  const t = String(type || "");
  return {
    "Content-Type": /html|javascript|ecmascript/i.test(t) ? "text/plain; charset=utf-8" : t,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
}

function isAllowedMediaUrl(value) {
  if (typeof value !== "string" || value.length < 8 || value.length > MAX_URL_LEN) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

function needsExtractor(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "");
    return EXTRACTOR_HOST_RE.test(host);
  } catch {
    return false;
  }
}

function botIdentity(roomId) {
  return `music-bot-${roomId}`;
}

function isMusicBotIdentity(identity) {
  return typeof identity === "string" && identity.startsWith("music-bot-");
}

function publicStatus(session) {
  return {
    room: session.roomId,
    status: session.status,
    current: session.current?.url ?? null,
    title: session.current?.title ?? null,
    queue: session.queue.map((item) => item.url),
    queueTitles: session.queue.map((item) => item.title),
    lastError: session.lastError,
  };
}

function idleStatus(roomId) {
  return {
    room: roomId,
    status: "idle",
    current: null,
    title: null,
    queue: [],
    queueTitles: [],
    lastError: null,
  };
}

/** Count remote humans (bots / self do not keep a room "occupied"). */
function humanParticipantCount(room) {
  if (!room) return 0;
  let count = 0;
  for (const participant of room.remoteParticipants.values()) {
    if (!isMusicBotIdentity(participant.identity)) count += 1;
  }
  return count;
}

function clearEmptyTimer(session) {
  if (session.emptyTimer) {
    clearTimeout(session.emptyTimer);
    session.emptyTimer = null;
  }
}

function scheduleLeaveIfEmpty(session) {
  clearEmptyTimer(session);
  if (!session.room?.isConnected) return;
  if (humanParticipantCount(session.room) > 0) return;

  // Don't tear down mid-track (YouTube extract can take several seconds).
  // Leave only once the bot is idle with an empty queue.
  if (
    session.status === "playing" ||
    session.status === "paused" ||
    session.queue.length > 0 ||
    session.pump
  ) {
    return;
  }

  session.emptyTimer = setTimeout(() => {
    session.emptyTimer = null;
    if (!session.room?.isConnected) return;
    if (humanParticipantCount(session.room) > 0) return;
    if (
      session.status === "playing" ||
      session.status === "paused" ||
      session.queue.length > 0 ||
      session.pump
    ) {
      return;
    }
    console.log(
      `[music-bot] leaving empty room ${session.roomId} (no human participants)`,
    );
    void disconnectSession(session);
  }, EMPTY_ROOM_GRACE_MS);
}

function bindRoomLifecycle(session, room) {
  const onPresenceChange = () => scheduleLeaveIfEmpty(session);
  room.on(RoomEvent.ParticipantConnected, onPresenceChange);
  room.on(RoomEvent.ParticipantDisconnected, onPresenceChange);
  room.on(RoomEvent.Disconnected, () => {
    clearEmptyTimer(session);
  });
  scheduleLeaveIfEmpty(session);
}

async function createBotToken(roomId) {
  const apiKey = requireEnv("LIVEKIT_API_KEY");
  const apiSecret = requireEnv("LIVEKIT_API_SECRET");
  const token = new AccessToken(apiKey, apiSecret, {
    identity: botIdentity(roomId),
    name: BOT_NAME,
    ttl: "12h",
  });
  token.addGrant({
    room: roomId,
    roomJoin: true,
    canPublish: true,
    canSubscribe: false,
    canPublishData: false,
  });
  return token.toJwt();
}

function getOrCreateSession(roomId) {
  let session = sessions.get(roomId);
  if (!session) {
    session = {
      roomId,
      queue: [],
      current: null,
      status: "idle",
      lastError: null,
      room: null,
      source: null,
      track: null,
      ffmpeg: null,
      extractor: null,
      stopping: false,
      playGeneration: 0,
      pump: null,
      emptyTimer: null,
    };
    sessions.set(roomId, session);
  }
  return session;
}

async function ensureConnected(session) {
  if (session.room?.isConnected) return;

  const livekitUrl = requireEnv("LIVEKIT_URL");
  const jwt = await createBotToken(session.roomId);
  const room = new Room();
  await room.connect(livekitUrl, jwt);
  session.room = room;
  bindRoomLifecycle(session, room);

  const source = new AudioSource(SAMPLE_RATE, CHANNELS, 4_000);
  const track = LocalAudioTrack.createAudioTrack("music", source);
  const options = new TrackPublishOptions();
  // Prefer ScreenShareAudio so clients that only wire mic/screenshare still
  // hear music; participants.ts also plays Unknown/any remote audio.
  options.source = TrackSource.SOURCE_SCREENSHARE_AUDIO;
  const local = room.localParticipant;
  if (!local) {
    await room.disconnect().catch(() => undefined);
    throw new Error("missing_local_participant");
  }
  await local.publishTrack(track, options);

  session.source = source;
  session.track = track;
}

function killChild(child) {
  if (!child) return;
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.stdin?.destroy();
    if (!child.killed) killTree(child);
  } catch {
    // ignore
  }
}

function killPlayback(session) {
  const ffmpeg = session.ffmpeg;
  const extractor = session.extractor;
  session.ffmpeg = null;
  session.extractor = null;
  killChild(ffmpeg);
  killChild(extractor);
}

async function stopPlayback(session, { clearQueue = false } = {}) {
  session.playGeneration += 1;
  session.stopping = true;
  killPlayback(session);
  try {
    session.source?.clearQueue();
  } catch {
    // ignore
  }
  const pendingPump = session.pump;
  session.current = null;
  session.status = "idle";
  if (clearQueue) session.queue = [];
  if (pendingPump) {
    await pendingPump.catch(() => undefined);
  }
  session.stopping = false;
}

async function disconnectSession(session) {
  clearEmptyTimer(session);
  await stopPlayback(session, { clearQueue: true });
  try {
    await session.track?.close();
  } catch {
    // ignore
  }
  try {
    await session.source?.close();
  } catch {
    // ignore
  }
  try {
    await session.room?.disconnect();
  } catch {
    // ignore
  }
  session.track = null;
  session.source = null;
  session.room = null;
  sessions.delete(session.roomId);
}

/**
 * Resolve a page URL (YouTube etc.) to a direct media URL + headers via yt-dlp.
 * @param {string} pageUrl
 * @returns {Promise<{ title: string | null, streamUrl: string, headers: Record<string, string> }>}
 */
function resolveExtractorStream(pageUrl) {
  return new Promise((resolve, reject) => {
    void runDownloader(YTDLP_BIN, [
      "-J",
      "-f",
      "bestaudio/best",
      "--no-playlist",
      "--no-warnings",
      ...ytdlpNetArgs(),
      ...ytdlpCookieArgs(),
      pageUrl,
    ], { timeoutMs: 45_000, timeoutError: "extractor_timeout" }).then(({ code, stdout, stderr, error }) => {
      if (error) {
        reject(error);
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            (stderr.trim().split("\n").pop() || "extractor_failed").slice(0, 200),
          ),
        );
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const streamUrl = info.url || info.requested_formats?.[0]?.url;
        if (!streamUrl || typeof streamUrl !== "string") {
          reject(new Error("no_stream_url"));
          return;
        }
        resolve({
          title: typeof info.title === "string" ? info.title : null,
          streamUrl,
          headers: info.http_headers && typeof info.http_headers === "object"
            ? info.http_headers
            : {},
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error("bad_extractor_json"));
      }
    });
  });
}

function headersToFfmpegArg(headers) {
  const lines = Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\r\n");
  return lines ? `${lines}\r\n` : "";
}

/**
 * Stream extracted audio to an HTTP client (yt-dlp stdout).
 * Used by MiniPlayer so playback is not tied to the server's googlevideo IP.
 */
/**
 * Streams a song straight from YouTube. With [keep] (the archive) it is also
 * written to the disk cache: songs the archive can't download (YouTube
 * refuses its format, "Video unavailable") still play here, and were streamed
 * again for every play, never seekable (no length). Kept, the next play comes
 * from disk with a length and byte ranges. Whole songs only.
 */
async function pipeExtractorAudio(pageUrl, req, res, userCookies = null, quality = "", keep = null) {
  if (res.destroyed) return void userCookies?.cleanup(); // left meanwhile
  const slot = downloaders.slot(PLAY);
  const left = new AbortController();
  res.once("close", () => left.abort());
  const sayBusy = () => {
    if (res.headersSent || res.destroyed) return;
    res.setHeader("Retry-After", "10");
    sendJson(res, 503, { error: "server_busy" });
  };
  try {
    // In the time a listener has (peers may have been asked before this).
    const waitMs = Math.max(1_000, req.mpUntil ? req.mpUntil - Date.now() : 30_000);
    await slot.ready({ signal: left.signal, waitMs: downloaders.canStart() ? waitMs : Math.min(waitMs, 8_000) });
  } catch {
    userCookies?.cleanup();
    return sayBusy();
  }
  const killsBefore = systemKills();
  const args = [
    "-f",
    audioFormat(quality),
    "--no-playlist",
    "--no-warnings",
    // The listener's own account when they sent one, else the server's.
    ...ytdlpNetArgs(),
    ...(userCookies ? userCookies.args : ytdlpCookieArgs()),
    "-o",
    "-",
    pageUrl,
  ];
  let child;
  try {
    child = spawn(YTDLP_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    // No memory for a new process and the like: spawn() throws, nothing runs.
    slot.release();
    userCookies?.cleanup();
    console.error("[music-bot] audio spawn error:", e.message);
    return sayBusy();
  }
  slot.uses(child);

  let stderr = "";
  let headersSent = false;
  const keepId = keep && !userCookies && !quality ? videoIdFromUrl(pageUrl) : null;
  const keepTmp = keepId && !keep.cache.has(keepId) ? keep.cache.tmpPath(keepId) : null;
  const keepFile = keepTmp ? createWriteStream(keepTmp) : null;
  let kept = Boolean(keepFile); // false: the disk refused it (full); the listener still plays
  keepFile?.on("error", (e) => {
    kept = false;
    console.error("[music-bot] keeping a song:", e.message);
  });
  if (keepFile) child.stdout?.on("data", (c) => kept && keepFile.write(c));
  const keepDone = (ok) => {
    if (!keepFile) return;
    if (!kept) return void keep.cache.discard(keepTmp);
    keepFile.end(() => {
      try {
        if (ok && statSync(keepTmp).size > 50_000) keep.cache.commit(keepTmp, keepId);
        else keep.cache.discard(keepTmp);
      } catch {
        keep.cache.discard(keepTmp);
      }
    });
  };
  const timer = setTimeout(() => {
    killChild(child);
    if (!headersSent && !res.headersSent) {
      sendJson(res, 504, { error: "extractor_timeout" });
    } else {
      res.destroy();
    }
  }, 10 * 60_000);

  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 8_000) stderr = stderr.slice(-4_000);
  });

  child.stdout?.once("data", (chunk) => {
    slot.settled();
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "Accept-Ranges": "none",
    });
    res.write(chunk);
    child.stdout.pipe(res);
  });

  child.on("error", (err) => {
    clearTimeout(timer);
    console.error("[music-bot] audio spawn error:", err);
    if (!child.pid) {
      sayBusy(); // it never started
    } else if (!headersSent && !res.headersSent) {
      sendJson(res, 502, { error: "extractor_failed" });
    } else {
      res.destroy();
    }
  });

  child.on("error", () => slot.release());
  child.on("close", () => {
    slot.release();
    userCookies?.cleanup();
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    keepDone(code === 0);
    if (!headersSent && !res.headersSent) {
      if (code !== 0 && systemKills() > killsBefore && !isClear(stderr)) {
        // It, or a program it needs, was ended for memory: the song is fine.
        sayBusy();
        return;
      }
      if (code !== 0 && keepId && req.headers["x-mp-hop"] !== "1") keep.noteNowhere(keepId, stderr.trim().split("\n").pop() || "failed", isGone(stderr));
      sendJson(res, 502, {
        error: (stderr.trim().split("\n").pop() || "extractor_failed").slice(
          0,
          200,
        ),
      });
      return;
    }
    if (code !== 0 && !res.writableEnded) {
      res.destroy();
    }
  });

  req.on("close", () => {
    clearTimeout(timer);
    killChild(child);
  });
}

const SEARCH_LIMIT_DEFAULT = 8;
const SEARCH_LIMIT_MAX = 40;
const MAX_SEARCH_QUERY_LEN = 100;

function isValidSearchQuery(value) {
  return (
    typeof value === "string" &&
    value.trim().length >= 1 &&
    value.trim().length <= MAX_SEARCH_QUERY_LEN
  );
}

const YTM_SONGS_PARAMS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";

function ytmText(column) {
  const runs =
    column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
  return runs.map((r) => r.text || "");
}

function parseDurationText(text) {
  if (!/^\d+(:\d{1,2}){1,2}$/.test(text || "")) return null;
  return text.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
}

/**
 * Official audio tracks only, via YouTube Music's "Songs" search filter.
 * Music videos carry intros/skits/edits that break synced lyrics; these are
 * the studio recordings with real artist/album/duration metadata.
 * @param {string} query
 * @param {{ limit?: number, offset?: number }} [opts]
 */
/**
 * Song search for the import / link matcher: YouTube Music's songs, else
 * plain YouTube videos. YouTube Music answers some servers with nothing (the
 * US mirror is seen as being in Iran, where it isn't offered).
 */
async function songSearchForMatch(query, opts = {}) {
  let rows = [];
  try {
    rows = await searchYouTubeMusicSongs(query, opts);
  } catch {
    // fall through to YouTube
  }
  if (rows.length) return rows;
  return searchYouTube(query, { limit: opts.limit, type: "video" });
}

async function searchYouTubeMusicSongs(query, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || SEARCH_LIMIT_DEFAULT, 1), SEARCH_LIMIT_MAX);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const r = await fetch(
    "https://music.youtube.com/youtubei/v1/search?prettyPrint=false",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://music.youtube.com",
      },
      body: JSON.stringify({
        context: {
          client: { clientName: "WEB_REMIX", clientVersion: "1.20250101.01.00", hl: "en" },
        },
        query: query.trim(),
        params: decodeURIComponent(YTM_SONGS_PARAMS),
      }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!r.ok) {
    throw Object.assign(new Error(`ytmusic_search_${r.status}`), { status: 502 });
  }
  const data = await r.json();
  const rows = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.musicResponsiveListItemRenderer) {
      rows.push(node.musicResponsiveListItemRenderer);
      return;
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(data);
  const results = [];
  for (const row of rows) {
    const id = row.playlistItemData?.videoId;
    if (!id || !/^[\w-]{11}$/.test(id)) continue;
    const title = ytmText(row.flexColumns?.[0]).join("").trim();
    // "Artist • Album • 3:38" (artist may be "A & B", album may be absent)
    const parts = ytmText(row.flexColumns?.[1])
      .join("")
      .split(" • ")
      .map((x) => x.trim())
      .filter(Boolean);
    const durationPart = parts.length ? parts[parts.length - 1] : "";
    const duration = parseDurationText(durationPart);
    const meta = duration != null ? parts.slice(0, -1) : parts;
    // YT Music prefixes the type on some layouts ("Song • Artist • …").
    if (meta[0] === "Song") meta.shift();
    results.push({
      id,
      title: title || "Unknown title",
      url: `https://www.youtube.com/watch?v=${id}`,
      duration,
      channel: meta[0] || null,
      album: meta[1] || null,
      kind: "video",
      audio: true,
      count: null,
    });
  }
  return results.slice(offset, offset + limit);
}

/**
 * YouTube search via yt-dlp (metadata only — no media download).
 * @param {string} query
 * @param {{ limit?: number, offset?: number, type?: 'video'|'playlist'|'mix' }} [opts]
 * @returns {Promise<Array<{ id: string, title: string, url: string, duration: number | null, channel: string | null, kind: string, count: number | null }>>}
 */
const SEARCH_CATALOG_AFTER_MS = 6000;

/** Our catalog's answer to [q] in /search form ([] when there's no catalog or no match). */
function catalogSearch(q, limit, offset) {
  const cat = catalog || replica;
  if (!cat) return [];
  try {
    const lim = Math.min(Math.max(Number(limit) || SEARCH_LIMIT_DEFAULT, 1), SEARCH_LIMIT_MAX);
    const off = Math.max(Number(offset) || 0, 0);
    return toSearchResults(smartSearch(cat, q, Math.min(off + lim, 100)).songs).slice(off, off + lim);
  } catch (e) {
    console.warn(`[search] catalog: ${e.message}`);
    return [];
  }
}

/** YouTube's search via [run], else the catalog's results (see searchWithFallback). */
function withCatalogFallback(run, q, limit, offset) {
  return searchWithFallback(run, () => catalogSearch(q, limit, offset), SEARCH_CATALOG_AFTER_MS, (why) =>
    console.warn(`[search] youtube ${why}: catalog answered`),
  );
}

async function searchYouTube(query, opts = {}) {
  try {
    return await searchYouTubeOnce(query, opts, true);
  } catch (e) {
    if (!proxyFailed(e?.message)) throw e;
    console.warn(`[search] proxy failed (${String(e.message).slice(0, 80)}), trying without it`);
    return searchYouTubeOnce(query, opts, false);
  }
}

function searchYouTubeOnce(query, opts = {}, proxy = true) {
  const trimmed = query.trim();
  const type = opts.type === "playlist" || opts.type === "mix" ? opts.type : "video";
  const limit = Math.min(
    Math.max(Number(opts.limit) || SEARCH_LIMIT_DEFAULT, 1),
    SEARCH_LIMIT_MAX,
  );
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const fetchCount = Math.min(offset + limit, SEARCH_LIMIT_MAX);

  /** @type {string[]} */
  let ytdlpArgs;
  if (type === "playlist" || type === "mix") {
    // YouTube web results filtered to Playlists (sp=EgIQAw%3D%3D).
    const resultsUrl =
      "https://www.youtube.com/results?search_query=" +
      encodeURIComponent(trimmed) +
      "&sp=EgIQAw%3D%3D";
    ytdlpArgs = [
      resultsUrl,
      "--flat-playlist",
      "-J",
      "--no-warnings",
      "--no-download",
      `--playlist-end=${fetchCount}`,
      ...ytdlpNetArgs({ proxy }),
        ...ytdlpCookieArgs(),
    ];
  } else {
    ytdlpArgs = [
      `ytsearch${fetchCount}:${trimmed}`,
      "--flat-playlist",
      "-J",
      "--no-warnings",
      "--no-download",
      ...ytdlpNetArgs({ proxy }),
        ...ytdlpCookieArgs(),
    ];
  }

  return new Promise((resolve, reject) => {
    void runDownloader(YTDLP_BIN, ytdlpArgs, { timeoutMs: 35_000, timeoutError: "search_timeout" }).then(({ code, stdout, stderr, error }) => {
      if (error) {
        reject(error);
        return;
      }
      if (code !== 0) {
        reject(
          Object.assign(
            new Error(
              (stderr.trim().split("\n").pop() || "search_failed").slice(0, 200),
            ),
            { status: 502 },
          ),
        );
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const entries = Array.isArray(info.entries) ? info.entries : [];
        const results = [];
        for (const entry of entries) {
          if (!entry || typeof entry !== "object") continue;
          const id =
            typeof entry.id === "string" && entry.id
              ? entry.id
              : typeof entry.url === "string" && /^[\w-]{6,}$/.test(entry.url)
                ? entry.url
                : null;
          if (!id) continue;

          const isPlaylistEntry =
            entry._type === "playlist" ||
            entry.ie_key === "YoutubeTab" ||
            /^PL|^RD|^OL|^UU|^LL|^WL/i.test(id) ||
            (typeof entry.url === "string" && entry.url.includes("list="));

          if (type === "video" && isPlaylistEntry) continue;

          let kind = "video";
          if (isPlaylistEntry || type === "playlist" || type === "mix") {
            kind = /^RD/i.test(id) || /\bmix\b/i.test(String(entry.title || ""))
              ? "mix"
              : "playlist";
          }

          if (type === "mix" && kind !== "mix") continue;
          if (type === "playlist" && kind === "mix") {
            // Still allow mixes in playlist search — user asked for both.
          }

          const title =
            typeof entry.title === "string" && entry.title.trim()
              ? entry.title.trim()
              : id;
          const channel =
            (typeof entry.channel === "string" && entry.channel) ||
            (typeof entry.uploader === "string" && entry.uploader) ||
            null;
          const duration =
            typeof entry.duration === "number" && Number.isFinite(entry.duration)
              ? Math.round(entry.duration)
              : null;
          const count =
            typeof entry.playlist_count === "number"
              ? entry.playlist_count
              : typeof entry.n_entries === "number"
                ? entry.n_entries
                : null;

          let pageUrl;
          if (kind === "video") {
            pageUrl = `https://www.youtube.com/watch?v=${id}`;
          } else if (/^RD/i.test(id)) {
            pageUrl = `https://www.youtube.com/watch?v=${id.slice(2)}&list=${id}`;
            // RD mixes need a seed video; if id is only RD..., use playlist URL.
            if (id.length <= 4) {
              pageUrl = `https://www.youtube.com/playlist?list=${id}`;
            } else if (!/^RD[A-Za-z0-9_-]{11}/.test(id) && id.startsWith("RD")) {
              pageUrl = `https://www.youtube.com/playlist?list=${id}`;
            } else if (/^RD[A-Za-z0-9_-]{11}/.test(id)) {
              const seed = id.slice(2, 13);
              pageUrl = `https://www.youtube.com/watch?v=${seed}&list=${id}`;
            } else {
              pageUrl = `https://www.youtube.com/playlist?list=${id}`;
            }
          } else {
            pageUrl =
              typeof entry.url === "string" && entry.url.startsWith("http")
                ? entry.url
                : `https://www.youtube.com/playlist?list=${id}`;
          }

          results.push({
            id,
            title: title.slice(0, 120),
            url: pageUrl,
            duration,
            channel: channel ? channel.slice(0, 64) : null,
            kind,
            count,
          });
        }
        resolve(results.slice(offset, offset + limit));
      } catch (err) {
        reject(err instanceof Error ? err : new Error("bad_search_json"));
      }
    });
  });
}

/** In-memory metadata cache (url → { at, data }). Avoids re-running yt-dlp on song click. */
const META_CACHE_TTL_MS = 30 * 60 * 1000;
const META_CACHE_MAX = 200;
/** @type {Map<string, { at: number, data: object }>} */
const metaCache = new Map();

/**
 * Full metadata for one watch/playlist URL (lazy — called when user opens a song).
 * @param {string} pageUrl
 */
function fetchVideoMeta(pageUrl) {
  const key = pageUrl.trim();
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < META_CACHE_TTL_MS) {
    return Promise.resolve(hit.data);
  }

  return new Promise((resolve, reject) => {
    void runDownloader(YTDLP_BIN, [
      key,
      "-J",
      "--no-warnings",
      "--no-download",
      "--no-playlist",
      "--skip-download",
      ...ytdlpNetArgs(),
      ...ytdlpCookieArgs(),
    ], { timeoutMs: 25_000, timeoutError: "meta_timeout" }).then(({ code, stdout, stderr, error }) => {
      if (error) {
        reject(error);
        return;
      }
      if (code !== 0) {
        reject(
          Object.assign(
            new Error(
              (stderr.trim().split("\n").pop() || "meta_failed").slice(0, 200),
            ),
            { status: 502 },
          ),
        );
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const id =
          typeof info.id === "string" && info.id
            ? info.id
            : null;
        let thumb = null;
        if (typeof info.thumbnail === "string" && info.thumbnail) {
          thumb = info.thumbnail;
        } else if (Array.isArray(info.thumbnails) && info.thumbnails.length) {
          const last = info.thumbnails[info.thumbnails.length - 1];
          if (last && typeof last.url === "string") thumb = last.url;
        }
        if (!thumb && id && id.length >= 11) {
          thumb = `https://i.ytimg.com/vi/${id.slice(0, 11)}/hqdefault.jpg`;
        }
        const data = {
          id,
          title:
            typeof info.title === "string" && info.title.trim()
              ? info.title.trim().slice(0, 200)
              : null,
          channel:
            (typeof info.channel === "string" && info.channel) ||
            (typeof info.uploader === "string" && info.uploader) ||
            null,
          duration:
            typeof info.duration === "number" && Number.isFinite(info.duration)
              ? Math.round(info.duration)
              : null,
          thumbnail: thumb,
          description:
            typeof info.description === "string" && info.description.trim()
              ? info.description.trim().slice(0, 500)
              : null,
          url:
            typeof info.webpage_url === "string"
              ? info.webpage_url
              : key,
        };
        if (metaCache.size >= META_CACHE_MAX) {
          const oldest = metaCache.keys().next().value;
          if (oldest) metaCache.delete(oldest);
        }
        metaCache.set(key, { at: Date.now(), data });
        resolve(data);
      } catch (err) {
        reject(err instanceof Error ? err : new Error("bad_meta_json"));
      }
    });
  });
}

/**
 * Expand a playlist / mix URL to track entries.
 * @param {string} pageUrl
 * @param {{ limit?: number }} [opts]
 */
function listPlaylistEntries(pageUrl, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 500);
  return new Promise((resolve, reject) => {
    void runDownloader(YTDLP_BIN, [
      pageUrl,
      "--flat-playlist",
      "-J",
      "--no-warnings",
      "--no-download",
      "--yes-playlist",
      `--playlist-end=${limit}`,
      ...ytdlpNetArgs(),
      ...ytdlpCookieArgs(),
    ], { timeoutMs: 45_000, timeoutError: "playlist_timeout" }).then(({ code, stdout, stderr, error }) => {
      if (error) {
        reject(error);
        return;
      }
      if (code !== 0) {
        reject(
          Object.assign(
            new Error(
              (stderr.trim().split("\n").pop() || "playlist_failed").slice(
                0,
                200,
              ),
            ),
            { status: 502 },
          ),
        );
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const entries = Array.isArray(info.entries) ? info.entries : [];
        const results = [];
        for (const entry of entries) {
          if (!entry || typeof entry !== "object") continue;
          const id =
            typeof entry.id === "string" && entry.id
              ? entry.id
              : typeof entry.url === "string" && /^[\w-]{11}$/.test(entry.url)
                ? entry.url
                : null;
          if (!id || id.length < 10) continue;
          const title =
            typeof entry.title === "string" && entry.title.trim()
              ? entry.title.trim()
              : id;
          const channel =
            (typeof entry.channel === "string" && entry.channel) ||
            (typeof entry.uploader === "string" && entry.uploader) ||
            null;
          const duration =
            typeof entry.duration === "number" && Number.isFinite(entry.duration)
              ? Math.round(entry.duration)
              : null;
          results.push({
            id,
            title: title.slice(0, 120),
            url: `https://www.youtube.com/watch?v=${id}`,
            duration,
            channel: channel ? channel.slice(0, 64) : null,
            kind: "video",
            count: null,
          });
          if (results.length >= limit) break;
        }
        resolve({
          title: typeof info.title === "string" ? info.title : null,
          results,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error("bad_playlist_json"));
      }
    });
  });
}

/**
 * Start ffmpeg to produce s16le PCM on ffmpeg.stdout.
 * @param {string} inputUrl
 * @param {Record<string, string>} [headers]
 */
function spawnFfmpeg(inputUrl, headers = {}) {
  const ffmpegArgs = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-thread_queue_size",
    "512",
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "5",
  ];

  const headerArg = headersToFfmpegArg(headers);
  if (headerArg) {
    ffmpegArgs.push("-headers", headerArg);
  } else {
    ffmpegArgs.push(
      "-user_agent",
      "Mozilla/5.0 (compatible; MeetMusicBot/1.0)",
    );
  }

  ffmpegArgs.push(
    "-i",
    inputUrl,
    "-vn",
    "-ac",
    String(CHANNELS),
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "s16le",
    "-acodec",
    "pcm_s16le",
    "pipe:1",
  );

  return spawn(FFMPEG_BIN, ffmpegArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function pumpPcm(session) {
  const child = session.ffmpeg;
  const source = session.source;
  if (!child?.stdout || !source) return;

  /** @type {Buffer[]} */
  const chunks = [];
  let buffered = 0;
  let ended = false;
  let sawData = false;
  /** @type {((value?: unknown) => void) | null} */
  let wake = null;

  const notify = () => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve();
    }
  };

  const waitForData = () =>
    new Promise((resolve) => {
      if (buffered >= FRAME_BYTES || ended) {
        resolve();
        return;
      }
      wake = resolve;
    });

  const MAX_BUFFER = SAMPLE_RATE * CHANNELS * 2 * 3; // ~3s of PCM
  const onData = (chunk) => {
    sawData = true;
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered >= MAX_BUFFER) {
      child.stdout.pause();
    }
    notify();
  };
  const onEnd = () => {
    ended = true;
    notify();
  };
  const onError = (err) => {
    console.error(`[music-bot] ffmpeg stdout error (${session.roomId}):`, err);
    ended = true;
    notify();
  };

  child.stdout.on("data", onData);
  child.stdout.on("end", onEnd);
  child.stdout.on("error", onError);
  child.on("close", (code, signal) => {
    console.log(
      `[music-bot] ffmpeg closed (${session.roomId}) code=${code} signal=${signal}`,
    );
    ended = true;
    notify();
  });

  const takeFrame = () => {
    while (chunks.length && chunks[0].length === 0) chunks.shift();
    if (buffered < FRAME_BYTES) return null;

    const out = Buffer.allocUnsafe(FRAME_BYTES);
    let offset = 0;
    while (offset < FRAME_BYTES) {
      const head = chunks[0];
      const need = FRAME_BYTES - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        buffered -= head.length;
        chunks.shift();
      } else {
        head.copy(out, offset, 0, need);
        chunks[0] = head.subarray(need);
        offset += need;
        buffered -= need;
      }
    }
    return out;
  };

  try {
    while (!session.stopping && session.ffmpeg === child) {
      if (session.status === "paused") {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }

      let frameBuf = takeFrame();
      if (!frameBuf) {
        if (ended) break;
        await waitForData();
        continue;
      }

      const samples = new Int16Array(FRAME_SAMPLES * CHANNELS);
      samples.set(
        new Int16Array(frameBuf.buffer, frameBuf.byteOffset, FRAME_SAMPLES * CHANNELS),
      );

      await source.captureFrame(
        new AudioFrame(samples, SAMPLE_RATE, CHANNELS, FRAME_SAMPLES),
      );
      if (buffered < MAX_BUFFER / 2 && child.stdout.isPaused()) {
        child.stdout.resume();
      }
    }

    if (!sawData && !session.stopping) {
      throw new Error("no_audio");
    }
  } catch (error) {
    if (!session.stopping) {
      console.error(`[music-bot] pump error (${session.roomId}):`, error);
      session.lastError =
        error instanceof Error ? error.message : "playback_error";
    }
  } finally {
    child.stdout.off("data", onData);
    child.stdout.off("end", onEnd);
    child.stdout.off("error", onError);
    killPlayback(session);
  }
}

async function playNext(session) {
  if (session.status === "playing" || session.status === "paused") return;
  if (session.queue.length === 0) {
    session.current = null;
    session.status = "idle";
    scheduleLeaveIfEmpty(session);
    return;
  }

  const item = session.queue.shift();
  session.current = item;
  session.status = "playing";
  session.stopping = false;
  session.lastError = null;
  const generation = ++session.playGeneration;

  try {
    await ensureConnected(session);
  } catch (error) {
    console.error(`[music-bot] connect failed (${session.roomId}):`, error);
    session.current = null;
    session.status = "idle";
    session.lastError = "connect_failed";
    scheduleLeaveIfEmpty(session);
    return;
  }

  /** @type {string} */
  let inputUrl = item.url;
  /** @type {Record<string, string>} */
  let headers = {};

  if (needsExtractor(item.url)) {
    try {
      const resolved = await resolveExtractorStream(item.url);
      inputUrl = resolved.streamUrl;
      headers = resolved.headers;
      if (resolved.title) {
        session.current = { ...item, title: resolved.title };
      }
    } catch (error) {
      console.error(`[music-bot] extract failed (${session.roomId}):`, error);
      session.lastError = "extract_failed";
      session.current = null;
      session.status = "idle";
      await playNext(session);
      return;
    }
  }

  if (generation !== session.playGeneration || session.stopping) return;

  const ffmpeg = spawnFfmpeg(inputUrl, headers);
  session.ffmpeg = ffmpeg;
  session.extractor = null;

  let ffmpegError = "";
  ffmpeg.stderr?.on("data", (buf) => {
    const text = buf.toString().trim();
    if (text) {
      ffmpegError = text;
      console.error(`[ffmpeg ${session.roomId}] ${text}`);
    }
  });
  ffmpeg.on("error", (err) => {
    console.error(`[ffmpeg ${session.roomId}] spawn error:`, err);
    session.lastError = "ffmpeg_missing";
  });

  session.pump = pumpPcm(session).finally(async () => {
    session.pump = null;
    if (generation !== session.playGeneration) return;

    if (session.lastError === "no_audio" || ffmpegError) {
      session.lastError = session.lastError || "playback_failed";
      console.error(
        `[music-bot] track failed (${session.roomId}): ${item.url} — ${session.lastError}`,
      );
    }

    session.current = null;
    session.status = "idle";
    await playNext(session);
  });
}

async function handleEnqueue(session, url) {
  if (session.queue.length >= MAX_QUEUE) {
    const err = new Error("queue_full");
    err.status = 400;
    throw err;
  }
  session.queue.push({ url, title: null });
  session.lastError = null;
  if (session.status === "idle") {
    void playNext(session);
  }
  return publicStatus(session);
}

async function handlePause(session) {
  if (session.status !== "playing") return publicStatus(session);
  session.status = "paused";
  return publicStatus(session);
}

async function handleResume(session) {
  if (session.status !== "paused") return publicStatus(session);
  session.status = "playing";
  return publicStatus(session);
}

async function handleSkip(session) {
  await stopPlayback(session);
  await playNext(session);
  return publicStatus(session);
}

async function handleStop(session) {
  // Fully leave so LiveKit can idle-close the room; stop must not keep a
  // ghost bot participant around after everyone else left.
  await disconnectSession(session);
  return idleStatus(session.roomId);
}

// --- Shared playlists (MiniPlayer): code → {name, tracks} --------------
const SHARES_DIR = process.env.SHARES_DIR || "/shares";
const SHARES_FILE = joinPath(SHARES_DIR, "shares.json");
const SHARES_MAX = 5000;
/** @type {Map<string, {name: string, tracks: object[], at: number}>} */
const shares = new Map();
try {
  for (const [k, v] of Object.entries(JSON.parse(readFileSync(SHARES_FILE, "utf8")))) {
    shares.set(k, v);
  }
} catch {
  // first run / no volume
}
// Shared on every server through the synced store (see sharedDocs below).
let sharesBackend = null;
function useSharesBackend(backend) {
  sharesBackend = backend;
  const load = () => {
    shares.clear();
    for (const [k, v] of Object.entries(backend.load())) shares.set(k, v);
  };
  load();
  backend.onChange(load);
}
let sharesSaveTimer = null;
function saveSharesSoon() {
  clearTimeout(sharesSaveTimer);
  sharesSaveTimer = setTimeout(() => {
    try {
      sharesBackend?.save(Object.fromEntries(shares));
      mkdirSync(SHARES_DIR, { recursive: true });
      writeFileSync(SHARES_FILE, JSON.stringify(Object.fromEntries(shares)));
    } catch (e) {
      console.error("[shares] save failed", e?.message);
    }
  }, 1000);
}
if (sharedDocs) {
  useSharesBackend(docsBackend(sharedDocs, "shares", { legacyLoad: HOME_URL ? null : () => Object.fromEntries(shares) }));
}
function shareCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = "";
    for (let i = 0; i < 6; i++) code += alphabet[randomInt(alphabet.length)];
  } while (shares.has(code));
  return code;
}
function cleanShareTrack(t) {
  if (!t || typeof t !== "object") return null;
  const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const id = str(t.id, 80);
  const u = str(t.u, 300);
  if (!id || !u || !isAllowedMediaUrl(u)) return null;
  return {
    id,
    t: str(t.t, 200) || "Unknown title",
    a: str(t.a, 120),
    u,
    art: str(t.art, 500).startsWith("http") ? str(t.art, 500) : undefined,
    d: Number.isFinite(t.d) ? Math.max(0, Math.round(t.d)) : undefined,
  };
}

/** Body as JSON; accepts `Content-Encoding: gzip` (small over lossy links). */
function readJsonMaybeGzip(req, limit) {
  if (req.mpBody) return Promise.resolve().then(() => parseBodyBuffer(req, req.mpBody, limit, { gzip: true }));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("body_too_large"), { status: 400 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        let buf = Buffer.concat(chunks);
        if ((req.headers["content-encoding"] || "").includes("gzip")) {
          buf = gunzipSync(buf, { maxOutputLength: 1_000_000 });
        }
        resolve(buf.length ? JSON.parse(buf.toString("utf8")) : {});
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/** A request body home didn't take (see proxyToHome's fallback), read here. */
function parseBodyBuffer(req, buf, limit, { gzip = false } = {}) {
  if (buf.length > limit) throw Object.assign(new Error("body_too_large"), { status: 400 });
  try {
    if (gzip && (req.headers["content-encoding"] || "").includes("gzip")) buf = gunzipSync(buf, { maxOutputLength: 1_000_000 });
    return buf.length ? JSON.parse(buf.toString("utf8")) : {};
  } catch {
    throw Object.assign(new Error("invalid_json"), { status: 400 });
  }
}

function readBody(req, limit = 8_192) {
  if (req.mpBody) return Promise.resolve().then(() => parseBodyBuffer(req, req.mpBody, limit));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("body_too_large"), { status: 400 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Is the message longer than [limit]? Then it is read to its end (an app that
 * is still sending doesn't see an answer) and the caller can say so.
 */
async function tooLong(req, limit) {
  const bytes = req.mpBody?.length || Number(req.headers["content-length"]) || 0;
  if (bytes <= limit || bytes > 50_000_000) return false;
  if (!req.mpBody) for await (const _ of req);
  return true;
}

function sendJson(res, status, body) {
  if (status >= 500) res.mpError = body?.error;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** In-memory Listen Together (jam) rooms — synced queue, clients play locally. */
const JAM_MAX_QUEUE = 80;
const JAM_IDLE_TTL_MS = 6 * 60 * 60 * 1000;
/** @type {Map<string, JamSession>} */
const jamSessions = new Map();

/**
 * @typedef {object} JamTrack
 * @property {string} id
 * @property {string} url
 * @property {string} title
 * @property {string} artist
 * @property {string | null} artworkUrl
 */

/**
 * @typedef {object} JamSession
 * @property {string} roomId
 * @property {JamTrack[]} queue
 * @property {number} index
 * @property {'idle'|'playing'|'paused'} status
 * @property {number} basePositionMs
 * @property {number | null} startedAtMs
 * @property {number} updatedAt
 */

function randomRoomId(len = 8) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += alphabet[randomInt(alphabet.length)]; // crypto: a room id is its only key
  }
  return out;
}

function jamPositionMs(session) {
  if (session.status === "playing" && session.startedAtMs != null) {
    return Math.max(
      0,
      session.basePositionMs + (Date.now() - session.startedAtMs),
    );
  }
  return Math.max(0, session.basePositionMs);
}

function publicJamStatus(session, shown = publicTrack) {
  const current =
    session.index >= 0 && session.index < session.queue.length
      ? session.queue[session.index]
      : null;
  return {
    roomId: session.roomId,
    status: session.status,
    index: session.index,
    current: current && blocks.flag([shown(current)])[0],
    queue: blocks.flag(session.queue.map((t) => shown(t))),
    hostOnly: hostOnly(session),
    enqueueMany: JAM_MAX_QUEUE, // so many songs one "enqueue" may bring
    positionMs: jamPositionMs(session),
    serverTime: Date.now(),
  };
}

/** What [who] gets to see of the room: its songs, and the people as they may meet them. */
function jamStatusFor(session, who) {
  const host = Boolean(session.host) && who === session.host;
  const apart = (a, b) => Boolean(friends?.apart(a, b));
  return {
    ...publicJamStatus(session, trackFor(session, who, { apart })),
    ...talk(session, who, { apart }),
    ...(host ? { isHost: true, guests: guestsOf(session, { nameOf: (uid) => friendName(session.host, uid) }) } : {}),
  };
}

const friendName = (uid, other) => {
  if (!friends?.are(uid, other)) return null;
  const username = accounts.usernameOf(other);
  return (username && accounts.profile(username).displayName) || username;
};

/** This room isn't open to [who]: the host removed them, or one blocked the other. */
const jamClosedTo = (session, who) =>
  Boolean(who && session.host && who !== session.host && (isOut(session, who) || friends?.apart(session.host, who)));

/** After [uid] blocked somebody: whoever a host no longer meets has no place in that room. */
function jamAfterBlock(uid) {
  for (const s of jamSessions.values()) {
    for (const guest of Object.keys(s.seats || {})) {
      if ((s.host === uid || guest === uid) && friends.apart(s.host, guest)) {
        vacate(s, guest);
        s.quiet = true;
      }
    }
  }
  saveJamSoon();
}

/** [uid] signed out somewhere: seats are free at once (another device of theirs sits down again). */
function jamSignedOut(uid) {
  for (const s of jamSessions.values()) {
    vacate(s, uid);
    if (s.host === uid) s.hostAt = 0;
  }
}

/** The sign-ins that ended stop showing what they play, and their devices get no more notifications. [sub], [id]: the /account route. */
function afterSignOut(sub, session, id) {
  const { uid, sid } = session;
  const gone = {
    "devices/signout-others": (x) => x !== sid,
    "devices/signout": (x) => !x || x === id,
    logout: (x) => !x || x === sid,
    "logout-all": () => true,
    delete: () => true,
  }[sub];
  if (!gone) return;
  friendsNow.signedOut(uid, gone);
  presence?.signedOut(uid, gone);
  push?.signedOut(uid, gone, { renewed: sub === "devices/signout-others" });
  if (!sub.startsWith("devices/")) jamSignedOut(uid);
}

/** The newer routes of friends and their switches. */
const FRIEND_ROUTES = { "friends/talk": "direct_messages", "friends/react": "song_reactions", "friends/writing": "online_status", "friends/privacy": "online_status", "friends/preview": "online_status" };

/**
 * Is /account/[sub] one of them, and on for who asks? Else it is not there at
 * all. Who chose who sees what keeps that page also when its switch goes off.
 */
function friendRouteOn(req, sub) {
  const key = friends && Object.hasOwn(FRIEND_ROUTES, sub) && FRIEND_ROUTES[sub];
  if (!key) return false;
  const got = extractBearerOrHeader(req);
  const uid = optionalUser(req) || (got && serverCaller(serverAuth, got, req.headers["x-mp-user"])?.mpUser);
  return switchOn(key, uid) || (["friends/privacy", "friends/preview"].includes(sub) && Boolean(uid && accounts.usernameOf(uid)) && friends.privacy.chosen(uid));
}

/** [uid] reports the words under song [id]. Throws not_found, too_many. */
function reportWords(uid, id, ip) {
  friends.songs.report(uid, id, ({ about, words }) => keepReport({
    kind: "other", type: "message", target: `Words with a song from @${accounts.usernameOf(about)}`, details: `Reported:\n${words}`, name: `@${accounts.usernameOf(uid)}`, contact: "", confirm: true,
    item: { k: "words", id, uid: about, show: { words } },
  }, ip));
}

/** [uid] answered the invite into [room] ([device] says so, or they joined): it closes on their other devices. */
function inviteAnswered(uid, room, device = null) {
  if (!friendsNow.answered(uid, room)) return;
  connect.drop(uid, "invite", (a) => a.room === room);
  connect.push(uid, "inviteClosed", { room }, { except: device });
  push?.changed(uid);
}

const JAM_MAX_MESSAGES = 40;
/** A song's id in a room (everybody there gets it with every answer), and one person's rooms. */
const JAM_MAX_ID = 300;
const JAM_MAX_ROOMS = 20;
const JAM_REACTIONS = new Set(["❤️", "🔥", "😂", "👏", "🎉", "😮"]);

function jamName(name) {
  const n = typeof name === "string" ? name.trim().slice(0, 24) : "";
  return n || "Guest";
}

/** Presence: who polled this room recently. */
function jamSeen(session, who, name) {
  if (typeof name !== "string" || !name.trim()) return;
  seen(session, who, jamName(name));
}

function getJam(roomId) {
  return jamSessions.get(roomId) || null;
}

function touchJam(session) {
  session.updatedAt = Date.now();
  saveJamSoon();
}

// Rooms survive a restart (a deploy used to end every room: friends got
// "Room not found" mid-song). Home only; mirrors pass /jam to home.
const JAM_FILE = joinPath(SHARES, "jam-rooms.json");
let jamSaveTimer = null;
function saveJamSoon() {
  if (HOME_URL || jamSaveTimer) return;
  jamSaveTimer = setTimeout(() => {
    jamSaveTimer = null;
    try {
      const rooms = [...jamSessions.values()].map(({ seen, ...s }) => s);
      writeFileSync(`${JAM_FILE}.tmp`, JSON.stringify(rooms));
      renameSync(`${JAM_FILE}.tmp`, JAM_FILE);
    } catch (e) {
      console.warn(`[jam] save failed: ${e.message}`);
    }
  }, 3000);
}
function loadJamRooms() {
  if (HOME_URL) return;
  try {
    for (const s of JSON.parse(readFileSync(JAM_FILE, "utf8"))) {
      if (s && isValidRoomId(s.roomId) && Date.now() - s.updatedAt < JAM_IDLE_TTL_MS) {
        restoreSeats(s, s.updatedAt);
        const now = s.queue?.[s.index];
        const fit = (s.queue || []).filter((t) => String(t?.id).length <= JAM_MAX_ID && String(t?.url).length <= MAX_URL_LEN);
        if (fit.length !== s.queue?.length) {
          s.queue = fit;
          s.index = fit.indexOf(now);
          if (s.index < 0) Object.assign(s, { status: "idle", basePositionMs: 0, startedAtMs: null });
        }
        jamSessions.set(s.roomId, { ...s, seen: new Map() });
      }
    }
    if (jamSessions.size) console.log(`[jam] ${jamSessions.size} rooms restored`);
  } catch {
    // no saved rooms
  }
}
loadJamRooms();

function createJamSession(host = null) {
  let roomId = randomRoomId(8);
  while (jamSessions.has(roomId)) roomId = randomRoomId(8);
  // Of many rooms of one person, the one unused for longest ends.
  const own = host ? [...jamSessions.values()].filter((s) => s.host === host) : [];
  if (own.length >= JAM_MAX_ROOMS) jamSessions.delete(own.sort((a, b) => a.updatedAt - b.updatedAt)[0].roomId);
  /** @type {JamSession} */
  const session = {
    roomId,
    host, // whose plan decides the seats (jam_seats.js); never sent out
    queue: [],
    index: -1,
    status: "idle",
    basePositionMs: 0,
    startedAtMs: null,
    updatedAt: Date.now(),
  };
  jamSessions.set(roomId, session);
  return session;
}

function jamEnqueue(session, track) {
  if (session.queue.length >= JAM_MAX_QUEUE) {
    const err = new Error("queue_full");
    err.status = 400;
    throw err;
  }
  session.queue.push(track);
  touchJam(session);
  if (session.status === "idle" || session.index < 0) {
    session.index = session.queue.length - 1;
    session.status = "playing";
    session.basePositionMs = 0;
    session.startedAtMs = Date.now();
  }
  return publicJamStatus(session);
}

/** Adds as many [tracks] as fit, in order, as one change of the room. Returns how many. */
function jamEnqueueMany(session, tracks) {
  const fit = tracks.slice(0, Math.max(1, JAM_MAX_QUEUE - session.queue.length));
  jamEnqueue(session, fit[0]); // queue_full; starts the music in an idle room
  session.queue.push(...fit.slice(1));
  return fit.length;
}

function jamPause(session) {
  if (session.status !== "playing") return publicJamStatus(session);
  session.basePositionMs = jamPositionMs(session);
  session.startedAtMs = null;
  session.status = "paused";
  touchJam(session);
  return publicJamStatus(session);
}

function jamResume(session) {
  if (session.status !== "paused") return publicJamStatus(session);
  if (session.index < 0 || session.index >= session.queue.length) {
    return publicJamStatus(session);
  }
  session.status = "playing";
  session.startedAtMs = Date.now();
  touchJam(session);
  return publicJamStatus(session);
}

/**
 * [from]: the song index the caller is moving on from. When every listener's
 * player reaches the end of a song they all ask to skip; only the first one
 * counts (the rest would skip the following songs for everyone).
 */
function jamSkip(session, from, id) {
  if (Number.isInteger(from) && from !== session.index) return publicJamStatus(session);
  // [id]: the song it moves on from (songs shift when one is removed).
  if (typeof id === "string" && id && session.index >= 0 && session.queue[session.index]?.id !== id) return publicJamStatus(session);
  if (session.queue.length === 0) {
    session.index = -1;
    session.status = "idle";
    session.basePositionMs = 0;
    session.startedAtMs = null;
    touchJam(session);
    return publicJamStatus(session);
  }
  if (session.index < session.queue.length - 1) {
    session.index += 1;
  } else {
    session.index = -1;
    session.status = "idle";
    session.basePositionMs = 0;
    session.startedAtMs = null;
    touchJam(session);
    return publicJamStatus(session);
  }
  session.status = "playing";
  session.basePositionMs = 0;
  session.startedAtMs = Date.now();
  touchJam(session);
  return publicJamStatus(session);
}

/** Someone moved the song (slider, lyrics): everyone follows. */
function jamSeek(session, positionMs) {
  if (session.index < 0 || !Number.isFinite(positionMs)) return publicJamStatus(session);
  session.basePositionMs = Math.max(0, Math.round(positionMs));
  session.startedAtMs = session.status === "playing" ? Date.now() : null;
  touchJam(session);
  return publicJamStatus(session);
}

function jamPlayAt(session, index) {
  if (index < 0 || index >= session.queue.length) {
    const err = new Error("invalid_index");
    err.status = 400;
    throw err;
  }
  session.index = index;
  session.status = "playing";
  session.basePositionMs = 0;
  session.startedAtMs = Date.now();
  touchJam(session);
  return publicJamStatus(session);
}

function jamRemove(session, index) {
  if (index < 0 || index >= session.queue.length) {
    const err = new Error("invalid_index");
    err.status = 400;
    throw err;
  }
  session.queue.splice(index, 1);
  if (session.queue.length === 0) {
    session.index = -1;
    session.status = "idle";
    session.basePositionMs = 0;
    session.startedAtMs = null;
  } else if (index < session.index) {
    session.index -= 1;
  } else if (index === session.index) {
    session.basePositionMs = 0;
    if (session.index >= session.queue.length) {
      // The last song, playing: the room ends as after Next on it, and the
      // song before doesn't start again.
      session.index = -1;
      session.status = "idle";
    }
    session.startedAtMs = session.status === "playing" ? Date.now() : null;
  }
  touchJam(session);
  return publicJamStatus(session);
}

function jamStop(session) {
  session.status = "idle";
  session.index = -1;
  session.basePositionMs = 0;
  session.startedAtMs = null;
  session.queue = [];
  touchJam(session);
  return publicJamStatus(session);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of jamSessions) {
    if (now - session.updatedAt > JAM_IDLE_TTL_MS) {
      jamSessions.delete(id);
      saveJamSoon();
      if (push) for (const uid of friendsNow.askedInto(id)) push.changed(uid);
    }
  }
}, 60_000);

function parseJamTrack(body) {
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!isAllowedMediaUrl(url)) return null;
  const id =
    (typeof body.id === "string" && body.id.trim()) ||
    `jam_${Buffer.from(url).toString("base64url").slice(0, 24)}`;
  if (id.length > JAM_MAX_ID) return null;
  return {
    id,
    url,
    title:
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 200)
        : "Unknown title",
    artist:
      typeof body.artist === "string" && body.artist.trim()
        ? body.artist.trim().slice(0, 120)
        : "Unknown",
    artworkUrl:
      typeof body.artworkUrl === "string" && body.artworkUrl.startsWith("http")
        ? body.artworkUrl.slice(0, 500)
        : null,
    // Real length in seconds: a listener's cut stream mustn't end the song.
    ...(Number.isFinite(Number(body.d)) && Number(body.d) > 0 && Number(body.d) < 36_000 ? { d: Math.round(Number(body.d)) } : {}),
  };
}

/** First continuation token in an innertube response, if any. */
function findContinuation(node) {
  if (!node || typeof node !== "object") return null;
  if (node.nextContinuationData?.continuation) {
    return node.nextContinuationData.continuation;
  }
  if (node.continuationCommand?.token) return node.continuationCommand.token;
  for (const v of Object.values(node)) {
    const t = findContinuation(v);
    if (t) return t;
  }
  return null;
}

const gzipped = promisify(gzip); // off the main thread
const gunzipped = promisify(gunzip);

/**
 * A YouTube Music answer as it is kept: compressed (about 10x smaller), with
 * the songs it names. [clean]: without the blocked songs of list [cleanFor].
 */
async function packYtm(status, text) {
  return { status, gz: await gzipped(text), clean: null, cleanFor: -1, interest: null };
}

/** A JSON answer for one account that may be long (a talk), gzip when the client takes it. */
async function sendPacked(req, res, body) {
  const text = JSON.stringify(body);
  if (text.length < 1400 || !/\bgzip\b/.test(req.headers["accept-encoding"] || "")) return sendJson(res, 200, body);
  const gz = await gzipped(text);
  res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": gz.length, Vary: "Accept-Encoding" });
  res.end(gz);
}

/** JSON reply of a packYtm answer; as it is when the client accepts gzip. */
async function sendYtm(req, res, out, extra = {}) {
  if (blocks.size > 0 && out.cleanFor !== blocks.version) {
    const version = blocks.version;
    const text = (await gunzipped(out.gz)).toString("utf8");
    const hidden = blocks.hideYtm(text);
    out.clean = hidden === text ? null : await gzipped(hidden);
    out.cleanFor = version;
  }
  const gz = (blocks.size > 0 && out.clean) || out.gz;
  const headers = { "Content-Type": "application/json", ...extra };
  if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    res.writeHead(out.status, { ...headers, "Content-Encoding": "gzip", "Content-Length": gz.length });
    res.end(gz);
    return;
  }
  const plain = await gunzipped(gz);
  res.writeHead(out.status, headers);
  res.end(plain);
}

/**
 * Answers from YouTube (search, anonymous innertube, thumbnails) kept briefly:
 * identical calls share one upstream request, stale answers are served while
 * refreshing, and failures are remembered for 30 s. Never used for calls that
 * carry a listener's YouTube session (see ytmIsSignedIn).
 */
const upstreamCache = new UpstreamCache({ maxEntries: 2000, maxBytes: cacheBytes(0.06, 40) });
setInterval(() => {
  const line = upstreamCache.summary();
  if (line) console.log(line);
}, 10 * 60_000).unref();

/** Per-endpoint TTLs for anonymous /ytm/* calls. `player` is never cached. */
const YTM_CACHE_TTL_MS = {
  browse: 30 * 60_000,
  next: 10 * 60_000,
  search: 10 * 60_000,
  "music/get_search_suggestions": 10 * 60_000,
};

/** A signed-in call: MiniPlayer sends the session as X-YT-Cookie / X-YT-Auth
 *  (plain or -B64); X-Goog-Visitor-Id is only sent with a session too. Any of
 *  them means "this listener's own account": never cached or shared. */
function ytmIsSignedIn(req) {
  for (const k of ["x-yt-cookie", "x-yt-cookie-b64", "x-yt-auth", "x-yt-auth-b64", "x-goog-visitor-id", "cookie"]) {
    if (req.headers[k]) return true;
  }
  return false;
}

/** Innertube calls MiniPlayer may relay with the listener's own session. */
const YTM_ENDPOINTS = new Set([
  "browse",
  "next",
  "player",
  "search",
  "account/account_menu",
  "like/like",
  "like/removelike",
]);

/**
 * The listener's YouTube session headers. `-B64` variants are preferred:
 * some mobile networks drop requests whose headers contain Google auth
 * keywords (e.g. "SAPISIDHASH"), so MiniPlayer base64-encodes them.
 * @param {"cookie" | "auth"} which
 */
function ytSessionHeader(req, which) {
  const b64 = req.headers[`x-yt-${which}-b64`];
  if (typeof b64 === "string" && b64) {
    try {
      return Buffer.from(b64, "base64").toString("utf8");
    } catch {
      return undefined;
    }
  }
  const plain = req.headers[`x-yt-${which}`];
  return typeof plain === "string" ? plain : undefined;
}

/** Headers for a relayed signed-in call; the session never touches logs. */
function ytmForwardHeaders(req, extra) {
  const h = {
    ...extra,
    Origin: "https://music.youtube.com",
    "X-Origin": "https://music.youtube.com",
    "User-Agent":
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  };
  const cookie = ytSessionHeader(req, "cookie");
  const auth = ytSessionHeader(req, "auth");
  const user = req.headers["x-goog-authuser"];
  const visitor = req.headers["x-goog-visitor-id"];
  if (typeof visitor === "string") h["X-Goog-Visitor-Id"] = visitor;
  h.Referer = "https://music.youtube.com/";
  const ver = req.headers["x-youtube-client-version"];
  if (typeof cookie === "string") h.Cookie = cookie;
  if (typeof auth === "string") h.Authorization = auth;
  if (typeof user === "string") h["X-Goog-AuthUser"] = user;
  if (typeof ver === "string") {
    h["X-YouTube-Client-Name"] = "67";
    h["X-YouTube-Client-Version"] = ver;
  }
  return h;
}

/** MiniPlayer lyrics proxy: path → fixed upstream + allowed query params. */
const LYRICS_ROUTES = {
  "/lyrics/lrclib/get": {
    url: "https://lrclib.net/api/get",
    params: ["track_name", "artist_name", "album_name", "duration"],
  },
  "/lyrics/lrclib/search": {
    url: "https://lrclib.net/api/search",
    params: ["q", "track_name", "artist_name"],
  },
  "/lyrics/better": {
    url: "https://lyrics-api.boidu.dev/getLyrics",
    params: ["s", "a", "d", "al"],
  },
  // BetterLyrics' QQ Music karaoke timings (QRC inside JSON), "Portato".
  "/lyrics/better/qq": {
    url: "https://lyrics-api.boidu.dev/qq/getLyrics",
    params: ["s", "a", "d", "al"],
  },
  "/lyrics/lyricsplus": {
    url: "https://lyricsplus.binimum.org/v2/lyrics/get",
    params: ["title", "artist", "duration", "album"],
  },
  "/lyrics/bini": {
    url: "https://lyrics-api.binimum.org/",
    params: ["track", "artist", "album", "duration"],
  },
  // Bini search results point at a TTML file named by ISRC.
  "/lyrics/bini/ttml": {
    url: (q) => {
      const id = q.get("id") || "";
      return /^[A-Za-z0-9]{8,16}$/.test(id)
        ? `https://lrc.red/s/${id}.ttml`
        : null;
    },
    params: [],
  },
  "/lyrics/unison": {
    url: "https://unison.boidu.dev/lyrics",
    params: ["song", "artist", "album", "duration"],
  },
  "/lyrics/kugou/search": {
    url: "https://lyrics.kugou.com/search?ver=1&man=yes&client=pc",
    params: ["keyword", "duration", "hash"],
  },
  // Lyrics translation (Google's public endpoint), a few lines per call.
  "/lyrics/translate": {
    url: "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t",
    params: ["sl", "tl", "q"],
    max: 1500,
  },
  "/lyrics/kugou/download": {
    url: "https://lyrics.kugou.com/download?ver=1&client=pc&fmt=lrc&charset=utf8",
    params: ["id", "accesskey"],
  },
};
const LYRICS_CACHE_MS = 6 * 60 * 60 * 1000;
/** url -> {at, status, type, body} */
const lyricsCache = new SizedMap({ maxBytes: cacheBytes(0.02, 16), maxEntries: 2000 });

/** Counts every request for the dashboard (time to first byte, errors). */
function trackRequest(req, res, url) {
  const route = routeKey(url.pathname);
  const ip = clientIp(req);
  if (req.method === "GET" && route === "update-check") metrics.updateCheck(ip);
  if (req.method === "GET" && route === "app-download" && !/^bytes=[1-9]/.test(req.headers.range || "")) {
    metrics.download(url.pathname.slice("/app/files/".length).slice(0, 120), ip);
  }
  const t0 = Date.now();
  let ttfb = null;
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    ttfb ??= Date.now() - t0;
    return writeHead.apply(this, args);
  };
  res.once("close", () => {
    const status = res.headersSent ? res.statusCode : 499;
    metrics.record(route, status, ttfb ?? Date.now() - t0);
    if (status >= 500) metrics.error(route, status, res.mpError || "");
  });
}

const WEB_TYPES = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  wasm: "application/wasm",
  css: "text/css",
  png: "image/png",
  jpg: "image/jpeg",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  ttf: "font/ttf",
  otf: "font/otf",
  woff2: "font/woff2",
  frag: "text/plain",
  bin: "application/octet-stream",
  symbols: "text/plain",
};

/** Static files of the Flutter web build; revalidated (file names aren't hashed), .gz twins used when present. */
function serveWebApp(req, res, rawPath) {
  let rel;
  try {
    rel = decodeURIComponent(rawPath).replace(/^\/+/, "") || "index.html";
  } catch {
    rel = "";
  }
  if (!rel || rel.split("/").some((part) => part === ".." || part.startsWith("."))) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const root = joinPath(SHARES_DIR, "web");
  let p = joinPath(root, rel);
  let st;
  try {
    st = statSync(p);
    if (st.isDirectory()) {
      p = joinPath(p, "index.html");
      st = statSync(p);
    }
  } catch {
    // App routes (no extension) open the app; missing files are 404.
    if (/\.[a-z0-9]+$/i.test(rel)) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    p = joinPath(root, "index.html");
    try {
      st = statSync(p);
    } catch {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
  }
  const ext = (p.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers = {
    "Content-Type": WEB_TYPES[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
    ETag: etag,
    Vary: "Accept-Encoding",
    // The web app keeps the listener's login: no other site may frame it,
    // files are only what their type says, and no address leaks to others.
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(ext === "html" ? { "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'; object-src 'none'; base-uri 'self'" } : {}),
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let file = p;
  let size = st.size;
  if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    try {
      const gz = statSync(`${p}.gz`);
      if (gz.mtimeMs >= st.mtimeMs - 5000) {
        file = `${p}.gz`;
        size = gz.size;
        headers["Content-Encoding"] = "gzip";
      }
    } catch {
      // no compressed twin
    }
  }
  headers["Content-Length"] = size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

const HD_THUMBS = joinPath(SHARES, "thumbs-hd");
let hdThumbJobs = 0;
const hdThumbWaiting = [];

/**
 * A sharp square cover for a YouTube id (up to 720×720 JPEG): the largest
 * thumbnail YouTube has, cropped to the picture itself. 16:9 frames are cut
 * to their centre square (an art track's cover sits there); 4:3 ones carry
 * letterbox bars, so the 16:9 picture inside is found first. Kept on disk.
 */
async function hdThumb(id) {
  const file = joinPath(HD_THUMBS, `${id}.jpg`);
  try {
    return readFileSync(file);
  } catch {
    // not made yet
  }
  // Three at a time; a page of covers waits its turn (a long queue gives up).
  if (hdThumbJobs >= 3) {
    if (hdThumbWaiting.length >= 60) return null;
    await new Promise((resolve) => hdThumbWaiting.push(resolve));
  } else {
    hdThumbJobs++;
  }
  try {
    try {
      return readFileSync(file); // made while this one waited
    } catch {
      // still to make
    }
    let src = null;
    for (const name of ["maxresdefault", "sddefault", "hqdefault"]) {
      const r = await fetch(`https://i.ytimg.com/vi/${id}/${name}.jpg`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (r?.ok) {
        src = Buffer.from(await r.arrayBuffer());
        break;
      }
    }
    if (!src) return null;
    const side = "if(gt(iw/ih\\,1.5)\\,ih\\,iw*9/16)";
    const out = await new Promise((resolve) => {
      const c = spawn(FFMPEG_BIN, ["-v", "error", "-i", "pipe:0", "-vf", `crop=${side}:${side},scale='min(720,iw)':-1`, "-q:v", "3", "-f", "image2", "pipe:1"], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks = [];
      c.stdout.on("data", (d) => chunks.push(d));
      c.on("error", () => resolve(null));
      c.on("close", (code) => resolve(code === 0 && chunks.length ? Buffer.concat(chunks) : null));
      c.stdin.on("error", () => {});
      c.stdin.end(src);
    });
    if (!out) return null;
    try {
      mkdirSync(HD_THUMBS, { recursive: true });
      writeFileSync(file, out);
    } catch {
      // serve it anyway
    }
    return out;
  } finally {
    const next = hdThumbWaiting.shift();
    if (next) next(); // hand the slot over
    else hdThumbJobs--;
  }
}

/** Archive the songs in a YouTube Music answer the app just asked for (see interest.js). */
async function queueInterest(endpoint, body, answer) {
  answer.interest ??= interestFor(endpoint, body, JSON.parse((await gunzipped(answer.gz)).toString("utf8")));
  for (const { ids, reason } of answer.interest) {
    archive.home.enqueue(ids, reason).catch(() => {});
  }
}

// Home-only requests a mirror with a catalog copy answers itself when home
// doesn't (its copy and the synced accounts, invites, shares and Explore).
const LOCAL_WHEN_HOME_DOWN =
  /^\/(song\/(info|related|links)|artists\/search|search\/smart|mood\/(songs|vote)|share(\/song|\/[A-Za-z0-9]{6})?|s\/[A-Za-z2-9]{8}(\/info)?|invite\/redeem|account\/[a-z-]+|explore(\/[A-Za-z0-9/-]*)?|video\/(candidates|choose)|charts\/weekly)$/;
const homeCatalog = catalog;

const server = http.createServer(async (req, res) => {
  try {
    // Home's catalog on home; on a mirror, its copy for a request home
    // couldn't answer (below), otherwise none.
    let catalog = homeCatalog;
    const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    trackRequest(req, res, url);
    if (corsAndPackedHeaders(req, res, url)) return;

    // A blocked song's audio, video, cover and lyrics: 451 on every server.
    if (blocks.any(contentIds(req.method, url))) {
      sendJson(res, 451, { error: "unavailable" });
      return;
    }

    // Mirrors hand home-only requests to home, so phones that can't reach its
    // domain still work; with home down, a mirror with a copy answers itself.
    // A song link this server already has (they sync to every server) is
    // answered here: no trip to home, which is slow when it's busy.
    const linkHere = /^\/s\/([A-Za-z2-9]{8})(?:\/(?:audio|cover|info))?\/?$/.exec(url.pathname);
    const ownLink = Boolean(linkHere && songLinks?.get(linkHere[1]));
    if (!homeCatalog && HOME_URL && !ownLink && isHomeOnlyPath(url.pathname)) {
      const local = Boolean(replica) && LOCAL_WHEN_HOME_DOWN.test(url.pathname);
      const sent = await proxyToHome({
        homeUrl: HOME_URL,
        req,
        res,
        url,
        // X-MP-User is passed on only for a server key allowed to say it.
        isMaster: serverHas(req, "user"),
        ip: clientIp(req),
        proof: SERVER_TOKEN,
        fallback: local,
        timeoutMs: local ? 12_000 : url.pathname === "/uploads" || isReceiptUpload(url.pathname) ? 300_000 : url.pathname === "/search/names" ? 4_000 : url.pathname === "/import/fetch" ? 115_000 : 30_000,
        // A song upload (60 MB at most) is passed on whole.
        ...(url.pathname === "/uploads" && req.method === "POST" ? { bodyLimit: 64 * 1024 * 1024 } : {}),
        // Over its 3 MB limit home says so itself (else: "home unreachable").
        ...(isReceiptUpload(url.pathname) ? { bodyLimit: 8_000_000 } : {}),
      });
      if (sent) return;
      catalog = replica;
      res.setHeader("X-MP-Answered-By", SYNC_ORIGIN);
    }

    // The app's second opinion on "is this an Iranian network?" (the Iran
    // server answers first). Cloudflare names each visitor's country; null
    // when not reached through Cloudflare.
    if (req.method === "GET" && url.pathname === "/whereami") {
      const cc = String(req.headers["cf-ipcountry"] || "").toUpperCase();
      sendJson(res, 200, { iran: /^[A-Z]{2}$/.test(cc) ? cc === "IR" : null, edge: "home" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.setHeader("X-MP-Answered-By", SYNC_ORIGIN); // which server this is (crawl peers skip themselves)
      sendJson(res, 200, {
        ok: true,
        extractor: "yt-dlp",
        early: Boolean(archive), // GET /audio understands X-MP-Early (Archive.serveEarly)
        publicApi: serverAuth.configured,
        jamRooms: jamSessions.size,
      });
      return;
    }

    // House cards: /promos (the app) and /admin/api/promos* (dashboard).
    if (url.pathname === "/promos" || url.pathname.startsWith("/admin/api/promos")) {
      const done = await handlePromoRoutes({
        req,
        res,
        url,
        promos,
        flags: featureFlags,
        sendJson,
        readBody,
        caller: featureCaller,
        admin: (r) => (isMasterToken(r) ? { id: serverAuth.identify(extractBearerOrHeader(r))?.id || "admin" } : null),
        planOf: (uid) => accounts?.access(uid).plan.id || "free",
        isHome: !HOME_URL,
      });
      if (done) return;
    }

    // Feature switches: /features (the app) and /admin/api/features* (dashboard).
    if (url.pathname === "/features" || url.pathname.startsWith("/admin/api/features")) {
      const done = await handleFeatureRoutes({
        req,
        res,
        url,
        flags: featureFlags,
        sendJson,
        readBody,
        caller: featureCaller,
        admin: (r) => (isMasterToken(r) ? { id: serverAuth.identify(extractBearerOrHeader(r))?.id || "admin" } : null),
        lookup: (who) => {
          const uid = /^[a-f0-9]{12}$/.test(who) ? who : accounts?.profile(who)?.uid;
          const username = uid ? accounts?.usernameOf(uid) : null;
          return username ? { uid, username, group: accounts.access(uid).group } : null;
        },
        isHome: !HOME_URL,
      });
      if (done) return;
    }

    // Notifications: /push/* (the app) and the dashboard's numbers.
    if (url.pathname.startsWith("/push/")) {
      await handlePush({
        req,
        res,
        url,
        push,
        sendJson,
        caller: () => featureCaller(req, res),
        flagOn: pushFlag,
        authUser: () => {
          if (!requireApiToken(req, res)) return null;
          const s = req.mpSession; // a listener's own token, never a server speaking for one
          const username = s ? accounts.usernameOf(s.uid) : null;
          return { uid: s?.uid, username, group: username ? accounts.access(s.uid).group : "everyone", sid: s?.legacy ? OLDER_ID : s?.sid, iat: s?.iat ?? null };
        },
        waitingId: (token) => {
          const r = signups?.byToken(token);
          return r && r.status !== "rejected" ? r.id : null;
        },
        siteOf: (r) => (PUSH_SITES.includes(r.headers.origin) ? r.headers.origin : null),
        answered: inviteAnswered,
        ip: clientIp(req),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/push") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, push ? 200 : 404, push ? push.stats() : { error: "not_here" });
      return;
    }

    // The install guide (before /web/, whose app would answer /web/install).
    if ((req.method === "GET" || req.method === "HEAD") && INSTALL_PATH.test(url.pathname)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : renderInstall({ lang: url.searchParams.get("lang") || "en" }));
      return;
    }
    if (await handleLegal({ req, res, url, vars: legalVars, reports: contentReports, ip: clientIp(req), notify: notifyTelegram })) return;

    // The content reports: list them, and write down what was done.
    if (url.pathname === "/admin/api/content-reports") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!contentReports) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET") {
        // ?offset=&limit=&order=oldest (open ones always come first).
        const q = url.searchParams;
        const page = { offset: q.get("offset"), limit: q.get("limit"), oldest: q.get("order") === "oldest" };
        sendJson(res, 200, { items: contentReports.list(page), ...contentReports.counts() });
        return;
      }
      if (req.method === "POST") {
        const body = await readBody(req, 2_000).catch(() => null);
        const ok = contentReports.close(body?.id, body?.note);
        sendJson(res, ok ? 200 : 400, ok ? { ok: true } : { error: "bad_body" });
        return;
      }
      }

    // Dashboard → Reports: the open ones, and what the operator does with them.
    if (url.pathname === "/admin/api/reports" || url.pathname.startsWith("/admin/api/reports/")) {
      if (!isMasterToken(req)) sendJson(res, 401, { error: "unauthorized" });
      else await handleModeration({ req, res, url, moderation, readBody, sendJson });
      return;
    }

    if (url.pathname.startsWith("/admin/api/songs/")) {
      const done = await handleBlockedAdmin({ req, res, url, blocks: homeCatalog?.blocked, isAdmin: isMasterToken, sendJson, readBody });
      if (done) return;
    }

    // Token check for edge caches (the Iran relay serves stored songs
    // itself and asks here, with a short cache, whether a listener may).
    if (req.method === "GET" && url.pathname === "/auth/check") {
      if (!requireApiToken(req, res)) return;
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }

    // --- Listen Together (jam) API ---
    // --- Play on my other device (see connect.js): poll = "I'm here, this is
    // what I play, anything for me?"; send = a command for another device.
    if (req.method === "POST" && (url.pathname === "/connect/poll" || url.pathname === "/connect/send")) {
      if (!requireApiToken(req, res)) return;
      if (!req.mpUser || !accounts?.usernameOf(req.mpUser)) {
        sendJson(res, 403, { error: "no_account" });
        return;
      }
      const body = await readJsonMaybeGzip(req, 600_000).catch(() => null);
      if (!body || typeof body.device !== "string") {
        sendJson(res, 400, { error: "bad_body" });
        return;
      }
      if (url.pathname === "/connect/send") {
        const ok = connect.send(req.mpUser, body.device, String(body.target || ""), String(body.cmd || ""), body.args);
        sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "device_gone" });
        return;
      }
      const device = connect.hello(req.mpUser, { id: body.device, name: body.name, platform: body.platform, state: body.state, front: body.front });
      if (device && friends && photosOn(req.mpUser)) {
        friendsNow.report(req.mpUser, device.id, { state: cleanState(body.state), begunAgoMs: body.state?.begunAgoMs, share: body.friends === true && !notCounted(req), room: body.room, sid: req.mpSession?.sid });
        for (const invite of friendsNow.take(req.mpUser)) connect.push(req.mpUser, "invite", invite);
        for (const song of friends.songs.take(req.mpUser)) connect.push(req.mpUser, "song", song);
      }
      // [here]: is the app on the screen now? Newer apps say so; they are told
      // which friends are online and when their talks have something new.
      // [open]: the friend whose talk is on the screen, for "writing...".
      const here = device && friends && typeof body.here === "boolean" && photosOn(req.mpUser);
      const showsOnline = here && switchOn("online_status", req.mpUser);
      const news = here && switchOn("direct_messages", req.mpUser) ? () => friends.talks.mark(req.mpUser) : null;
      const open = showsOnline && news && typeof body.open === "string" ? friends.friendUid(req.mpUser, body.open) : undefined;
      const writing = () => Boolean(open) && presence.writing(req.mpUser, open);
      const mark = news && (() => news() + (writing() ? ".w" : ""));
      if (showsOnline) presence.report(req.mpUser, device.id, { front: body.here, sid: req.mpSession?.sid, open });
      let gone = false;
      req.on("close", () => (gone = true));
      const r = await connect.poll(req.mpUser, body.device, {
        since: Number(body.since) || 0,
        waitMs: Math.min(Number(body.wait) || 0, 20_000),
        known: typeof body.known === "string" ? body.known : null,
        mark,
      });
      if (!gone) {
        sendJson(res, 200, {
          ...r, ...(news ? { talk: news() } : {}), ...(showsOnline ? { online: presence.of(req.mpUser) } : {}),
          ...(open === undefined ? {} : { writing: writing() }),
        });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/jam") {
      if (!requireApiToken(req, res)) return;
      const session = createJamSession(req.mpUser || null);
      sendJson(res, 200, publicJamStatus(session));
      return;
    }

    const jamMatch = url.pathname.match(
      /^\/jam\/([a-z0-9]{8,40})(?:\/(enqueue|pause|resume|skip|seek|stop|playAt|remove|chat|react|leave|vote|control|removeGuest))?$/,
    );
    if (jamMatch) {
      if (!requireApiToken(req, res)) return;
      const roomId = jamMatch[1];
      const action = jamMatch[2] || (req.method === "GET" ? "status" : null);
      if (!isValidRoomId(roomId) || !action) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }

      // Everything below shows or steers the room: only for who has a seat.
      const room = getJam(roomId);
      // A server's own call without a listener is one guest.
      const who = req.mpUser || (req.mpServer ? `server:${req.mpServer}` : null);
      if (room && action === "leave" && req.method === "POST") {
        if (who) leaveSeat(room, who);
        if (who && who === room.host) room.hostAt = 0; // nobody is left without controls
        sendJson(res, 200, { ok: true });
        return;
      }
      const closed = () => {
        if (!room || !jamClosedTo(room, who)) return false;
        const r = refusal({
          closed: true,
          knowsSeats: url.searchParams.get("seats") === "1",
          polling: action !== "status" || url.searchParams.has("name"),
        });
        if (r.json) sendJson(res, r.status, r.json);
        else res.writeHead(r.status, { "Content-Type": "text/plain; charset=utf-8" }).end(r.text);
        return true;
      };
      if (closed()) return;
      if (room) {
        const seat = sit(room, who, { limitOf: (host) => limitsOf(host).jamListeners });
        if (!seat.ok) {
          const r = refusal({
            limit: seat.limit,
            knowsSeats: url.searchParams.get("seats") === "1",
            polling: action === "status" && url.searchParams.has("name"),
          });
          if (r.json) sendJson(res, r.status, r.json);
          else res.writeHead(r.status, { "Content-Type": "text/plain; charset=utf-8" }).end(r.text);
          return;
        }
        if (seat.added) {
          saveJamSoon();
          if (req.mpUser) inviteAnswered(req.mpUser, roomId);
        }
        hostSeen(room, who);
      }
      const answer = (more) => sendJson(res, 200, { ...more, ...jamStatusFor(room, who) });

      if (action === "status" && req.method === "GET") {
        const existing = room;
        if (!existing) {
          sendJson(res, 404, { error: "room_not_found" });
          return;
        }
        existing.updatedAt = Date.now(); // a poll keeps the room, no save
        jamSeen(existing, who, url.searchParams.get("name"));
        answer({
          // The host's app says that a friend didn't fit.
          ...(existing.refusedAt && req.mpUser === existing.host ? { refusedAt: existing.refusedAt } : {}),
        });
        return;
      }

      const session = getJam(roomId);
      if (!session) {
        sendJson(res, 404, { error: "room_not_found" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }

      const most = action === "enqueue" ? 256 * 1024 : 8 * 1024;
      if (await tooLong(req, most)) {
        sendJson(res, 413, { error: "too_big" });
        return;
      }
      const body = (await readBody(req, most).catch(() => null)) || {};
      if (closed()) return; // while the message was on its way
      if (!mayControl(session, who, action, body, { positionMs: jamPositionMs(session) })) {
        sendJson(res, 403, { error: "host_only", message: "Only the host controls the music in this room." });
        return;
      }
      if (action === "vote") {
        if (!vote(session, who, body)) {
          sendJson(res, 400, { error: "invalid_index" });
          return;
        }
        touchJam(session);
        answer(publicJamStatus(session));
        return;
      }
      if (action === "control") {
        if (who !== session.host) {
          sendJson(res, 403, { error: "host_only", message: "Only the host can change this." });
          return;
        }
        session.hostOnly = body.hostOnly === true;
        touchJam(session);
        answer(publicJamStatus(session));
        return;
      }
      if (action === "removeGuest") {
        if (!session.host || who !== session.host) {
          sendJson(res, 403, { error: "host_only", message: "Only the host can change this." });
          return;
        }
        if (!putOut(session, typeof body.id === "string" ? body.id : "")) {
          sendJson(res, 404, { error: "guest_not_found" });
          return;
        }
        touchJam(session);
        answer(publicJamStatus(session));
        return;
      }
      if (action === "enqueue" && Array.isArray(body.tracks)) {
        // A whole list: what a room can't play is left out.
        const sent = body.tracks.slice(0, 1000);
        const from = { uid: who, by: jamName(body.name) };
        const tracks = sent.map((t) => (t && typeof t === "object" && !blocks.isTrack(t) ? parseJamTrack(t) : null)).filter(Boolean);
        if (!tracks.length) {
          sendJson(res, 400, { error: "invalid_track" });
          return;
        }
        const added = jamEnqueueMany(session, tracks.map((t) => stamp(session, t, from)));
        answer({ ...publicJamStatus(session), added, full: tracks.length - added, skipped: sent.length - tracks.length });
        return;
      }
      if (action === "enqueue") {
        const track = parseJamTrack(body);
        if (!track) {
          sendJson(res, 400, { error: "invalid_track" });
          return;
        }
        answer(jamEnqueue(session, stamp(session, track, { uid: who, by: jamName(body.name) })));
        return;
      }
      if (action === "pause") {
        answer(jamPause(session));
        return;
      }
      if (action === "resume") {
        answer(jamResume(session));
        return;
      }
      if (action === "skip") {
        answer(jamSkip(session, Number.isInteger(body?.from) ? body.from : undefined, body?.id));
        return;
      }
      if (action === "stop") {
        answer(jamStop(session));
        return;
      }
      if (action === "seek") {
        answer(jamSeek(session, Number(body.positionMs)));
        return;
      }
      if (action === "playAt") {
        const index = locate(session, body);
        answer(jamPlayAt(session, index));
        return;
      }
      if (action === "chat") {
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!text) {
          sendJson(res, 400, { error: "empty_message" });
          return;
        }
        const msgs = (session.messages ||= []);
        msgs.push({
          id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
          name: jamName(body.name),
          text: text.slice(0, 300),
          ts: Date.now(),
          uid: who,
          // The sending device's random tag: "mine" by device, not by name.
          ...(typeof body.from === "string" && /^[a-z0-9]{6,24}$/.test(body.from) ? { from: body.from } : {}),
        });
        if (msgs.length > JAM_MAX_MESSAGES) msgs.splice(0, msgs.length - JAM_MAX_MESSAGES);
        jamSeen(session, who, body.name);
        touchJam(session);
        answer(publicJamStatus(session));
        return;
      }
      if (action === "react") {
        if (!JAM_REACTIONS.has(body.emoji)) {
          sendJson(res, 400, { error: "invalid_reaction" });
          return;
        }
        const list = (session.reactions ||= []);
        list.push({
          id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
          name: jamName(body.name),
          emoji: body.emoji,
          ts: Date.now(),
          uid: who,
        });
        if (list.length > 30) list.splice(0, list.length - 30);
        jamSeen(session, who, body.name);
        touchJam(session);
        answer(publicJamStatus(session));
        return;
      }
      if (action === "remove") {
        const index = locate(session, body);
        answer(jamRemove(session, index));
        return;
      }

      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/share") {
      if (!requireApiToken(req, res)) return;
      const body = await readJsonMaybeGzip(req, 600_000);
      const sent = Array.isArray(body.tracks) ? body.tracks.length : 0;
      const tracks = (sent ? body.tracks : [])
        .slice(0, 500)
        .map(cleanShareTrack)
        .filter(Boolean);
      if (!tracks.length) {
        sendJson(res, 400, { error: "no_tracks" });
        return;
      }
      const name =
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim().slice(0, 80)
          : "Shared playlist";
      if (shares.size >= SHARES_MAX) shares.delete(shares.keys().next().value);
      const code = shareCode();
      shares.set(code, { name, tracks, at: Date.now() });
      saveSharesSoon();
      // [total]: more songs than a code can hold; the app may say so.
      sendJson(res, 200, { code, count: tracks.length, ...(sent > 500 ? { total: sent } : {}) });
      return;
    }
    // --- MiniPlayer app updates: latest.json + release files (public, no
    // token, so any old app can always update). Files live in SHARES_DIR/app.
    // --- Download page for friends (public).
    if (req.method === "GET" && (url.pathname === "/app/" || url.pathname === "/app")) {
      if (url.pathname === "/app") {
        res.writeHead(301, { Location: "app/" });
        res.end();
        return;
      }
      let manifest = null;
      try {
        manifest = JSON.parse(readFileSync(joinPath(SHARES_DIR, "app", "latest.json"), "utf8"));
      } catch {
        // nothing published yet
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(renderDownloadPage(manifest));
      return;
    }

    // --- Playlist import: fetch external playlists + match to YouTube ids.
    if (req.method === "POST" && url.pathname === "/import/fetch") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 512_000).catch(() => ({}));
      try {
        let out;
        if (body.csv) {
          out = { source: "csv", ...parseCsv(body.csv) };
        } else if (body.url) {
          const source = detectSource(body.url);
          if (!source) {
            sendJson(res, 400, { error: "unsupported_url" });
            return;
          }
          if (source === "spotify") {
            const link = parseSpotifyLink(await expandSpotifyLink(body.url).catch(() => body.url));
            if (!link) {
              sendJson(res, 400, { error: "bad_spotify_url" });
              return;
            }
            // API keys when set (all songs, ISRC codes); otherwise, or when
            // the API refuses, the public embed page (no keys needed).
            let got = null;
            if (spotifyImportClient && link.kind === "playlist") {
              got = await fetchSpotifyPlaylist(spotifyImportClient, link.id).catch(() => null);
            }
            out = { source, ...(got || (await fetchSpotifyEmbed(link))) };
          } else if (source === "apple") {
            const ref = parseApplePlaylist(body.url);
            if (!ref) {
              sendJson(res, 400, { error: "bad_apple_url" });
              return;
            }
            out = {
              source,
              ...(await fetchApplePlaylist({
                ...ref,
                token: appleMusicToken,
              })),
            };
          } else if (source === "youtube" || source === "soundcloud") {
            if (!isAllowedMediaUrl(body.url)) {
              sendJson(res, 400, { error: "invalid_url" });
              return;
            }
            out = {
              source,
              ...(await flatPlaylistViaYtdlp(body.url, {
                limit: IMPORT_LIMIT,
                ytdlpBin: YTDLP_BIN,
                extraArgs: [...ytdlpNetArgs(), ...ytdlpCookieArgs()],
                // SoundCloud: every song's details (~0.4 s each), inside the
                // Iran door's 120 s.
                ...(source === "soundcloud" ? { full: true, timeoutMs: 105_000 } : {}),
              })),
            };
          } else {
            sendJson(res, 400, { error: "unsupported_url" });
            return;
          }
        } else {
          sendJson(res, 400, { error: "need_url_or_csv" });
          return;
        }
        sendJson(res, 200, out);
      } catch (e) {
        const status = e?.status || 502;
        sendJson(res, status, { error: e?.message || "import_fetch_failed" });
      }
      return;
    }
    // --- One song from a link on any music app (Spotify, Apple Music, Shazam,
    // Deezer, SoundCloud, YouTube, Tidal…): read it, match it to a video.
    if (req.method === "POST" && url.pathname === "/resolve-link") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 8_000).catch(() => ({}));
      try {
        sendJson(res, 200, blocks.flagMatches(await resolveLink(String(body?.url || body?.text || "").slice(0, 2000), {
          catalog,
          searchYtm: songSearchForMatch,
          ytdlpBin: YTDLP_BIN,
          ytdlpArgs: [...ytdlpNetArgs(), ...ytdlpCookieArgs()],
        })));
      } catch (e) {
        sendJson(res, e?.status || 502, { error: e?.message || "resolve_failed" });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/import/match") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 512_000).catch(() => ({}));
      const tracks = Array.isArray(body.tracks) ? body.tracks.slice(0, IMPORT_LIMIT) : [];
      try {
        const result = await matchTracks({
          tracks,
          catalog,
          searchYtm: songSearchForMatch,
        });
        sendJson(res, 200, blocks.flagMatches(result));
      } catch (e) {
        sendJson(res, 502, { error: e?.message || "import_match_failed" });
      }
      return;
    }

    // --- Invites: redeem a code (public, rate-limited per address).
    if (req.method === "GET" && url.pathname === "/invite/status") {
      sendJson(res, 200, { ...invites.status(), ...(verify?.features() ?? { sms: false, email: false }), signupQueue: signupQueueOn(req, { build: url.searchParams.get("build"), platform: url.searchParams.get("platform") }),
        googleLinkCode: !HOME_URL && googleVerifier.enabled && desktopGoogleOn() }); // /account/link/google takes a computer's code
      return;
    }
    if (req.method === "POST" && url.pathname === "/invite/redeem") {
      const ip = clientIp(req);
      if (redeemFailLimiter.full(ip)) {
        sendJson(res, 429, { error: "too_many_attempts" });
        return;
      }
      if (invites.registrationMode() === "disabled") {
        sendJson(res, 403, { error: "registration_disabled" });
        return;
      }
      const body = (await readBody(req, 2_000).catch(() => null)) || {};
      if (launchCodes?.get(body.code)) {
        // One code, many people: a uid of their own for each. Only home may
        // give places out, or two servers would go past the maximum.
        if (HOME_URL) {
          sendJson(res, 503, { error: "home_unreachable" });
          return;
        }
        const holder = optionalUser(req);
        const mine = launchCodes.placeOf(body.code, holder);
        if (mine && accounts.usernameOf(holder)) {
          sendJson(res, 409, { error: "has_account" });
          return;
        }
        // Sent again by the same device because the answer got lost: its place.
        const had = mine ? null : launchCodes.placeOfDevice(body.code, body.device);
        if (had?.refusal === "invite_used") {
          sendJson(res, 409, { error: "has_account" });
          return;
        }
        const refused = mine ? null : launchCodes.refusal(body.code, body.device);
        if (refused || (!mine && !had && launchPlaceLimiter.full(ip))) {
          sendJson(res, refused ? 403 : 429, { error: refused || "too_many_today" });
          return;
        }
        const uid = mine ? holder : launchCodes.claim(body.code, body.device);
        if (!mine && !had) launchPlaceLimiter.hit(ip);
        const since = Date.parse(launchCodes.placeOf(body.code, uid).created);
        sendJson(res, 200, { token: safety.issue(uid), name: null, accountBy: new Date(since + PLACE_KEEP_MS).toISOString() });
        return;
      }
      // An invite whose person has since made an account (username, Google,
      // phone) no longer logs in by itself: the code was a bearer key to the
      // account for anyone who ever saw it (admin invites never run out).
      // They sign in to the account instead. INVITE_REDEEM_ACCOUNTS=1: as before.
      const peeked = invites.peek(body.code);
      if (peeked && !peeked.disabled && accounts?.usernameOf(peeked.uid) && process.env.INVITE_REDEEM_ACCOUNTS !== "1") {
        redeemFailLimiter.hit(ip);
        sendJson(res, 409, { error: "has_account" });
        return;
      }
      // A one-time code sent again by the same device because the answer got
      // lost: its place again. Only by [device], a long random number the app
      // makes up: addresses and app names are shared by many people.
      const device = deviceNumber(body.device);
      const key = device && Repeats.key(device, "redeem", normalizeCode(body.code));
      const again = key && redeems.get(key);
      const entry = (again && peeked?.uid === again ? peeked : null) || invites.redeem(body.code);
      if (key && entry && !entry.disabled) redeems.keep(key, entry.uid);
      if (!entry || entry.disabled) redeemFailLimiter.hit(ip);
      if (!entry) {
        sendJson(res, 404, { error: "invalid_code" });
        return;
      }
      if (entry.disabled) {
        sendJson(res, 403, { error: "blocked" });
        return;
      }
      sendJson(res, 200, {
        token: safety.issue(entry.uid),
        name: entry.name,
      });
      return;
    }
    // --- Accounts (home only; mirrors forward /account/*).
    if (url.pathname.startsWith("/account/")) {
      const sub = url.pathname.slice("/account/".length);
      if (!accounts) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      // Admin: set a user's password (master token only; see set_password_cli.mjs).
      if (req.method === "POST" && sub === "admin/password") {
        if (!isMasterToken(req)) {
          sendJson(res, 403, { error: "forbidden" });
          return;
        }
        const body = await readBody(req, 8_000).catch(() => ({}));
        try {
          accounts.adminSetPassword({ username: body.username, newPassword: body.password });
          safety.limiter.clear(body.username);
          console.log(`[accounts] admin set the password of ${String(body.username).slice(0, 40)}`);
          sendJson(res, 200, { ok: true });
        } catch (e) {
          sendJson(res, 400, { error: e.message });
        }
        return;
      }
      const devicePost = sub === "devices/signout" || sub === "devices/signout-others";
      if ((req.method === "GET" && sub === "devices") || (req.method === "POST" && devicePost)) {
        if (!requireApiToken(req, res)) return;
        if (req.mpSession && !(devicePost ? deviceSignOutLimiter : deviceListLimiter).hit(req.mpUser)) {
          sendJson(res, 429, { error: "slow_down" });
          return;
        }
        const body = devicePost ? await readBody(req, 2_000).catch(() => ({})) : {};
        const r = await safety.route(sub, { session: req.mpSession, token: extractBearerOrHeader(req), body });
        if (r.status === 200) afterSignOut(sub, req.mpSession, body.id);
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, r.status, r.body);
        return;
      }
      if (req.method === "POST" && ["session/upgrade", "logout", "logout-all", "delete"].includes(sub)) {
        if (!requireApiToken(req, res)) return;
        if (sub === "delete" && !accountLimiter.hit(req.mpUser || clientIp(req))) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        const body = sub === "delete" ? await readBody(req, 8_000).catch(() => ({})) : {};
        const r = await safety.route(sub, { session: req.mpSession, token: extractBearerOrHeader(req), body });
        if (sub === "delete") dataCache.clear();
        if (r.status === 200) afterSignOut(sub, req.mpSession);
        sendJson(res, r.status, r.body);
        return;
      }
      // The bot check's puzzle (username sign-up without an invite code).
      if (req.method === "GET" && sub === "signup/challenge") {
        if (!challengeLimiter.hit(clientIp(req))) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, signupPow.issue({ hard: isUnknown(clientIp(req)) || signupDayLimiter.count(clientIp(req)) >= LIMITS.hardPowAfter }));
        return;
      }
      if (req.method === "POST" && CODE_ROUTES.includes(sub)) {
        if (!verify) {
          sendJson(res, 503, { error: "home_unreachable" });
          return;
        }
        if (!codeLimiter.hit(clientIp(req))) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        if ((sub.startsWith("phone/") || sub.startsWith("email/")) && !requireApiToken(req, res)) return;
        const body = await readBody(req, 8_000).catch(() => ({}));
        const r = await verify.route(sub, { body, uid: req.mpUser || optionalUser(req), session: req.mpSession, ip: clientIp(req), guesses: guessesOf(clientIp(req)) });
        sendJson(res, r.status, r.body);
        return;
      }
      if (req.method === "POST" && ["signup", "login", "recover", "register", "password", "recovery/rotate", "google", "google/desktop", "google/poll", "signup/poll", "link/google"].includes(sub)) {
        const ip = clientIp(req);
        const polling = sub === "google/poll" || sub === "signup/poll";
        const signingIn = sub === "login" || sub === "recover"; // only wrong ones count
        const own = ["signup", "password", "recovery/rotate", "link/google"].includes(sub);
        if (own && !requireApiToken(req, res)) return;
        const allowed = polling
          ? pollIpLimiter.hit(ip)
          : signingIn
            ? !loginFailLimiter.full(ip)
            : own
              ? accountLimiter.hit(req.mpUser || ip)
              : (sub === "register" ? registerLimiter : googleLimiter).hit(ip);
        if (!allowed) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        const body = (await readBody(req, 8_000).catch(() => null)) || {};
        if (polling && !pollTokenLimiter.hit(String(body.request || "").slice(0, 64))) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        // The same again after a lost answer (only what worked is remembered):
        // by the signed-in account, for a recovery by its secrets, or for a
        // sign-up with a code by the app's own number for its device, and only
        // while the password in it is the account's password. Logins are made
        // new, never remembered.
        const device = sub === "register" && body.inviteCode ? deviceNumber(body.device) : null;
        const who = sub === "recover" ? "recover" : ["signup", "password", "recovery/rotate"].includes(sub) ? req.mpUser : device;
        const once = who && Repeats.key(who, sub, device ? [normalizeCode(body.inviteCode), String(body.username).trim().toLowerCase(), body.password] : body);
        const before = once && repeats.get(once);
        if (before && !isBlocked(before.uid) && accounts.holds(before.uid, { password: body.newPassword ?? body.password, recoveryCode: before.answer.recoveryCode })) {
          sendJson(res, 200, { ...(before.login ? { token: safety.issue(before.uid) } : {}), ...before.answer });
          return;
        }
        const worked = (uid, { token, ...answer }) => {
          repeats.keep(once, { uid, login: Boolean(token), answer });
          sendJson(res, 200, { ...(token ? { token } : {}), ...answer });
        };
        if (sub === "register") {
          const r = passwordSignUp({
            body,
            ip,
            holderUid: optionalUser(req),
            accounts,
            invites,
            signups,
            safety,
            pow: signupPow,
            queueOn: signupQueueOn(req, body),
            codeLimiter: signupCodeLimiter,
            guesses: guessesOf(ip),
            ipDaily: signupDayLimiter,
            hardPowAfter: isUnknown(ip) ? 0 : LIMITS.hardPowAfter,
            isBlocked,
            isMirror: Boolean(HOME_URL),
            makeToken: (uid) => safety.issue(uid),
          });
          if (once && r.status === 200) worked(r.body.uid, r.body);
          else sendJson(res, r.status, r.body);
          return;
        }
        if (sub === "signup") {
          if (!req.mpUser) {
            sendJson(res, 400, { error: "no_user" });
            return;
          }
          try {
            const { recoveryCode } = accounts.signup({ username: body.username, password: body.password, uid: req.mpUser });
            invites.namePlace(req.mpUser, accounts.usernameOf(req.mpUser));
            worked(req.mpUser, {
              token: safety.issue(req.mpUser),
              username: accounts.usernameOf(req.mpUser),
              recoveryCode,
            });
          } catch (e) {
            const code = String(e.message);
            sendJson(res, code === "taken" || code === "has_account" ? 409 : 400, { error: code });
          }
          return;
        }
        if (sub === "password") {
          if (!req.mpUser) {
            sendJson(res, 400, { error: "no_user" });
            return;
          }
          try {
            const name = accounts.usernameOf(req.mpUser);
            const retryAfter = name ? safety.limiter.retryAfter(name) : 0;
            if (retryAfter) {
              sendJson(res, 429, { error: "too_many_attempts", retryAfter });
              return;
            }
            accounts.changePassword({
              uid: req.mpUser,
              currentPassword: body.currentPassword,
              newPassword: body.newPassword,
            });
            worked(req.mpUser, { ok: true });
          } catch (e) {
            const code = String(e.message);
            if (code === "wrong_password") safety.limiter.fail(accounts.usernameOf(req.mpUser));
            sendJson(res, code === "wrong_password" ? 401 : 400, { error: code });
          }
          return;
        }
        if (sub === "recovery/rotate") {
          if (!req.mpUser) {
            sendJson(res, 400, { error: "no_user" });
            return;
          }
          try {
            const name = accounts.usernameOf(req.mpUser);
            const retryAfter = name ? safety.limiter.retryAfter(name) : 0;
            if (retryAfter) {
              sendJson(res, 429, { error: "too_many_attempts", retryAfter });
              return;
            }
            const { recoveryCode } = accounts.rotateRecovery({ uid: req.mpUser, password: body.password });
            worked(req.mpUser, { recoveryCode });
          } catch (e) {
            const code = String(e.message);
            if (code === "wrong_password") safety.limiter.fail(accounts.usernameOf(req.mpUser));
            sendJson(res, code === "wrong_password" ? 401 : 400, { error: code });
          }
          return;
        }
        if (sub === "google/poll" || sub === "signup/poll") {
          const r = pollSignup({
            request: body.request,
            signups,
            accounts,
            isBlocked,
            makeToken: (uid) => safety.issue(uid),
          });
          sendJson(res, r.status, r.body);
          return;
        }
        if (sub === "google" || sub === "google/desktop" || sub === "link/google") {
          let idToken = String(body.idToken || "");
          if (sub === "link/google" && !idToken && body.code !== undefined) {
            const r = req.mpUser ? await googleLink.byCode(req.mpSession || { uid: req.mpUser }, body) : { status: 400, body: { error: "no_user" } };
            sendJson(res, r.status, r.body);
            return;
          }
          if (sub === "google/desktop") {
            const x = await exchangeDesktopCode(body);
            if (x.error) {
              sendJson(res, x.status, { error: x.error });
              return;
            }
            idToken = x.idToken;
          }
          if (!googleVerifier.enabled) {
            sendJson(res, 404, { error: "google_disabled" });
            return;
          }
          const verified = await googleVerifier.verify(idToken);
          if (!verified) {
            sendJson(res, 401, { error: "bad_google_token" });
            return;
          }
          if (sub === "link/google") {
            if (!req.mpUser) {
              sendJson(res, 400, { error: "no_user" });
              return;
            }
            const r = googleLink.link(req.mpSession || { uid: req.mpUser }, body, verified);
            sendJson(res, r.status, r.body);
            return;
          }
          // Login or register with Google.
          const r = googleSignIn({
            verified,
            inviteCode: body.inviteCode,
            device: body.device,
            holderUid: optionalUser(req),
            codeLimiter: signupCodeLimiter,
            guesses: guessesOf(ip),
            accounts,
            invites,
            signups,
            isMirror: Boolean(HOME_URL),
            isBlocked,
            makeToken: (uid) => safety.issue(uid),
          });
          if (r.status === 200) safety.noteGoogleLogin(r.body.token);
          sendJson(res, r.status, r.body);
          return;
        }
        const waiting = sub === "login" ? pendingLogin({ body, accounts, signups, safety, isMirror: Boolean(HOME_URL) }) : null;
        if (waiting) {
          if (waiting.status === 401) loginFailLimiter.hit(ip);
          sendJson(res, waiting.status, waiting.body);
          return;
        }
        const tried = safety.attempt(body.username, () =>
          sub === "login"
            ? accounts.login({ username: body.username, password: body.password })
            : accounts.recover({ username: body.username, recoveryCode: body.recoveryCode, newPassword: body.newPassword }),
        );
        if (tried.status) {
          sendJson(res, tried.status, tried.body);
          return;
        }
        const { uid } = tried;
        if (!uid) {
          loginFailLimiter.hit(ip);
          sendJson(res, 401, { error: sub === "login" ? "wrong_login" : "wrong_recovery" });
          return;
        }
        if (isBlocked(uid)) {
          sendJson(res, 403, { error: "blocked", ...(safety.isDeleting(uid) ? { deleting: true } : {}) });
          return;
        }
        const username = accounts.usernameOf(uid);
        const answer = { token: safety.issue(uid), username, ...(sub === "login" ? { uid } : {}) };
        if (once) worked(uid, answer);
        else sendJson(res, 200, answer);
        return;
      }
      // Per-user invite wallet.
      if (sub === "invites" && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
        if (!requireApiToken(req, res)) return;
        if (!req.mpUser) {
          sendJson(res, 400, { error: "no_user" });
          return;
        }
        if (req.method === "GET") {
          const described = describeInvites(invites.listByCreator(req.mpUser), {
            usernameOf: (uid) => accounts.usernameOf(uid),
            lastSeen: (uid) => usage.summary(uid).lastSeen,
            base: SONG_LINK_BASE,
          });
          sendJson(res, 200, {
            quota: invites.quotaOf(req.mpUser),
            remaining: invites.remainingQuota(req.mpUser),
            mode: invites.registrationMode(),
            invites: described,
            reward: planGifts?.summary(req.mpUser, { on: inviteRewardsOn(req.mpUser) }) || { on: false },
          });
          return;
        }
        if (req.method === "POST") {
          if (!accountLimiter.hit(req.mpUser)) {
            sendJson(res, 429, { error: "too_many_attempts" });
            return;
          }
          const body = await readBody(req, 2_000).catch(() => ({}));
          try {
            // [id]: the app's own number for this tap, so a repeat makes no second invite.
            const key = typeof body.id === "string" && body.id.length >= 8 ? Repeats.key(req.mpUser, sub, body) : null;
            const before = key && repeats.get(key);
            const made = (before && invites.peek(before.code)?.createdBy === req.mpUser ? before : null) || invites.createForUser(req.mpUser, body.name);
            if (key) repeats.keep(key, made);
            sendJson(res, 200, { ...made, link: `${SONG_LINK_BASE}/i/${linkCode(made.code)}` });
          } catch (e) {
            const code = String(e.message);
            sendJson(res, code === "quota_exhausted" ? 403 : 400, { error: code });
          }
          return;
        }
        // DELETE ?code=
        const code = String(url.searchParams.get("code") || "");
        try {
          const e = invites.revokeByCreator(code, req.mpUser);
          sendJson(res, e ? 200 : 404, e || { error: "not_found" });
        } catch (e) {
          sendJson(res, 409, { error: String(e.message) });
        }
        return;
      }
      // The username: when it may change, whether a name is free, the change.
      if (sub === "username" && (req.method === "GET" || req.method === "POST")) {
        if (!requireApiToken(req, res)) return;
        const uid = req.mpUser;
        if (!uid || !accounts.usernameOf(uid)) {
          sendJson(res, 403, { error: "no_account" });
          return;
        }
        res.setHeader("Cache-Control", "private, no-store");
        if (req.method === "GET") {
          const name = url.searchParams.get("name");
          if (name == null) {
            sendJson(res, 200, { username: accounts.usernameOf(uid), ...accounts.usernameInfo(uid) });
            return;
          }
          if (!usernameCheckLimiter.hit(uid)) {
            sendJson(res, 429, { error: "too_many_attempts" });
            return;
          }
          sendJson(res, 200, { name: String(name).trim().toLowerCase().replace(/^@/, "").slice(0, 40), ...accounts.checkUsername(uid, String(name).slice(0, 40)) });
          return;
        }
        if (!usernameChangeLimiter.hit(uid)) {
          sendJson(res, 429, { error: "too_many_attempts" });
          return;
        }
        const body = await readBody(req, 2_000).catch(() => null);
        if (!body || typeof body.username !== "string") {
          sendJson(res, 400, { error: "bad_body" });
          return;
        }
        try {
          const r = accounts.rename(uid, body.username.slice(0, 40));
          try {
            publicPlaylists?.renameOwner(uid, r.username);
          } catch (e) {
            console.error("[accounts] rename playlists", e.message);
          }
          console.log(`[accounts] ${uid} changed username @${r.previous} -> @${r.username}`);
          sendJson(res, 200, { ...r, ...accounts.usernameInfo(uid) });
        } catch (e) {
          const code = String(e.message);
          const status = { bad_username: 400, reserved: 409, taken: 409, same: 400, too_soon: 429, no_account: 403 }[code];
          if (!status) console.error("[accounts] rename", e);
          sendJson(res, status || 500, { error: status ? code : "failed", ...(e.nextChangeAt ? { nextChangeAt: e.nextChangeAt } : {}) });
        }
        return;
      }
      if (sub === "me" && req.method === "GET") {
        if (!requireApiToken(req, res)) return;
        const username = req.mpUser ? accounts.usernameOf(req.mpUser) : null;
        const u = username ? accounts.profile(username) : null;
        const asker = { build: url.searchParams.get("build"), platform: url.searchParams.get("platform") };
        if (username && asker.build) lastApp.set(req.mpUser, asker);
        giveGifts(req.mpUser, asker);
        sendJson(res, 200, {
          username,
          googleEmail: u?.googleEmail || null,
          googleLinked: Boolean(u?.googleSub),
          phone: u?.phone || null,
          email: u?.email || null,
          name: u?.displayName || null,
          picture: u?.picture || null,
          hasPassword: u ? u.hasPassword : false,
          createdAt: u?.createdAt || null,
          ...accounts.access(req.mpUser), // group and plan
          limits: limitsOf(req.mpUser, asker), // {} while free_limits is off
          // What Plus would give, so the app never states a number of its own.
          plusLimits: limitsOf(req.mpUser, { ...asker, plan: "plus" }),
          freeLimits: limitsOf(req.mpUser, { ...asker, plan: "free" }),
          ...(username && photosShown(req.mpUser, asker) ? { photos: profilePhotos.list(req.mpUser), friends: { waiting: friends.waiting(req.mpUser), songs: friends.songs.unseen(req.mpUser), ...friends.talks.counts(req.mpUser), ...(friends.privacy.chosen(req.mpUser) ? { chosen: true } : {}) } } : {}),
          inviteRemaining: req.mpUser ? invites.remainingQuota(req.mpUser) : 0,
          // Only the switches that are on (?build=&platform= from the app).
          features: featureFlags.evaluate({
            uid: req.mpUser || null,
            username,
            group: req.mpUser && accounts ? accounts.access(req.mpUser).group : "everyone",
            build: url.searchParams.get("build"),
            platform: url.searchParams.get("platform"),
          }),
          ...(username ? { usernameChange: accounts.usernameInfo(req.mpUser) } : {}),
        });
        return;
      }
      // The account's photo album (its friends see it too, with ?user=) and friends.
      if (sub === "photos" || sub === "photo" || sub === "friends" || sub === "friends/find" || sub === "friends/now" || sub === "friends/invite" || sub === "friends/songs" || sub === "friends/person" || sub === "friends/show" || sub === "photo/report" || friendRouteOn(req, sub)) {
        if (!requireApiToken(req, res)) return;
        const uid = req.mpUser;
        if (!uid || !accounts.usernameOf(uid)) {
          sendJson(res, 403, { error: "no_account" });
          return;
        }
        if (!photosOn(uid)) {
          sendJson(res, 403, { error: "not_enabled" });
          return;
        }
        res.setHeader("Cache-Control", "private, no-store");
        // For an app that reads only what changed (?news=1): the word of the list it gets.
        const withNews = url.searchParams.get("news") === "1" && switchOn("friends_new_look", uid);
        const markOf = (part) => (withNews ? { mark: friends.marks(uid)[part] } : {});
        if (["friends/talk", "friends/react", "friends/writing"].includes(sub)) {
          await handleTalkRoutes({
            req, res, url, sub, uid, friends, presence, readBody, sendJson, open: photosOn,
            extras: switchOn("chat_extras", uid),
            flag: (tracks) => blocks.flag(tracks),
            changed: (who) => connect.look(who),
            reportSong: (u, id) => reportWords(u, id, clientIp(req)),
            report: contentReports && ((r) => keepReport(r, clientIp(req))),
            wrote: (to) => push?.happened(to, "messages", { from: uid }),
            looked: (who) => push?.read(who),
            send: (body) => sendPacked(req, res, body),
          });
          return;
        }
        // Friends listening now, and asking one of them into a room.
        if (sub === "friends/now") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "method" });
            return;
          }
          const list = [];
          const sources = friendSources(uid);
          for (const id of friends.ids(uid)) {
            const now = photosOn(id) && friends.privacy.playing(id, uid, sources);
            const username = now && accounts.usernameOf(id);
            if (username) list.push({ username, ...now });
          }
          sendJson(res, 200, { friends: list, ...(withNews ? { news: friendNews(uid) } : {}) });
          return;
        }
        if (sub === "friends/invite") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "method" });
            return;
          }
          const body = await readBody(req, 2_000).catch(() => null);
          if (body?.answered === true) {
            inviteAnswered(uid, String(body.room || ""), typeof body.device === "string" ? body.device : null);
            sendJson(res, 200, { ok: true });
            return;
          }
          const to = friends.friendUid(uid, body?.user);
          const room = typeof body?.room === "string" ? getJam(body.room) : null;
          // Only into a room one is in.
          const inside = room && (room.host === uid || (room.seats && Object.hasOwn(room.seats, uid) && room.seats[uid].at > 0));
          if (!to || !photosOn(to) || !inside) {
            sendJson(res, 404, { error: to ? "room_not_found" : "not_found" });
            return;
          }
          const username = accounts.usernameOf(uid);
          let asked = false;
          try {
            asked = friendsNow.invite(uid, to, { room: room.roomId, user: username, name: accounts.profile(username).displayName || null });
          } catch {
            sendJson(res, 429, { error: "too_many" });
            return;
          }
          // Now, if an app of theirs is waiting; else when one next checks in
          // (a resting phone's queue is dropped after a while).
          if (connect.listening(to)) for (const i of friendsNow.take(to)) connect.push(to, "invite", i);
          if (asked) push?.happened(to, `room:${room.roomId}`, { from: uid });
          sendJson(res, 200, { ok: true });
          return;
        }
        // Songs friends sent: the list, sending one, and "seen" / "remove".
        if (sub === "friends/songs") {
          const songs = friends.songs;
          const talking = switchOn("direct_messages", uid);
          if (req.method === "POST") {
            // 200 letters can be long: a joined emoji alone takes 25 bytes.
            const body = (await readBody(req, talking ? 20_000 : 4_000).catch(() => null)) || {};
            if (body.action === "send") {
              const to = friends.friendUid(uid, body.user);
              if (!to || !photosOn(to)) {
                sendJson(res, 404, { error: "not_found" });
                return;
              }
              if (blocks.isTrack(body.song)) {
                sendJson(res, 400, { error: "bad_song" });
                return;
              }
              let sent = false;
              try {
                sent = songs.send(uid, to, body.song, body.note, talking ? { replyTo: body.reply_to, cid: body.cid } : {});
              } catch (e) {
                const status = { bad_song: 400, too_many: 429 }[e.message];
                if (!status) console.error("[friends] song", e);
                sendJson(res, status || 500, { error: status ? e.message : "failed" });
                return;
              }
              // As with invites: now if an app waits, else at its next check-in.
              if (connect.listening(to)) for (const s of songs.take(to)) connect.push(to, "song", s);
              for (const who of [uid, to]) connect.look(who);
              if (sent && !songs.mutes(to).has(uid)) push?.happened(to, "songs", { from: uid });
              sendJson(res, 200, { ok: true });
              return;
            }
            if (body.action === "seen") songs.see(uid, body.id);
            else if (body.action === "remove") songs.remove(uid, body.id);
            else {
              sendJson(res, 400, { error: "bad_action" });
              return;
            }
            connect.look(uid);
            push?.changed(uid);
          } else if (req.method !== "GET") {
            sendJson(res, 405, { error: "method" });
            return;
          }
          // Reactions on what they sent, not looked at yet (the card "For you").
          const news = switchOn("song_reactions", uid) ? { reactions: friends.talks.news(uid) } : {};
          // The thread with one friend, or all threads in short.
          if (req.method === "GET" && talking) {
            const flagged = (l) => {
              const tracks = blocks.flag(l.map((s) => s.track));
              return l.map((s, i) => ({ ...s, track: tracks[i] }));
            };
            if (url.searchParams.has("with")) {
              const other = friends.friendUid(uid, url.searchParams.get("with"));
              if (!other || !photosOn(other)) {
                sendJson(res, 404, { error: "not_found" });
                return;
              }
              const talk = songs.thread(uid, other);
              sendJson(res, 200, { talk: { ...talk, songs: flagged(talk.songs) } });
              return;
            }
            if (url.searchParams.get("threads") === "1") {
              sendJson(res, 200, { threads: songs.threadList(uid).map((t) => ({ ...t, songs: flagged(t.songs) })), ...news });
              return;
            }
          }
          const list = songs.list(uid);
          const tracks = blocks.flag(list.map((s) => s.track));
          sendJson(res, 200, { songs: list.map((s, i) => ({ ...s, track: tracks[i] })), unseen: songs.unseen(uid), ...markOf("songs"), ...news });
          return;
        }
        // What this account shows its friends.
        if (sub === "friends/show") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "method" });
            return;
          }
          const body = (await readBody(req, 1_000).catch(() => null)) || {};
          if (typeof body.artists !== "boolean") sendJson(res, 400, { error: "bad_body" });
          else sendJson(res, 200, friends.songs.show(uid, { artists: body.artists }));
          return;
        }
        // A friend's page: what plays now, their top artists (null: not
        // shown to friends) and public playlists, as they chose.
        if (sub === "friends/person") {
          const other = req.method === "GET" ? friends.friendUid(uid, url.searchParams.get("user")) : null;
          if (!other || !photosOn(other)) {
            sendJson(res, 404, { error: "not_found" });
            return;
          }
          sendJson(res, 200, { username: accounts.usernameOf(other), ...friends.privacy.page(other, uid, friendSources(uid)) });
          return;
        }
        // Who sees what (see friend_privacy.js): the owner's own choices.
        if (sub === "friends/privacy") {
          if (req.method === "GET") sendJson(res, 200, friends.privacy.get(uid));
          else if (req.method === "POST") {
            const body = (await readBody(req, 40_000).catch(() => null)) || {};
            try {
              sendJson(res, 200, friends.privacy.change(uid, body));
            } catch (e) {
              if (e.message !== "too_many") console.error("[friends] privacy", e);
              sendJson(res, e.message === "too_many" ? 429 : 500, { error: e.message === "too_many" ? "too_many" : "failed" });
            }
          } else sendJson(res, 405, { error: "method" });
          return;
        }
        // "See what Sara sees": one's own things, as that friend gets them.
        if (sub === "friends/preview") {
          const other = req.method === "GET" ? friends.friendUid(uid, url.searchParams.get("user")) : null;
          if (!other) sendJson(res, 404, { error: "not_found" });
          else if (!friends.privacy.reading.hit(uid)) sendJson(res, 429, { error: "too_many" });
          else sendJson(res, 200, { me: friends.card(uid, other), ...friends.privacy.page(uid, other, friendSources(uid)) });
          return;
        }
        if (sub === "friends" || sub === "friends/find") {
          const find = sub === "friends/find";
          try {
            if (req.method === "GET") {
              sendJson(res, 200, find
                ? friends.find(uid, { user: url.searchParams.get("user"), code: url.searchParams.get("code") })
                : { ...friends.list(uid), ...markOf("people") });
            } else if (req.method === "POST" && !find) {
              const body = await readBody(req, 2_000).catch(() => null);
              const act = body && typeof body === "object" ? body : {};
              const list = tellingFriend(friends.whom(act), () => friends.act(uid, act));
              if (body.action === "block") jamAfterBlock(uid);
              sendJson(res, 200, { ...list, ...markOf("people") });
            } else sendJson(res, 405, { error: "method" });
          } catch (e) {
            const code = String(e.message);
            const status = { not_found: 404, too_many: 429, too_many_sent: 409, list_full: 409, their_list_full: 409, you_blocked: 409, no_request: 409, yourself: 400, bad_action: 400 }[code];
            if (!status) console.error("[friends]", e);
            sendJson(res, status || 500, { error: status ? code : "failed" });
          }
          return;
        }
        if (sub === "photo/report") {
          if (req.method !== "POST") {
            sendJson(res, 405, { error: "method" });
            return;
          }
          const body = await readBody(req, 2_000).catch(() => null);
          try {
            if (friends.report(uid, body && typeof body === "object" ? body : {})) {
              notifyTelegram(`🚩 A public photo of @${body.user} was reported (${body.reason}). Dashboard → Photos`).catch(() => {});
            }
            sendJson(res, 200, { ok: true });
          } catch (e) {
            const code = String(e.message);
            const status = { not_found: 404, bad_reason: 400, too_many: 429 }[code];
            if (!status) console.error("[photos] report", e);
            sendJson(res, status || 500, { error: status ? code : "failed" });
          }
          return;
        }
        if (sub === "photo") {
          const user = url.searchParams.get("user");
          const owner = user ? friends.photoOwner(uid, user, String(url.searchParams.get("id") || "")) : uid;
          const jpg = req.method === "GET" && owner && photosOn(owner) ? profilePhotos.read(owner, String(url.searchParams.get("id") || "")) : null;
          if (!jpg) {
            sendJson(res, 404, { error: "not_found" });
            return;
          }
          res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpg.length, "X-Content-Type-Options": "nosniff" });
          res.end(jpg);
          return;
        }
        try {
          let out;
          if (req.method === "GET") out = profilePhotos.list(uid);
          else if (req.method === "POST") {
            const body = (await readBody(req, 600_000)) || {};
            out = typeof body.image === "string"
              ? profilePhotos.add(uid, Buffer.from(body.image, "base64"), { after: body.after })
              : profilePhotos.set(uid, body);
          } else if (req.method === "DELETE") out = profilePhotos.remove(uid, String(url.searchParams.get("id") || ""));
          else {
            sendJson(res, 405, { error: "method" });
            return;
          }
          sendJson(res, 200, out);
        } catch (e) {
          const code = String(e.message);
          const status = { not_found: 404, album_full: 409, too_many: 429, no_room: 507, bad_image: 400, bad_visibility: 400, body_too_large: 400 }[code];
          if (!status) console.error("[photos]", e);
          sendJson(res, status || 500, { error: status ? code : "failed" });
        }
        return;
      }
      // The newest build for this account's group (testers get theirs first).
      if (sub === "update" && req.method === "GET") {
        if (!requireApiToken(req, res)) return;
        const m = updateFor({
          dir: joinPath(SHARES_DIR, "app"),
          group: accounts.access(req.mpUser).group,
          platform: String(url.searchParams.get("platform") || ""),
        });
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, m ? 200 : 404, m || { error: "no_release" });
        return;
      }
      if (sub === "profile" && req.method === "POST") {
        if (!requireApiToken(req, res)) return;
        if (!req.mpUser || !accounts.usernameOf(req.mpUser)) {
          sendJson(res, 403, { error: "no_account" });
          return;
        }
        const body = await readBody(req, 2_000).catch(() => null);
        if (!body || typeof body.name !== "string") {
          sendJson(res, 400, { error: "bad_body" });
          return;
        }
        sendJson(res, 200, accounts.setDisplayName(req.mpUser, body.name));
        return;
      }
      if (sub === "data" && (req.method === "GET" || req.method === "PUT")) {
        if (!requireApiToken(req, res)) return;
        if (!req.mpUser || !accounts.usernameOf(req.mpUser)) {
          sendJson(res, 403, { error: "no_account" });
          return;
        }
        if (req.method === "GET") {
          sendJson(res, 200, accounts.getData(req.mpUser));
          return;
        }
        // Too big by its own word: it is read to its end (an app that is still
        // sending doesn't see an answer) and told so, or it would try for ever.
        if (await tooLong(req, 2_500_000)) {
          sendJson(res, 413, { error: "too_big" });
          return;
        }
        const body = await readBody(req, 2_500_000).catch(() => null);
        if (!body || !("data" in body)) {
          sendJson(res, 400, { error: "bad_body" });
          return;
        }
        try {
          sendJson(res, 200, { updatedAt: accounts.putData(req.mpUser, body.data, Date.now(), { basedOn: typeof body.basedOn === "number" ? body.basedOn : null }) });
        } catch (e) {
          if (e.message === "changed") {
            sendJson(res, 409, { error: "changed" });
            return;
          }
          sendJson(res, 413, { error: "too_big" });
          return;
        }
        try {
          friends?.saveFace(req.mpUser, body.data);
        } catch (e) {
          console.error("[friends] face", e);
        }
        return;
      }
      if (sub === "history" && (req.method === "GET" || req.method === "POST")) {
        if (!requireApiToken(req, res)) return;
        if (!playHistory || !req.mpUser || !accounts.usernameOf(req.mpUser)) {
          sendJson(res, 403, { error: "no_account" });
          return;
        }
        if (req.method === "GET") {
          sendJson(res, 200, playHistory.since(req.mpUser, Number(url.searchParams.get("since")) || 0));
          return;
        }
        const body = await readJsonMaybeGzip(req, 3_000_000).catch(() => null);
        if (!Array.isArray(body?.plays) || body.plays.length > 5000) {
          sendJson(res, 400, { error: "bad_body" });
          return;
        }
        sendJson(res, 200, { changed: playHistory.add(req.mpUser, body.plays), now: Date.now() });
        try {
          planGifts?.listened(req.mpUser, inviteRewardsOn);
        } catch (e) {
          console.error("[gifts]", e.message);
        }
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/app/revoked.json") {
      sendJson(res, 200, { uids: invites.disabledUids(), ...revocations.payload() });
      return;
    }
    // --- Feedback from the app (signed-in users; stored on this server).
    if (req.method === "POST" && url.pathname === "/feedback") {
      if (!requireApiToken(req, res)) return;
      const body = await readJsonMaybeGzip(req, 400_000).catch(() => null);
      const text = typeof body?.text === "string" ? body.text.trim().slice(0, 5000) : "";
      if (!text) {
        sendJson(res, 400, { error: "empty" });
        return;
      }
      // The account's @name first: invite names are often just "Friend".
      const handle = req.mpUser ? accounts?.usernameOf(req.mpUser) : null;
      const who = req.mpUser
        ? (handle ? `@${handle}` : invites.list().find((e) => e.uid === req.mpUser)?.name || req.mpUser)
        : "owner";
      const entry = {
        at: new Date().toISOString(),
        from: who,
        uid: req.mpUser || null,
        text,
        version: String(body.version || "").slice(0, 40),
        platform: String(body.platform || "").slice(0, 40),
        log: typeof body.log === "string" ? body.log.slice(0, 200_000) : null,
      };
      const dir = joinPath(SHARES_DIR, "feedback");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        joinPath(dir, `${entry.at.replace(/[:.]/g, "-")}-${req.mpUser || "owner"}.json`),
        JSON.stringify(entry, null, 1),
      );
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/feedback") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const dir = joinPath(SHARES_DIR, "feedback");
      let files = [];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().reverse();
      } catch {
        // none yet
      }
      const limit = Math.min(Number(url.searchParams.get("limit")) || 30, 200);
      sendJson(res, 200, {
        feedback: files.slice(0, limit).map((f) => {
          try {
            return { file: f, ...JSON.parse(readFileSync(joinPath(dir, f), "utf8")) };
          } catch {
            return { file: f, error: "unreadable" };
          }
        }),
      });
      return;
    }

    // --- Audio analysis: analyzer containers (any server) lease songs from home,
    // fetch the stored audio and post results. Same credential as the archive
    // workers (MUSIC_API_TOKEN).
    if (url.pathname.startsWith("/analysis/")) {
      await handleAnalysis({ req, res, url, catalog, archive, isMaster: serverHas(req, "analysis"), readBody, sendJson });
      return;
    }

    // --- Paid plans (home only; mirrors forward these and never answer them).
    if (url.pathname === "/pay" || url.pathname.startsWith("/pay/")) {
      await handlePay({
        req,
        res,
        url,
        payments,
        ip: clientIp(req),
        sendJson,
        authUser: () => (requireApiToken(req, res) ? req.mpUser || null : false),
        serverCaller: () => req.mpServer || null,
      });
      return;
    }
    if (url.pathname.startsWith("/admin/api/pay/")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      await handlePayAdmin({ req, res, url, payments, sendJson });
      return;
    }

    // --- Listeners' own songs (home only; mirrors forward these).
    if (url.pathname === "/uploads" || url.pathname.startsWith("/uploads/")) {
      if (!requireApiToken(req, res)) return;
      const answer = url.pathname === "/uploads/public/search" ? (r, status, body) => sendJson(r, status, blocks.hide(body)) : sendJson;
      await handleUploads({ req, res, url, uploads, archive, uid: req.mpUser || null, planSongs: limitsOf(req.mpUser).uploadsSongs, readBody, sendJson: answer });
      return;
    }

    // --- The Iran storage server filling its song cache (own key, PREFILL_KEY).
    if (url.pathname.startsWith("/prefill/")) {
      await handlePrefill({ req, res, url, catalog, archive, key: process.env.PREFILL_KEY || "", isMaster: serverHas(req, "prefill"), sendJson });
      return;
    }

    // --- Song archive: what the other servers ask the home server.
    if (req.method === "POST" && url.pathname.startsWith("/archive/")) {
      if (!serverHas(req, "archive")) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!catalog) {
        sendJson(res, 404, { error: "no_archive" });
        return;
      }
      const body = await readBody(req, 500_000).catch(() => ({}));
      if (url.pathname === "/archive/sync-events") {
        const id = String(body.uid || "").toLowerCase();
        const lines = (Array.isArray(body.lines) ? body.lines : []).filter((l) => typeof l === "string" && l.length < 2000).slice(0, 500);
        if (!/^[a-f0-9]{16,40}$/.test(id)) {
          sendJson(res, 400, { error: "invalid_uid" });
          return;
        }
        const forUser = typeof body.user === "string";
        storeSyncLines(id, lines, forUser ? body.user : body.owner === true ? ownerUid() : null, { restrict: forUser });
        sendJson(res, 200, { ok: true, stored: lines.length });
        return;
      }
      if (url.pathname === "/archive/ytm-lyrics") {
        // For a mirror YouTube Music answers with nothing (see /lyrics/ytmusic).
        const id = String(body.id || "");
        sendJson(res, 200, { lyrics: /^[\w-]{11}$/.test(id) ? await ytmLyrics(id).catch(() => null) : null });
        return;
      }
      if (url.pathname === "/archive/sync-delete") {
        const id = String(body.uid || "").toLowerCase();
        const owner = readSyncLinks()[id];
        if (/^[a-f0-9]{16,40}$/.test(id) && (typeof body.user !== "string" || !owner || owner === body.user)) {
          rmSync(joinPath(SHARES_DIR, "users", `${id}.jsonl`), { force: true });
          unlinkSyncUser(id);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/archive/video-report") {
        sendJson(res, 200, await reportVideo(String(body.id || "")));
        return;
      }
      const out = await handleHomeRoute(url.pathname, body, { catalog, peers: healthyPeers, resolveVideo });
      sendJson(res, out ? 200 : 404, out || { error: "not_found" });
      return;
    }
    // --- Catalog sync between servers (master token only): this server's
    // own changes after ?since=, and where it stands.
    // The blocked songs, for mirrors (pullBlocked).
    if (handleBlockedSync({ req, res, url, blocks: catalog?.blocked, isPeer: (r) => serverHas(r, "sync"), sendJson })) return;
    const smallSync = /^\/sync\/([a-z]+)\/(changes|status)$/.exec(url.pathname);
    if (req.method === "GET" && smallSync && smallFeeds.has(smallSync[1])) {
      if (!serverHas(req, "sync")) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const { feed, db } = smallFeeds.get(smallSync[1]);
      if (smallSync[2] === "status") {
        sendJson(res, 200, { origin: SYNC_ORIGIN, lastSeq: feed.lastSeq(), positions: syncPositions(db), lastPull: syncState[smallSync[1]] || null });
        return;
      }
      const rows = feed.read(Math.max(0, Number(url.searchParams.get("since")) || 0));
      const last = feed.lastSeq();
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "X-Sync-Origin": SYNC_ORIGIN,
        "X-Sync-Last": String(last),
        "X-Sync-More": rows.length && rows[rows.length - 1].seq < last ? "1" : "0",
      });
      res.end(encodeRows(rows));
      return;
    }
    if (req.method === "GET" && /^\/sync\/catalog\/(changes|status|snapshot)$/.test(url.pathname)) {
      if (!serverHas(req, "sync")) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!catalogFeed) {
        sendJson(res, 404, { error: "no_catalog" });
        return;
      }
      if (url.pathname === "/sync/catalog/snapshot") {
        // A whole copy for a new server (made every 6 h; it carries its sync
        // positions in its meta table). gzip on the wire.
        const file = joinPath(SHARES, "catalog", "catalog-snapshot.db");
        let st;
        try {
          st = statSync(file);
        } catch {
          sendJson(res, 404, { error: "no_snapshot" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Encoding": "gzip",
          "X-Snapshot-Bytes": String(st.size),
          "X-Snapshot-At": String(Math.round(st.mtimeMs)),
          "X-Sync-Origin": SYNC_ORIGIN,
        });
        const gz = createGzip({ level: 1 });
        createReadStream(file).on("error", () => res.destroy()).pipe(gz).pipe(res);
        res.on("close", () => gz.destroy());
        return;
      }
      if (url.pathname === "/sync/catalog/status") {
        sendJson(res, 200, {
          origin: SYNC_ORIGIN, role: catalog ? "home" : "copy", lastSeq: catalogFeed.lastSeq(), firstSeq: catalogFeed.firstSeq(),
          positions: syncPositions(syncDb.db), lastPull: syncState.last, lastPullAt: syncState.at || null,
        });
        return;
      }
      const since = Math.max(0, Number(url.searchParams.get("since")) || 0);
      const first = catalogFeed.firstSeq();
      // Further behind than the outbox keeps: the peer needs a fresh copy.
      if (first > 1 && since < first - 1) {
        sendJson(res, 410, { error: "too_far_behind", firstSeq: first });
        return;
      }
      const rows = catalogFeed.read(since);
      const last = catalogFeed.lastSeq();
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "X-Sync-Origin": SYNC_ORIGIN,
        "X-Sync-Last": String(last),
        "X-Sync-More": rows.length && rows[rows.length - 1].seq < last ? "1" : "0",
      });
      res.end(encodeRows(rows));
      return;
    }

    // --- The app's next song: get it onto this server's disk before it plays.
    if (req.method === "POST" && url.pathname === "/warm") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 2_000).catch(() => ({}));
      const id = String(body.id || "").replace(/^yt_/, "");
      sendJson(res, 200, { state: archive && !blocks.has(id) ? archive.warm(id) : "off" });
      return;
    }

    // --- Which songs are archived (start straight from the channel): the app's badge.
    if (req.method === "POST" && url.pathname === "/archived") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 20_000).catch(() => ({}));
      const ids = (Array.isArray(body.ids) ? body.ids : []).map((id) => String(id).replace(/^yt_/, ""));
      if (!archive) {
        sendJson(res, 200, { ids: [] });
        return;
      }
      const out = await archive.archived(ids).catch(() => null);
      sendJson(res, out ? 200 : 503, out ? archivedAnswer(syncDb, out, ids.slice(0, 200)) : { error: "home_unreachable" });
      return;
    }

    // --- Lyrics one listener found, for everyone (kept in the home catalog).
    // --- A listener's lyric timing fix (shift or tapped line by line).
    if (req.method === "POST" && url.pathname === "/lyrics/timing") {
      if (!requireApiToken(req, res)) return;
      const uid = req.mpUser || null;
      const body = await readBody(req, 500_000).catch(() => ({}));
      const id = String(body.id ?? "").replace(/^yt_/, "");
      if (!uid || !/^[A-Za-z0-9_-]{11}$/.test(id) || !archive) {
        sendJson(res, uid ? 400 : 403, { error: uid ? "invalid_params" : "user_needed" });
        return;
      }
      try {
        const r = await archive.home.timingSubmit({
          videoId: id, uid, who: accounts?.usernameOf?.(uid) || null, title: body.title, artist: body.artist,
          kind: body.kind, shiftMs: Number(body.shiftMs), lyrics: body.lyrics,
        });
        console.log(`[lyrics] timing ${id} from ${uid.slice(0, 6)} -> ${r.status}`);
        sendJson(res, 200, r);
      } catch (e) {
        const code = ["bad_lyrics", "not_timed", "too_many", "no_change", "rejected_lyrics"].includes(e.message) ? e.message : "home_unreachable";
        sendJson(res, code === "home_unreachable" ? 502 : code === "too_many" ? 429 : 400, { error: code });
      }
      return;
    }

    if (url.pathname === "/lyrics/song" || url.pathname === "/lyrics/song/reject") {
      if (!requireApiToken(req, res)) return;
      const raw = req.method === "GET" ? url.searchParams.get("id") : null;
      const body = req.method === "GET" ? {} : await readBody(req, 500_000).catch(() => ({}));
      const id = String(raw ?? body.id ?? "").replace(/^yt_/, "");
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_params" });
        return;
      }
      if (!archive) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      try {
        if (req.method === "GET" && url.pathname === "/lyrics/song") {
          // A listener's own timing fix (not accepted yet) comes first, for them.
          const mine = req.mpUser ? await archive.home.timingMine(id, req.mpUser).catch(() => null) : null;
          const entry = mine ? null : await archive.home.lyricsGet(id);
          const found = lyricsSongBody(mine, entry);
          if (!found) {
            sendJson(res, 404, { error: "no_lyrics" });
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(found));
          return;
        }
        if (req.method === "PUT" && url.pathname === "/lyrics/song") {
          sendJson(res, 200, { stored: await archive.home.lyricsPut(id, body.lyrics, { picked: body.picked === true, uid: req.mpUser || null }) });
          return;
        }
        if (req.method === "POST" && url.pathname === "/lyrics/song/reject") {
          sendJson(res, 200, { ok: true, removed: await archive.home.lyricsReject(id, body.lyrics || null, req.mpUser || null) });
          return;
        }
      } catch (e) {
        res.mpError = String(e?.message || e).slice(0, 200);
        sendJson(res, 502, { error: "home_unreachable" });
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // --- Songs a friend keeps (likes, playlists): archive them ahead of time.
    if (req.method === "POST" && url.pathname === "/interest") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 50_000).catch(() => ({}));
      const ids = (Array.isArray(body.ids) ? body.ids : [])
        .map((x) => String(x).replace(/^yt_/, ""))
        .filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id))
        .slice(0, 300);
      const queued = archive && !notCounted(req) ? await archive.home.enqueue(ids, "interest").catch(() => 0) : 0;
      sendJson(res, 200, { queued });
      return;
    }

    // --- In-house suggestions for the app (home server; friends' tokens).
    // Items look like /charts/weekly's so the app parses them the same way.
    if (req.method === "GET" && (url.pathname === "/recommend" || url.pathname === "/recommend/similar")) {
      if (!requireApiToken(req, res)) return;
      if (!recommender) {
        sendJson(res, 404, { error: "no_recommender" });
        return;
      }
      try {
        if (url.pathname === "/recommend/similar") {
          sendJson(res, 200, blocks.hide(recommendSimilarAnswer(activeRecommender, url)));
          return;
        }
        sendJson(res, 200, blocks.hide(await recommendAnswer(activeRecommender, url, { mpUser: req.mpUser, isMaster: isMasterToken(req), ownerUid })));
      } catch (e) {
        console.error("[recommend]", e.message);
        sendJson(res, 500, { error: "recommend_failed" });
      }
      return;
    }
    // Recommender v2, explained (master token): why each pick, with v1's list beside it.
    //   ?id=<videoId>              songs like this one (parts, YouTube share)
    //   ?uid=<uid>[&langs=&moods=&discovery=&seeds=]   one listener's picks
    // /admin/api/recommend/builder: the neighbour builder's progress and table size.
    if (req.method === "GET" && (url.pathname === "/admin/api/recommend/explain" || url.pathname === "/admin/api/recommend/builder")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!recommenderV2) {
        sendJson(res, 404, { error: "no_recommender" });
        return;
      }
      try {
        if (url.pathname === "/admin/api/recommend/builder") {
          sendJson(res, 200, { active: activeRecommender === recommenderV2 ? "v2" : "v1", builder: recBuilder ? recBuilder.stats() : null });
          return;
        }
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 25, 1), 100);
        const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
        if (id) {
          if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
            sendJson(res, 400, { error: "invalid_id" });
            return;
          }
          sendJson(res, 200, { ...recommenderV2.explainSimilar(id, { limit }), v1: recommender.similarTo(id, { limit }) });
          return;
        }
        const p = (k) => url.searchParams.get(k);
        const uid = String(p("uid") || ownerUid() || "");
        sendJson(res, 200, recommenderV2.explainUser(uid, {
          limit,
          seedArtists: String(p("seeds") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 12),
          langs: p("langs") ?? "", moods: p("moods") ?? "", discovery: p("discovery") ?? undefined,
          dislikedTracks: p("disliked") ?? "", dislikedArtists: p("dislikedArtists") ?? "",
        }));
      } catch (e) {
        console.error("[recommend explain]", e.message);
        sendJson(res, 500, { error: "explain_failed", message: String(e.message).slice(0, 200) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/admin/api/") && /^\/admin\/api\/(recommend(\/users|\/stats)?|similar)$/.test(url.pathname)) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!recommender) {
        sendJson(res, 404, { error: "no_recommender" });
        return;
      }
      if (url.pathname === "/admin/api/recommend/stats") {
        recommender.build(); // cached; builds on first use
        const stats = recommender.stats();
        // Analysis coverage: mood/sound-alike only help when songs are analyzed.
        if (catalog) {
          const a = catalog.analysisStats();
          const stored = catalog.db.prepare("SELECT COUNT(*) n FROM songs WHERE status='stored'").get().n;
          stats.analysis = {
            ...a,
            stored,
            coverage: stored > 0 ? a.analyzed / stored : null,
          };
        }
        sendJson(res, 200, stats);
        return;
      }
      if (url.pathname === "/admin/api/recommend/users") {
        const names = new Map(invites.list().map((e) => [e.uid, e.name]));
        sendJson(res, 200, { users: recommender.users().map((u) => ({ ...u, name: names.get(u.uid) || u.uid })) });
        return;
      }
      if (url.pathname === "/admin/api/similar") {
        const id = String(url.searchParams.get("id") || "");
        sendJson(res, 200, { items: /^[A-Za-z0-9_-]{11}$/.test(id) ? recommender.similarTo(id, { limit: 25 }) : [] });
        return;
      }
      sendJson(res, 200, recommender.forUser(String(url.searchParams.get("uid") || ""), { limit: 30 }));
      return;
    }
    // One listener's whole activity (dashboard → Users → a name).
    if (req.method === "GET" && url.pathname === "/admin/api/user") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const uid = String(url.searchParams.get("uid") || "");
      if (!/^[a-f0-9]{12}$/.test(uid)) {
        sendJson(res, 400, { error: "invalid_uid" });
        return;
      }
      sendJson(res, 200, userActivityData(uid));
      return;
    }
    // Dashboard → Users → a name: the account's group and plan.
    if (req.method === "POST" && url.pathname === "/admin/api/access") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const body = await readBody(req, 2_000).catch(() => null);
      try {
        if (!accounts || !body) throw new Error("bad_body");
        const out = accounts.setAccess(String(body.uid || ""), body);
        console.log(`[accounts] admin set ${String(body.uid).slice(0, 12)}: ${out.group}, ${out.plan.id}`);
        sendJson(res, 200, { ...out, frozenTime: accounts.frozenTime(String(body.uid || "")) });
      } catch (e) {
        sendJson(res, 400, { error: String(e.message) });
      }
      return;
    }
    // Dashboard → Users → a name: give them a username, also a locked short one.
    if (req.method === "POST" && url.pathname === "/admin/api/username") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const body = await readBody(req, 2_000).catch(() => null);
      try {
        if (!accounts || typeof body?.username !== "string") throw new Error("bad_body");
        const uid = String(body.uid || "");
        const r = accounts.rename(uid, body.username.slice(0, 40), { given: true });
        try {
          publicPlaylists?.renameOwner(uid, r.username);
        } catch (e) {
          console.error("[accounts] rename playlists", e.message);
        }
        console.log(`[accounts] admin gave ${uid.slice(0, 12)} a username`);
        sendJson(res, 200, { username: r.username });
      } catch (e) {
        sendJson(res, 400, { error: String(e.message) });
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/graph") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const id = String(url.searchParams.get("id") || "");
      if (!catalog || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      sendJson(res, 200, { song: catalog.lookup(id), ...catalog.neighbors(id, 30) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/api/archive-retry") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const body = await readBody(req, 2_000).catch(() => ({}));
      dataCache.clear();
      sendJson(res, 200, { ok: Boolean(catalog?.retry(String(body.id || ""))) });
      return;
    }

    // --- Admin dashboard (page is public; its data needs the server secret).
    if (req.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/")) {
      if (url.pathname === "/admin") {
        res.writeHead(301, { Location: "admin/" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      });
      res.end(dashboardPage());
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/catalog-rowids") {
      // Also the store's check against home (deploy/catalog-store/verify.sh): a sync key will do.
      if (!isMasterToken(req) && !serverHas(req, "sync")) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, catalog ? catalogRowIds(catalog.db) : {});
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/stats") {
      if (!isMasterToken(req) && !serverHas(req, "monitor")) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, serverStats());
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/data") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const days = [7, 14, 30].includes(Number(url.searchParams.get("days")))
        ? Number(url.searchParams.get("days"))
        : 7;
      // The Support and Payments badges are never the cached copy.
      sendJson(res, 200, { ...dashboardData(days), supportWaiting: support?.waiting() ?? 0, payWaiting: payments?.waiting() ?? 0, reportsWaiting: contentReports?.things() ?? 0 });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/api/alert-test") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const sent = monitor ? await monitor.alert("info", null, "Test alert from the dashboard ✅") : false;
      sendJson(res, 200, { ok: true, sent: Boolean(sent) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/api/telegram-link") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!tgBot) {
        sendJson(res, 404, { error: "no_bot" });
        return;
      }
      sendJson(res, 200, { url: tgBot.linkUrl() });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/feedback/log") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const f = url.searchParams.get("file") || "";
      let log = null;
      if (/^[A-Za-z0-9._-]{1,120}\.json$/.test(f)) {
        try {
          log = JSON.parse(readFileSync(joinPath(SHARES, "feedback", f), "utf8")).log;
        } catch {
          // missing
        }
      }
      if (typeof log !== "string") {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(log);
      return;
    }

    // --- Launch codes: one code for many people (the server secret only; home only).
    if (/^\/admin\/launch-codes(\/update)?$/.test(url.pathname)) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!launchCodes || HOME_URL) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { codes: launchCodes.list() });
        return;
      }
      const body = (await readBody(req, 2_000).catch(() => null)) || {};
      try {
        const r = url.pathname.endsWith("/update") ? launchCodes.update(body.code, body.patch || {}) : launchCodes.create(body);
        dataCache.clear();
        sendJson(res, r ? 200 : 404, r || { error: "not_found" });
      } catch (e) {
        sendJson(res, 400, { error: String(e.message) });
      }
      return;
    }

    // --- Sign-up requests (the server secret only; home only).
    if (url.pathname === "/admin/signups" || url.pathname.startsWith("/admin/signups/")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!signups || HOME_URL) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/admin/signups") {
        sendJson(res, 200, { requests: signups.list(url.searchParams.get("status") || "pending") });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/signups/approve-all") {
        // Only the requests the page showed: newer ones wait for a look.
        const body = await readBody(req, 100_000).catch(() => ({}));
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
        if (!ids.length) {
          sendJson(res, 400, { error: "need_ids" });
          return;
        }
        sendJson(res, 200, await signups.approveAll(ids, "dashboard"));
        return;
      }
      const act = /^\/admin\/signups\/(approve|reject)$/.exec(url.pathname)?.[1];
      if (req.method === "POST" && act) {
        const body = await readBody(req, 2_000).catch(() => ({}));
        try {
          const r = signups[act](String(body.id || ""), "dashboard");
          sendJson(res, r ? 200 : 404, r || { error: "not_found" });
        } catch (e) {
          sendJson(res, 400, { error: String(e.message) });
        }
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    // --- Delete an account and its data (the server secret only; home only).
    if (req.method === "POST" && url.pathname === "/admin/users/delete") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!accounts || HOME_URL) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const body = await readBody(req, 2_000).catch(() => ({}));
      if (!/^[a-f0-9]{12}$/.test(String(body.uid || ""))) {
        sendJson(res, 400, { error: "bad_uid" });
        return;
      }
      const ok = await safety.deleteUser(body.uid);
      dataCache.clear();
      sendJson(res, ok ? 200 : 500, ok ? { deleted: true } : { error: "delete_incomplete" });
      return;
    }

    // --- Invite admin (the server secret only).
    if (url.pathname.startsWith("/admin/invites")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/admin/invites") {
        usage.save();
        sendJson(res, 200, {
          invites: invites.list().map((e) => ({ ...e, usage: usage.summary(e.uid) })),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/invites") {
        const body = await readBody(req, 2_000).catch(() => ({}));
        dataCache.clear();
        sendJson(res, 200, invites.create(body.name));
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/invites/delete") {
        const body = await readBody(req, 2_000).catch(() => ({}));
        dataCache.clear();
        const e = invites.remove(body.id);
        sendJson(res, e ? 200 : 404, e || { error: "not_found" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/invites/block") {
        const body = await readBody(req, 2_000).catch(() => ({}));
        dataCache.clear();
        const e = invites.setDisabled(body.id, body.blocked !== false);
        sendJson(res, e ? 200 : 404, e || { error: "not_found" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/admin/invites/settings") {
        sendJson(res, 200, {
          ...invites.status(),
          quotas: invites.data.quotas || {},
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/invites/settings") {
        const body = await readBody(req, 4_000).catch(() => ({}));
        try {
          if (body.mode != null) invites.setRegistrationMode(body.mode);
          if (body.defaultInviteQuota != null) invites.setDefaultQuota(body.defaultInviteQuota);
          if (body.uid && body.quota != null) invites.setQuota(body.uid, body.quota);
          sendJson(res, 200, { ...invites.status(), quotas: invites.data.quotas || {} });
        } catch (e) {
          sendJson(res, 400, { error: String(e.message) });
        }
        return;
      }
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    // --- A friend's song link: the page, its audio and cover, public. nginx
    // sends the domain root to /web/, so /web/s/<code> is /s/<code> outside.
    if ((req.method === "GET" || req.method === "HEAD") && /^(?:\/web)?\/\.well-known\/assetlinks\.json$/.test(url.pathname)) {
      sendJson(res, 200, assetLinks(APP_CERTS));
      return;
    }
    // A friend link's page: who it is, and the way into the app.
    const friendLink = url.pathname.match(/^(?:\/web)?\/f\/([A-Za-z2-9]{8})\/?$/);
    if ((req.method === "GET" || req.method === "HEAD") && friendLink) {
      if (HOME_URL || !friends) {
        res.writeHead(302, { Location: `${SONG_LINK_BASE}/f/${friendLink[1]}` });
        res.end();
        return;
      }
      const who = friendPageLimiter.hit(clientIp(req)) ? friends.owner(friendLink[1]) : null;
      res.writeHead(who ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : renderFriendPage(who, { base: SONG_LINK_BASE, code: friendLink[1].toUpperCase() }));
      return;
    }
    // A Listen Together room's link.
    const roomLink = url.pathname.match(/^(?:\/web)?\/j\/([a-z0-9]{8,40})\/?$/i);
    if ((req.method === "GET" || req.method === "HEAD") && roomLink) {
      const code = roomLink[1].toLowerCase();
      if (HOME_URL) {
        res.writeHead(302, { Location: `${SONG_LINK_BASE}/j/${code}` });
        res.end();
        return;
      }
      const room = roomPageLimiter.hit(clientIp(req)) ? getJam(code) : null;
      const song = room && !room.quiet && blocks.flag(room.queue.slice(room.index, room.index + 1))[0];
      res.writeHead(room ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : renderRoomPage(room && { song: song && !song.blocked ? song : null }, { code }));
      return;
    }
    // An invite link's page: who invited them, the code, the way into the app.
    const inviteLink = url.pathname.match(/^(?:\/web)?\/i\/([A-Za-z2-9]{8})\/?$/);
    if ((req.method === "GET" || req.method === "HEAD") && inviteLink) {
      if (HOME_URL || !accounts) {
        res.writeHead(302, { Location: `${SONG_LINK_BASE}/i/${inviteLink[1]}` });
        res.end();
        return;
      }
      const allowed = friendPageLimiter.hit(clientIp(req));
      // A shared launch code: looking at the page takes no place.
      const launch = allowed && launchCodes?.get(inviteLink[1]) ? launchCodes.refusal(inviteLink[1]) || "open" : null;
      const entry = allowed && !launch ? invites.peek(inviteLink[1]) : null;
      const open = entry && !entry.disabled && entry.createdBy && (entry.redeemed || 0) < (entry.maxRedeems ?? Infinity);
      const inviter = open ? accounts.usernameOf(entry.createdBy) : null;
      const who = inviter ? { username: inviter, name: accounts.profile(inviter)?.displayName || null } : null;
      res.writeHead(who || launch === "open" ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : renderInvitePage(who, { base: SONG_LINK_BASE, code: inviteLink[1].toUpperCase(), launch }));
      return;
    }
    const songLink = url.pathname.match(/^(?:\/web)?\/s\/([A-Za-z2-9]{8})(?:\/(audio|cover|info))?\/?$/);
    if ((req.method === "GET" || req.method === "HEAD") && songLink && songLinks) {
      const link = songLinks.get(songLink[1]);
      const part = songLink[2];
      if (!link) {
        if (part) sendJson(res, 404, { error: "link_expired" });
        else {
          res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
          res.end(expiredPage());
        }
        return;
      }
      if (blocks.has(link.id) && part !== "info") {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      if (!part) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        res.end(renderSongPage(link, { base: SONG_LINK_BASE, code: songLink[1].toUpperCase() }));
        return;
      }
      if (part === "info") {
        // The app opening a link: which song it is.
        sendJson(res, 200, blocks.mark({ code: songLink[1].toUpperCase(), id: link.id, title: link.title, artist: link.artist }, link.id));
        return;
      }
      if (part === "cover") {
        let body = await hdThumb(link.id).catch(() => null);
        if (!body) {
          const up = await fetch(`https://i.ytimg.com/vi/${link.id}/hqdefault.jpg`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
          if (up?.ok) body = Buffer.from(await up.arrayBuffer());
        }
        if (!body) {
          sendJson(res, 404, { error: "no_cover" });
          return;
        }
        res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": body.length, "Cache-Control": "public, max-age=604800" });
        res.end(body);
        return;
      }
      if (!songLinkAllowed(req)) {
        sendJson(res, 429, { error: "slow_down" });
        return;
      }
      const pageUrl = `https://www.youtube.com/watch?v=${link.id}`;
      if (archive && (await archive.handleAudio(req, res, pageUrl, ""))) return;
      pipeExtractorAudio(pageUrl, req, res, null, "");
      return;
    }

    // --- The web app (iPhone and locked-down computers): SHARES_DIR/web.
    const webPath = url.pathname.match(/^\/web(\/.*)?$/);
    if ((req.method === "GET" || req.method === "HEAD") && webPath) {
      if (!webPath[1]) {
        res.writeHead(301, { Location: "web/" });
        res.end();
        return;
      }
      serveWebApp(req, res, webPath[1]);
      return;
    }

    // servers.json: the list of music servers apps may use (edited by the
    // operator, so adding a server needs no app update). next.json: what the
    // next versions bring, written by the admin bot (release_plan.js).
    const appJson = url.pathname.match(/^\/app\/(latest|servers|next)\.json$/);
    if (req.method === "GET" && appJson) {
      try {
        const body = readFileSync(joinPath(SHARES_DIR, "app", `${appJson[1]}.json`));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        });
        res.end(body);
      } catch {
        sendJson(res, 404, { error: appJson[1] === "latest" ? "no_release" : "not_found" });
      }
      return;
    }
    const appFile = url.pathname.match(/^\/app\/files\/([A-Za-z0-9._-]{1,120})$/);
    if ((req.method === "GET" || req.method === "HEAD") && appFile) {
      const p = joinPath(SHARES_DIR, "app", "files", appFile[1]);
      let size;
      try {
        size = statSync(p).size;
      } catch {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      // Range support so interrupted downloads can resume.
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(m ? 206 : 200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        ...(m ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(p, { start, end }).pipe(res);
      return;
    }

    // --- "Popular on MiniPlayer": weekly chart from the opt-in sync. Only
    // songs played by >= CHARTS_MIN_LISTENERS different people appear.
    if (req.method === "GET" && url.pathname === "/charts/weekly") {
      if (!requireApiToken(req, res)) return;
      if (!chart.making && Date.now() - chart.at > 10 * 60_000) {
        chart.making = weeklyChart(joinPath(SHARES_DIR, "users"), { minListeners: Number(process.env.CHARTS_MIN_LISTENERS) || 2 })
          .then((items) => Object.assign(chart, { at: Date.now(), items }))
          .finally(() => (chart.making = null));
        chart.making.catch((e) => console.error("[charts]", e.message));
      }
      if (!chart.items) await chart.making; // else the last one, while a new one is made
      sendJson(res, 200, { items: blocks.hide(chart.items), week: true });
      return;
    }

    // Catalog-first New & Trending (home only).
    if (req.method === "GET" && (url.pathname === "/discover/new" || url.pathname === "/discover/trending")) {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "no_catalog" });
        return;
      }
      const { limit, lang } = discoverParams(url);
      try {
        if (url.pathname === "/discover/new") {
          const fa = lang === "fa" ? await faNewList() : null;
          if (fa?.length) {
            sendJson(res, 200, { items: blocks.hide(persianNewItems(fa, limit)), source: "fa_new", lang });
            return;
          }
          const items = discoverNew(catalog, { limit, lang });
          sendJson(res, 200, { items: blocks.hide(items), source: "catalog", lang });
          return;
        }
        sendJson(res, 200, blocks.hide(trendingAnswer(catalog, { limit, lang })));
      } catch (e) {
        console.error("[discover]", e.message);
        sendJson(res, 500, { error: "discover_failed" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/onboarding/artists") {
      if (!requireApiToken(req, res)) return;
      const kind = url.searchParams.get("kind") === "world" ? "world" : "fa";
      try {
        sendJson(res, 200, blocks.hide(await artistBoard(kind)));
      } catch (e) {
        console.error("[board]", e.message);
        sendJson(res, 500, { error: "board_failed" });
      }
      return;
    }

    // --- Opt-in listening sync (MiniPlayer): one JSONL file per anonymous id.
    if (url.pathname === "/sync/events" || url.pathname === "/sync/user") {
      if (!requireApiToken(req, res)) return;
      const uid = (url.searchParams.get("uid") || "").toLowerCase();
      if (req.method === "POST" && url.pathname === "/sync/events") {
        const body = await readJsonMaybeGzip(req, 300_000);
        const id = String(body.uid || "").toLowerCase();
        if (!/^[a-f0-9]{16,40}$/.test(id)) {
          sendJson(res, 400, { error: "invalid_uid" });
          return;
        }
        const kinds = new Set(["play", "skip", "complete", "like", "dislike", "fav", "unfav", "follow"]);
        const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);
        const lines = (Array.isArray(body.events) ? body.events : [])
          .slice(0, 500)
          .filter((e) => e && kinds.has(e.t) && !(e.ctx === DONT_COUNT && ["play", "skip", "complete"].includes(e.t)))
          .map((e) =>
            JSON.stringify({
              t: e.t,
              id: str(e.id, 80),
              ti: str(e.ti, 200),
              a: str(e.a, 120),
              s: Number.isFinite(e.s) ? Math.max(0, Math.min(36000, Math.round(e.s))) : undefined,
              // Where the play started (picks, morelike, autoplay, foryou, …)
              // so we can measure which surfaces keep people listening.
              ctx: typeof e.ctx === "string" && /^[a-z_]{1,20}$/.test(e.ctx) ? e.ctx : undefined,
              ts: Number.isFinite(e.ts) ? Math.round(e.ts) : Date.now(),
            }),
          );
        // The recommender lives on home: a mirror hands the events over and
        // keeps them only when home can't be reached.
        if (lines.length && !catalog && archive) {
          try {
            const owner = !req.mpUser && isMasterToken(req);
            await archive.home.post("/archive/sync-events", { uid: id, lines, user: req.mpUser || null, owner }, 10000);
            sendJson(res, 200, { ok: true, stored: lines.length });
            return;
          } catch {
            // stored here below
          }
        }
        storeSyncLines(id, lines, req.mpUser || (isMasterToken(req) ? ownerUid() : null), { restrict: Boolean(req.mpSession) });
        sendJson(res, 200, { ok: true, stored: lines.length });
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/sync/user") {
        if (!/^[a-f0-9]{16,40}$/.test(uid)) {
          sendJson(res, 400, { error: "invalid_uid" });
          return;
        }
        // A user token only removes its own files (the id may be another's).
        const me = req.mpSession?.uid || null;
        const target = me ? ownedSyncId(readSyncLinks(), uid, me) : uid;
        if (target !== uid && !existsSync(joinPath(SHARES_DIR, "users", `${target}.jsonl`))) {
          sendJson(res, 403, { error: "not_yours" });
          return;
        }
        rmSync(joinPath(SHARES_DIR, "users", `${target}.jsonl`), { force: true });
        if (!catalog && archive) await archive.home.post("/archive/sync-delete", { uid: target, ...(me ? { user: me } : {}) }, 10000).catch(() => null);
        else unlinkSyncUser(target);
        sendJson(res, 200, { ok: true, deleted: true });
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    // --- New songs from these artists: ?a=<channel id>~<name> (repeated, ≤12).
    if (req.method === "GET" && url.pathname === "/releases") {
      if (!requireApiToken(req, res)) return;
      const artists = url.searchParams.getAll("a").slice(0, 12).map((x) => {
        const i = x.indexOf("~");
        const id = i > 0 ? x.slice(0, i) : "";
        return { id: /^UC[\w-]{22}$/.test(id) ? id : undefined, name: (i > 0 ? x.slice(i + 1) : x).trim().slice(0, 80) };
      }).filter((a) => a.name);
      try {
        const t0 = Date.now();
        const { items, waiting } = await releases.look(artists, { limit: 20, who: req.mpUser || null });
        console.log(`[releases] ${artists.length} artists → ${items.length} songs${waiting ? `, ${waiting} later` : ""} (${Date.now() - t0} ms)`);
        // Get them into the archive so they start fast.
        archive?.home.enqueue(items.slice(0, 10).map((x) => x.videoId), "prefetch").catch(() => {});
        sendJson(res, 200, {
          items: blocks.hide(items.map((x) => ({ id: `yt_${x.videoId}`, title: x.title, artist: x.artist, publishedAt: x.publishedAt }))),
          // Artists not looked up yet: their songs come with a later request.
          ...(waiting ? { waiting } : {}),
        });
      } catch (e) {
        console.error("[releases]", e.message);
        sendJson(res, 502, { error: "releases_failed" });
      }
      return;
    }

    // --- Help: the public FAQ, and the support chat (home only; mirrors forward it).
    if (req.method === "GET" && /^(?:\/web)?\/faq\/?$/.test(url.pathname)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(renderFaq({ lang: url.searchParams.get("lang") || "en", bot: supportBot?.username }));
      return;
    }
    if (url.pathname.startsWith("/support/")) {
      if (!requireApiToken(req, res)) return;
      // The listener's own token only: no server key speaks for them here.
      const uid = req.mpServer ? null : req.mpUser || null;
      const username = uid ? accounts?.usernameOf(uid) || null : null;
      await handleSupport({
        req,
        res,
        url,
        support,
        uid,
        enabled: () =>
          featureFlags.evaluate({
            uid,
            username,
            group: uid && accounts ? accounts.access(uid).group : "everyone",
            build: url.searchParams.get("build"),
            platform: url.searchParams.get("platform"),
          }).support_chat === true,
        name: () => (username ? `@${username}` : invites.list().find((e) => e.uid === uid)?.name || uid),
        readBody,
        sendJson,
      });
      return;
    }
    if (url.pathname === "/admin/api/support" || url.pathname.startsWith("/admin/api/support/")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      await handleSupportAdmin({ req, res, url, support, botName: supportBot?.username ?? null, readBody, sendJson });
      return;
    }

    // --- Anonymous error reports from the apps (home only).
    if (req.method === "POST" && url.pathname === "/reports") {
      if (!requireApiToken(req, res)) return;
      if (!errorReports) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const body = await readBody(req, 32_768).catch(() => null);
      if (!body || !Array.isArray(body.reports)) {
        sendJson(res, 400, { error: "bad_request" });
        return;
      }
      const ip = clientIp(req);
      let stored = 0;
      for (const r of body.reports.slice(0, 20)) {
        if (errorReports.add(r, { uid: req.mpUser || null, ip })) stored++;
      }
      sendJson(res, 200, { ok: true, stored });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/reports") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!errorReports) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 1000);
      const kind = url.searchParams.get("kind") || undefined;
      sendJson(res, 200, {
        latest: errorReports.latest({ limit, kind }),
        summary24h: errorReports.summary(Date.now() - 86_400_000),
      });
      return;
    }

    // --- Deezer/iTunes info of one song (ISRC, tempo, release date, genre).
    if (req.method === "GET" && url.pathname === "/song/info") {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      if (storeReads && !catalog.has(id)) {
        const r = await storeReads.song("/song/info", id, { user: req.mpUser });
        if (r?.status === 200) {
          sendJson(res, 200, blocks.mark(r.body, id));
          return;
        }
      }
      sendJson(res, 200, blocks.mark(songInfoAnswer(catalog, id, () => req.mpUser || (isMasterToken(req) ? ownerUid() : null)), id));
      return;
    }

    // --- Which of these songs are Persian, whatever letters their titles use
    // (the language bars of the listener's own page).
    if (req.method === "POST" && url.pathname === "/songs/language") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const body = await readBody(req, 100_000).catch(() => null);
      if (!Array.isArray(body?.songs) || body.songs.length > 300) {
        sendJson(res, 400, { error: "bad_body" });
        return;
      }
      sendJson(res, 200, { languages: songLanguages(catalog.db, body.songs) });
      return;
    }

    // --- The player's suggestions for one song (similar, mood, artist, discover).
    if (req.method === "GET" && url.pathname === "/song/related") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const uid = req.mpUser || (isMasterToken(req) ? ownerUid() : null);
      await recommender?.ready();
      sendJson(res, 200, blocks.hide(songRelated(catalog, activeRecommender, url.searchParams.get("id"), uid)));
      return;
    }

    // --- Artist search by name or alias in any script (MusicBrainz aliases).
    if (req.method === "GET" && url.pathname === "/artists/search") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      sendJson(res, 200, catalog.artistsByAlias(String(url.searchParams.get("q") || "").slice(0, 100)));
      return;
    }

    // --- Photos for a row of artists: ?ids=UC..,UC.. -> { faces: { id: url } }.
    if (req.method === "GET" && url.pathname === "/artists/faces") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      sendJson(res, 200, { faces: await facesOf().want((url.searchParams.get("ids") || "").slice(0, 2000).split(",")) });
      return;
    }

    // --- Smart search: songs by text/tag/mood, artists by name or alias.
    if (req.method === "GET" && url.pathname === "/search/smart") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      sendJson(res, 200, blocks.hide(smartSearch(catalog, url.searchParams.get("q") || "", Number(url.searchParams.get("limit")) || 30)));
      return;
    }

    // --- Names that start with the letters typed (the search box's suggestions).
    if (req.method === "GET" && url.pathname === "/search/names") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      // Nothing is kept while the first list is still being made.
      res.setHeader("Cache-Control", suggestNames.size ? "private, max-age=600" : "no-store");
      sendJson(res, 200, suggestNames.answer(url.searchParams.get("q"), url.searchParams.get("limit"), blocks));
      return;
    }

    // --- Mood shelf: analyzed songs that fit a mood, reshuffled daily.
    if (req.method === "GET" && url.pathname === "/mood/songs") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const [status, body] = moodSongsAnswer(catalog, url);
      sendJson(res, status, blocks.hide(body));
      return;
    }

    // --- Browse songs: the tile groups (Persian first for Persian listeners).
    if (req.method === "GET" && url.pathname === "/browse/songs") {
      if (!requireApiToken(req, res)) return;
      if (!songBrowse || !syncDb) {
        sendJson(res, 503, { error: "not_ready" });
        return;
      }
      // Persian first: the app says so (phone in Persian), or a quarter of
      // the listener's recent songs (recent=id,id,…) are by Persian artists,
      // whatever script their titles are in.
      let persian = url.searchParams.get("persian") === "1";
      const recent = String(url.searchParams.get("recent") || "")
        .split(",")
        .filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id))
        .slice(0, 60);
      if (!persian && recent.length >= 5) {
        try {
          const st = syncDb.db.prepare(`SELECT 1 FROM song_artists sa JOIN persian_artists p ON p.artist_id=sa.artist_id
            WHERE sa.video_id=? LIMIT 1`);
          const n = recent.filter((id) => st.get(id)).length;
          persian = n / recent.length >= 0.25;
        } catch {}
      }
      const key = `g:${persian}`;
      let body = songBrowseCache.get(key);
      if (!body) {
        const groups = browseGroups(songBrowse, { persian });
        const art = browseCards(groups.flatMap((g) => g.tiles.flatMap((t) => t.art)));
        const byId = new Map(art.map((c) => [c.videoId, c]));
        for (const g of groups) for (const t of g.tiles) t.art = t.art.filter((id) => byId.has(id));
        body = { builtAt: songBrowse.builtAt, persian, groups };
        songBrowseCache.set(key, body);
      }
      sendJson(res, 200, blocks.hide(body));
      return;
    }
    // --- The built tiles as they are (mirrors too small to build take these).
    if (req.method === "GET" && url.pathname === "/browse/songs/data") {
      if (!requireApiToken(req, res)) return;
      if (!songBrowse) {
        sendJson(res, 503, { error: "not_ready" });
        return;
      }
      sendJson(res, 200, blocks.hide(songBrowse));
      return;
    }
    // --- One tile's songs: sort top|new, sub = a narrower chip, paged.
    if (req.method === "GET" && url.pathname === "/browse/songs/tile") {
      if (!requireApiToken(req, res)) return;
      if (!songBrowse || !syncDb) {
        sendJson(res, 503, { error: "not_ready" });
        return;
      }
      const q = url.searchParams;
      const page = tileSongs(songBrowse, String(q.get("id") || ""), {
        sort: q.get("sort") === "new" ? "new" : "top",
        sub: q.get("sub") || null,
        offset: Math.max(0, Number(q.get("offset")) || 0),
        limit: Math.min(100, Math.max(1, Number(q.get("limit")) || 50)),
      });
      if (!page) {
        sendJson(res, 404, { error: "no_tile" });
        return;
      }
      const { ids, ...rest } = page;
      sendJson(res, 200, blocks.hide({ ...rest, songs: browseCards(ids) }));
      return;
    }

    // --- "Feels like": one listener's answer; returns the song's new felt mood.
    if (req.method === "POST" && url.pathname === "/mood/vote") {
      if (!requireApiToken(req, res)) return;
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const uid = req.mpUser || (isMasterToken(req) ? ownerUid() : null);
      if (!uid) {
        sendJson(res, 403, { error: "no_identity" });
        return;
      }
      let body;
      try { body = await readBody(req); } catch { body = null; }
      const id = String(body?.videoId || "").replace(/^yt_/, "");
      const mood = String(body?.mood || "");
      if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !FELT_MOODS.includes(mood)) {
        sendJson(res, 400, { error: "invalid_vote" });
        return;
      }
      if (!catalog.analysisInfo(id)) {
        sendJson(res, 404, { error: "not_analyzed" });
        return;
      }
      catalog.voteMood(id, uid, mood);
      const f = catalog.mood.feltFor(id, { uid });
      sendJson(res, 200, { felt: { ...f, label: labelName(f.label) } });
      return;
    }

    // --- Links to the same song on other platforms (Odesli, cached 30 days).
    if (req.method === "GET" && url.pathname === "/song/links") {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!extLinks) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      try {
        sendJson(res, 200, await extLinks.get(id));
      } catch (e) {
        if (e instanceof OdesliBusy) sendJson(res, 503, { busy: true });
        else {
          console.error("[odesli]", id, e.message);
          sendJson(res, 502, { error: "links_failed" });
        }
      }
      return;
    }

    // --- Chords, key and tempo of one song (the app's chord sheet).
    if (req.method === "GET" && url.pathname === "/chords") {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!chordStore || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, chordStore ? 400 : 404, { error: chordStore ? "invalid_id" : "not_here" });
        return;
      }
      try {
        const r = await chordStore.get(id);
        if (!r) sendJson(res, 404, { error: "no_audio" });
        else sendJson(res, 200, r);
      } catch (e) {
        console.error("[chords]", id, e.message);
        sendJson(res, 502, { error: "chords_failed" });
      }
      return;
    }

    // --- Make a public link for one song (the app's "Send link").
    if (req.method === "POST" && url.pathname === "/share/song") {
      if (!requireApiToken(req, res)) return;
      if (!songLinks) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const body = await readBody(req, 4_000).catch(() => ({}));
      const id = String(body.id || "").replace(/^yt_/, "");
      if (blocks.has(id)) {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      const code = songLinks.create({ id, title: body.title, artist: body.artist, by: req.mpUser || "owner" });
      if (!code) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      archive?.warm(id); // so the friend's first play starts from disk
      sendJson(res, 200, { code, url: `${SONG_LINK_BASE}/s/${code}` });
      return;
    }

    const shareMatch = url.pathname.match(/^\/share\/([A-Za-z0-9]{6})$/);
    if (req.method === "GET" && shareMatch) {
      if (!requireApiToken(req, res)) return;
      const hit = shares.get(shareMatch[1].toUpperCase());
      if (!hit) {
        sendJson(res, 404, { error: "share_not_found" });
        return;
      }
      sendJson(res, 200, { name: hit.name, tracks: blocks.flag(hit.tracks) });
      return;
    }

    // --- Explore: public playlists (home only; mirrors forward /explore) ---
    if (url.pathname === "/explore" || url.pathname.startsWith("/explore/")) {
      if (!requireApiToken(req, res)) return;
      if (!publicPlaylists) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const uid = req.mpUser || null;
      const admin = !uid && isMasterToken(req);
      const account = uid && accounts?.usernameOf(uid);
      const fail = (e) => {
        const known = ["no_tracks", "bad_name", "bad_tag", "not_found", "not_owner", "too_many", "invalid_json", "body_too_large"];
        const code = known.includes(e?.message) ? e.message : "bad_request"; // never echo internal error text
        const status = { not_found: 404, not_owner: 403, too_many: 429 }[code] || 400;
        console.warn(`[explore] ${req.method} ${url.pathname} -> ${status} ${code}${code === "bad_request" ? ` (${String(e?.message || e).slice(0, 120)})` : ""}`);
        sendJson(res, status, { error: code });
      };
      try {
        if (req.method === "GET" && url.pathname === "/explore") {
          const q = url.searchParams;
          const filter = { tags: q.get("t"), from: q.get("from"), q: q.get("q") || "" };
          sendJson(res, 200, {
            items: publicPlaylists.list({ sort: q.get("sort") || "popular", tag: q.get("tag"), ...filter,
              limit: q.get("limit"), offset: q.get("offset") }),
            tags: EXPLORE_TAGS, // the old single tags (apps before the groups)
            // With grouped tags picked: how many results each other tag has ("narrow down" chips).
            ...(q.get("t") && !Number(q.get("offset")) ? { facets: publicPlaylists.tagCounts(filter) } : {}),
          });
          return;
        }
        if (req.method === "GET" && url.pathname === "/explore/browse") {
          // The tag groups and how many playlists each tag has (Browse tiles).
          sendJson(res, 200, { groups: taxonomyJson(), counts: publicPlaylists.tagCounts({ from: url.searchParams.get("from") }) });
          return;
        }
        if (req.method === "GET" && url.pathname === "/explore/mine") {
          sendJson(res, 200, { items: uid ? publicPlaylists.mine(uid) : [], account: Boolean(account) });
          return;
        }
        if (req.method === "POST" && url.pathname === "/explore/publish") {
          if (!account) {
            console.warn(`[explore] publish -> 403 account_needed (${uid ? "device without account" : "no user token"})`);
            sendJson(res, 403, { error: "account_needed" });
            return;
          }
          const body = (await readJsonMaybeGzip(req, 800_000)) || {};
          const id = publicPlaylists.publish({
            owner: uid, ownerName: account, id: isPublicId(body.id) ? body.id : null,
            name: body.name, description: body.description, tag: body.tag, tags: body.tags, tracks: body.tracks,
          });
          console.log(`[explore] publish -> 200 ${id} (${Array.isArray(body.tracks) ? body.tracks.length : 0} songs sent)`);
          const sent = Array.isArray(body.tracks) ? body.tracks.length : 0;
          sendJson(res, 200, { id, ...(sent > MAX_TRACKS ? { count: MAX_TRACKS, total: sent } : {}) });
          return;
        }
        const m = url.pathname.match(/^\/explore\/p\/([A-Z2-9]{8})(?:\/(play|save|report|delete))?$/);
        if (m && req.method === "GET" && !m[2]) {
          const pl = publicPlaylists.get(m[1], { viewer: uid, admin });
          if (!pl) sendJson(res, 404, { error: "not_found" });
          else sendJson(res, 200, { ...pl, tracks: blocks.flag(pl.tracks) });
          return;
        }
        if (m && req.method === "POST" && (m[2] === "play" || m[2] === "save")) {
          sendJson(res, 200, { counted: !(m[2] === "play" && notCounted(req)) && publicPlaylists.note(m[1], uid, m[2]) });
          return;
        }
        if (m && req.method === "POST" && m[2] === "report") {
          const body = (await readJsonMaybeGzip(req, 8_000).catch(() => null)) || {};
          sendJson(res, 200, { ok: publicPlaylists.report(m[1], uid, body.reason) });
          return;
        }
        if (m && req.method === "POST" && m[2] === "delete") {
          if (!uid && !admin) {
            sendJson(res, 403, { error: "not_owner" });
            return;
          }
          sendJson(res, 200, { ok: publicPlaylists.remove(m[1], uid, { admin }) });
          return;
        }
        sendJson(res, 404, { error: "not_found" });
      } catch (e) {
        fail(e);
      }
      return;
    }

    // Admin: Explore moderation (dashboard).
    // --- Listeners' songs waiting to be public (step 3: reviewed here).
    if (url.pathname === "/admin/api/uploads" || url.pathname.startsWith("/admin/api/uploads/")) {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      await handleUploadsAdmin({ req, res, url, uploads, archive, readBody, sendJson, findMatches: uploadMatches });
      return;
    }

    // --- Dashboard: listeners' lyric timing fixes (home only).
    if (url.pathname === "/admin/api/lyric-timing" || url.pathname === "/admin/api/lyric-timing/decide") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/admin/api/lyric-timing") {
        const status = ["pending", "approved", "rejected", "all"].includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "pending";
        sendJson(res, 200, { items: catalog.timing.list({ status }), counts: catalog.timing.counts() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/api/lyric-timing/decide") {
        const body = await readBody(req, 4_000).catch(() => ({}));
        const id = Number(body.id);
        try {
          const ok = body.action === "approve" ? catalog.timing.approve(id)
            : body.action === "reject" ? catalog.timing.reject(id)
            : body.action === "undo" ? catalog.timing.undo(id) : false;
          sendJson(res, 200, { ok });
        } catch (e) {
          sendJson(res, 400, { error: ["not_found", "rejected_lyrics"].includes(e.message) ? e.message : "bad_request" });
        }
        return;
      }
    }

    // --- Dashboard: what listeners changed in shared lyrics, and votes (home only).
    if (url.pathname === "/admin/api/lyric-changes" || url.pathname === "/admin/api/lyric-changes/decide") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!catalog) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      const votes = catalog.lyricVotes;
      if (req.method === "GET" && url.pathname === "/admin/api/lyric-changes") {
        const name = (uid) => (uid ? accounts?.usernameOf(uid) || `listener ${uid.slice(0, 6)}` : null);
        sendJson(res, 200, {
          needed: LYRIC_VOTES,
          changes: votes.changes().map(({ uid, ...c }) => ({ ...c, who: name(uid) })),
          open: votes.open().map((o) => ({ ...o, wrong: o.wrong.map(name), picks: o.picks.map(({ uids, ...p }) => ({ ...p, who: uids.map(name) })) })),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/api/lyric-changes/decide") {
        const body = await readBody(req, 4_000).catch(() => ({}));
        const id = String(body.videoId || "");
        const song = /^[A-Za-z0-9_-]{11}$/.test(id);
        const ok = body.action === "undo" ? votes.undo(Number(body.id) || 0)
          : !song ? false
          : body.action === "remove" ? votes.remove(id)
          : body.action === "keep" ? votes.keep(id)
          : body.action === "use" ? votes.use(id, String(body.exact || "")) : false;
        sendJson(res, 200, { ok });
        return;
      }
    }

    // Dashboard → Photos: public photos listeners reported. Only these are shown.
    if (url.pathname === "/admin/api/photos" || url.pathname === "/admin/api/photos/decide") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!friends) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET" && url.pathname === "/admin/api/photos") {
        sendJson(res, 200, {
          items: friends.reported().map((r) => ({ ...r, image: profilePhotos.read(r.uid, r.id)?.toString("base64") || null })),
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/api/photos/decide") {
        const body = await readBody(req, 2_000).catch(() => null);
        const uid = String(body?.uid || ""), id = String(body?.id || "");
        if (!["remove", "keep"].includes(body?.action) || !friends.isReported(uid, id)) {
          sendJson(res, 400, { error: "bad_body" });
          return;
        }
        try {
          if (body.action === "remove") profilePhotos.remove(uid, id);
        } catch (e) {
          if (e.message !== "not_found") throw e; // its owner was faster
        }
        friends.settle(uid, id);
        console.log(`[photos] admin: ${body.action} ${id} of ${uid}`);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (url.pathname === "/admin/api/explore" || url.pathname === "/admin/api/explore/hide") {
      if (!isMasterToken(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!publicPlaylists) {
        sendJson(res, 404, { error: "not_here" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/admin/api/explore") {
        sendJson(res, 200, { items: publicPlaylists.adminList() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/admin/api/explore/hide") {
        const body = await readBody(req, 4_000).catch(() => ({}));
        sendJson(res, 200, { ok: publicPlaylists.setHidden(String(body.id || ""), Boolean(body.hidden)) });
        return;
      }
    }

    // --- continue with existing search / playlist / meta / audio / LiveKit rooms ---

    // A server whose address YouTube Music answers with cut-down results
    // (empty artist pages, short search/up-next) relays these calls to a
    // healthy server (YTM_RELAY=https://other/extractor). Streams still
    // come from this server.
    if (
      YTM_RELAY &&
      req.headers["x-mp-hop"] !== "1" &&
      (url.pathname === "/search" || url.pathname.startsWith("/ytm/")) &&
      url.pathname !== "/ytm/ping"
    ) {
      if (!requireApiToken(req, res)) return;
      try {
        const headers = { Authorization: `Bearer ${SERVER_TOKEN}`, "X-MP-Hop": "1" };
        for (const [k, v] of Object.entries(req.headers)) {
          if (/^(x-yt-|x-goog-|x-youtube-|x-mp-context$|content-type$|accept-encoding$)/i.test(k) && typeof v === "string") headers[k] = v;
        }
        const body = req.method === "POST" ? await readBody(req, 64_000).then((b) => JSON.stringify(b)) : undefined;
        const r = await fetch(`${YTM_RELAY}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body,
          signal: AbortSignal.timeout(35_000),
        });
        const out = Buffer.from(await r.arrayBuffer());
        const h = { "Content-Type": r.headers.get("content-type") || "application/json", "X-MP-Relay": YTM_RELAY.replace(/^https?:\/\//, "") };
        res.writeHead(r.status, h);
        res.end(out);
        return;
      } catch {
        // Home out of reach: a search is answered here (YouTube, else the
        // catalog copy); other calls fail as before.
        if (url.pathname !== "/search") {
          sendJson(res, 502, { error: "ytm_relay_failed" });
          return;
        }
      }
    }

    if (req.method === "GET" && url.pathname === "/search") {
      if (!requireApiToken(req, res, { optional: true })) return;
      const q = url.searchParams.get("q") || "";
      if (!isValidSearchQuery(q)) {
        sendJson(res, 400, { error: "invalid_query" });
        return;
      }
      const limit = Number(url.searchParams.get("limit") || SEARCH_LIMIT_DEFAULT);
      const offset = Number(url.searchParams.get("offset") || 0);
      const typeRaw = (url.searchParams.get("type") || "video").toLowerCase();
      const type =
        typeRaw === "playlist" || typeRaw === "mix" || typeRaw === "song"
          ? typeRaw
          : "video";
      // Songs: YouTube first; if it fails or takes over 6 s, our own
      // catalog answers (search used to break whenever YouTube did).
      const runSearch = async () => {
        const out =
          type === "song" || type === "video"
            ? await withCatalogFallback(
                () => (type === "song" ? searchYouTubeMusicSongs(q, { limit, offset }) : searchYouTube(q, { limit, offset, type })),
                q,
                limit,
                offset,
              )
            : { results: await searchYouTube(q, { limit, offset, type }), source: "youtube" };
        // A catalog answer (YouTube was down/slow) is not kept: retry YouTube next time.
        return { value: out, bytes: JSON.stringify(out).length, cache: out.source === "youtube" };
      };
      const searchKey = [q.trim().replace(/\s+/g, " ").toLowerCase(), type, limit, offset, url.searchParams.get("lang") || ""].join("|");
      let cached;
      try {
        cached = await upstreamCache.get(`search|${searchKey}`, runSearch, { ttlMs: 10 * 60_000, route: "search" });
      } catch (e) {
        // A remembered failure (30 s): answer from the catalog rather than error.
        const results = catalogSearch(q, limit, offset);
        cached = { value: { results, source: "catalog" }, state: "NEG" };
      }
      res.setHeader("X-MP-Cache", cached.state);
      const { source } = cached.value;
      const results = blocks.hide(cached.value.results);
      sendJson(res, 200, {
        results,
        source,
        type,
        limit: Math.min(
          Math.max(limit || SEARCH_LIMIT_DEFAULT, 1),
          SEARCH_LIMIT_MAX,
        ),
        offset: Math.max(offset || 0, 0),
        hasMore:
          results.length > 0 && offset + results.length < SEARCH_LIMIT_MAX,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/playlist") {
      if (!requireApiToken(req, res, { optional: true })) return;
      const pageUrl = url.searchParams.get("url") || "";
      if (!isAllowedMediaUrl(pageUrl) || !needsExtractor(pageUrl)) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      const limit = Number(url.searchParams.get("limit") || 40);
      const data = await listPlaylistEntries(pageUrl, { limit });
      // A YouTube mix ("RD…") is our suggestion: left out. A list someone made keeps the entry.
      const mix = /[?&]list=RD/.test(pageUrl);
      sendJson(res, 200, { ...data, results: mix ? blocks.hide(data.results) : blocks.flag(data.results) });
      return;
    }

    // Lazy metadata for MiniPlayer (cover + details on song click, not search).
    if (req.method === "GET" && url.pathname === "/meta") {
      if (!requireApiToken(req, res, { optional: true })) return;
      // A YouTube address is read once, here: what was checked is what is fetched.
      const pageUrl = playableUrl(url.searchParams.get("url") || "");
      if (!isAllowedMediaUrl(pageUrl) || !needsExtractor(pageUrl)) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      const data = await fetchVideoMeta(pageUrl);
      sendJson(res, 200, blocks.mark(data, videoIdFromUrl(pageUrl)));
      return;
    }

    // Signed-in YouTube Music for MiniPlayer ("Meet server" account mode).
    // The client signs each call (SAPISIDHASH) and sends its session cookie;
    // this host only relays allowlisted innertube calls. Nothing is stored.
    const ytmMatch = url.pathname.match(/^\/ytm\/(.+)$/);
    if (
      ytmMatch &&
      (req.method === "POST" || req.method === "GET") &&
      YTM_ENDPOINTS.has(ytmMatch[1])
    ) {
      if (!requireApiToken(req, res)) return;
      // GET carries the JSON body base64url-encoded in `b`: some mobile
      // networks stall POST bodies to this host while GETs go through.
      let body;
      if (req.method === "GET") {
        try {
          body = JSON.parse(
            Buffer.from(url.searchParams.get("b") || "", "base64url").toString("utf8"),
          );
        } catch {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
      } else {
        body = await readBody(req, 64_000);
      }
      if (ytmMatch[1] === "player" && blocks.has(body?.videoId)) {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      try {
        const upstream = (payload) =>
          fetch(
            `https://music.youtube.com/youtubei/v1/${ytmMatch[1]}?prettyPrint=false`,
            {
              method: "POST",
              headers: ytmForwardHeaders(req, { "Content-Type": "application/json" }),
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(20_000),
            },
          );
        // `pages=N` (browse): follow continuations here and answer
        // {"pages":[…]} — phones on slow/filtered links then make one small
        // request instead of several with long continuation tokens.
        const pages = Math.min(Number(url.searchParams.get("pages") || 0), 8);
        const skip = Math.min(Number(url.searchParams.get("skip") || 0), pages);
        const compute = async () => {
        let status;
        let text;
        if (ytmMatch[1] === "browse" && pages > 0) {
          const out = [];
          let next = body;
          for (let i = 0; i < pages && next; i++) {
            const r = await upstream(next);
            if (!r.ok) {
              if (out.length === 0) status = r.status;
              break;
            }
            const j = await r.json();
            if (i >= skip) out.push(j);
            const token = findContinuation(j);
            next = token ? { context: body.context, continuation: token } : null;
          }
          status ??= 200;
          text = JSON.stringify({ pages: out });
        } else {
          const r = await upstream(body);
          status = r.status;
          text = await r.text();
        }
        return packYtm(status, text);
        };
        // Cache ONLY anonymous calls of the listed endpoints (never a listener's session).
        const ttlMs = YTM_CACHE_TTL_MS[ytmMatch[1]];
        let answer;
        let cacheState = "BYPASS";
        if (ttlMs && !ytmIsSignedIn(req)) {
          const key = `ytm|${ytmMatch[1]}|${pages}|${skip}|${stableJson(body)}`;
          try {
            const r = await upstreamCache.get(
              key,
              async () => {
                const out = await compute();
                // Throttling / outages are remembered (30 s) and replayed; other
                // non-200 answers are passed through without being stored.
                if (out.status >= 500 || out.status === 429) throw Object.assign(new Error("ytm_status"), { ytm: out });
                return { value: out, bytes: out.gz.length + 2000, cache: out.status === 200 };
              },
              { ttlMs, route: `ytm/${ytmMatch[1]}` },
            );
            answer = r.value;
            cacheState = r.state;
          } catch (e) {
            if (!e?.ytm) throw e;
            answer = e.ytm;
            cacheState = "MISS";
          }
        } else {
          answer = await compute();
        }
        await sendYtm(req, res, answer, { "X-MP-Cache": cacheState });
        // The artist crawl borrowing this server (X-MP-Crawl) is no listener: it
        // queued ~80k "interest" songs a day ahead of what friends opened.
        if (answer.status === 200 && archive && req.headers["x-mp-crawl"] !== "1" && !notCounted(req)) void queueInterest(ytmMatch[1], body, answer).catch(() => undefined);
      } catch {
        sendJson(res, 502, { error: "ytm_upstream_failed" });
      }
      return;
    }
    // ytcfg for the listener's session: live client version, visitor data,
    // datasync id and the player's signature timestamp (MiniPlayer needs
    // them to sign playable player calls / history). Nothing is stored.
    if (req.method === "GET" && url.pathname === "/ytm/config") {
      if (!requireApiToken(req, res)) return;
      try {
        const cookie = ytSessionHeader(req, "cookie");
        const page = await fetch("https://music.youtube.com/?cbrd=1&ucbcb=1", {
          headers: {
            "User-Agent": ytmForwardHeaders(req, {})["User-Agent"],
            "Accept-Language": "en-US,en;q=0.9",
            Cookie: typeof cookie === "string" ? `${cookie}; SOCS=CAI` : "SOCS=CAI",
          },
          signal: AbortSignal.timeout(15_000),
        }).then((r) => r.text());
        const pick = (re) => (page.match(re) || [])[1] || null;
        const out = {
          clientVersion: pick(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/),
          visitorData: pick(/"VISITOR_DATA":"([^"]+)"/),
          datasyncId: pick(/"DATASYNC_ID":"([^"]*)"/),
          signatureTimestamp: null,
        };
        const js = pick(/"jsUrl":"([^"]+)"/);
        if (js && /^\/s\/player\/[\w/.-]+\.js$/.test(js)) {
          const base = await fetch(`https://music.youtube.com${js}`, {
            signal: AbortSignal.timeout(20_000),
          }).then((r) => r.text());
          const sts = (base.match(/signatureTimestamp:?\D{0,4}(\d{5})/) || [])[1];
          if (sts) out.signatureTimestamp = Number(sts);
        }
        sendJson(res, 200, out);
      } catch {
        sendJson(res, 502, { error: "ytm_config_failed" });
      }
      return;
    }

    // History pings (videostats) — YouTube's own stats URLs only.
    if (req.method === "GET" && url.pathname === "/ytm/ping") {
      if (!requireApiToken(req, res)) return;
      let target;
      try {
        target = new URL(url.searchParams.get("url") || "");
      } catch {
        target = null;
      }
      if (
        !target ||
        target.protocol !== "https:" ||
        !/^(s|music|www)\.youtube\.com$/.test(target.hostname) ||
        !target.pathname.startsWith("/api/stats/")
      ) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      try {
        const r = await fetch(target, {
          headers: ytmForwardHeaders(req, {}),
          signal: AbortSignal.timeout(10_000),
        });
        res.writeHead(r.status === 204 ? 204 : r.status);
        res.end();
      } catch {
        sendJson(res, 502, { error: "ping_failed" });
      }
      return;
    }
    // Account/playlist artwork on Google image hosts (blocked for some users).
    if (req.method === "GET" && url.pathname === "/img") {
      if (!requireApiToken(req, res, { optional: true })) return;
      let target;
      try {
        target = new URL(url.searchParams.get("url") || "");
      } catch {
        target = null;
      }
      if (!imgProxyAllowed(target)) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      try {
        const r = await fetch(target, { signal: AbortSignal.timeout(10_000) });
        if (!r.ok) {
          sendJson(res, r.status >= 400 && r.status < 600 ? r.status : 502, { error: "img_failed" });
          return;
        }
        // Pictures only: googleusercontent.com also serves pages people make
        // (Apps Script, Sites). Passed on as they came, one would run on this
        // site's address, where the web app keeps listeners' logins.
        const type = imgProxyType(r.headers.get("content-type"));
        if (!type || (r.url && !imgProxyAllowed(new URL(r.url)))) {
          r.body?.cancel().catch(() => {});
          sendJson(res, 415, { error: "not_an_image" });
          return;
        }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          "Content-Type": type,
          "Content-Length": buf.length,
          "Cache-Control": "public, max-age=604800",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Content-Disposition": "inline",
        });
        res.end(buf);
      } catch {
        sendJson(res, 502, { error: "img_failed" });
      }
      return;
    }

    // Proxy time-synced lyrics lookups for MiniPlayer (same reason as
    // /thumb: the lyric hosts can be unreachable from the client's network).
    // Fixed upstreams + allowlisted params only — never an open proxy.
    const lyricsRoute = LYRICS_ROUTES[url.pathname];
    if (req.method === "GET" && lyricsRoute) {
      if (!requireApiToken(req, res)) return;
      const target =
        typeof lyricsRoute.url === "function"
          ? lyricsRoute.url(url.searchParams)
          : lyricsRoute.url;
      if (!target) {
        sendJson(res, 400, { error: "invalid_params" });
        return;
      }
      const upstream = new URL(target);
      for (const key of lyricsRoute.params) {
        const v = url.searchParams.get(key);
        if (v) upstream.searchParams.set(key, v.slice(0, lyricsRoute.max || 300));
      }
      const cacheKey = upstream.toString();
      const hit = lyricsCache.get(cacheKey);
      if (hit && Date.now() - hit.at < LYRICS_CACHE_MS) {
        res.writeHead(hit.status, relayedHeaders(hit.type));
        res.end(hit.body);
        return;
      }
      try {
        let r = await fetch(upstream, {
          headers: { "User-Agent": "MiniPlayer lyrics proxy (meet music-bot)" },
          signal: AbortSignal.timeout(12_000),
        });
        let body = await r.text();
        // Google's "gtx" translate answers servers with 429 (too many
        // requests); its "dict-chrome-ex" endpoint still works. Reshape that
        // answer into the gtx format the app reads.
        if (url.pathname === "/lyrics/translate" && r.status === 429) {
          const alt = new URL("https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex");
          for (const k of ["sl", "tl", "q"]) {
            const v = upstream.searchParams.get(k);
            if (v) alt.searchParams.set(k, v);
          }
          const r2 = await fetch(alt, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(12_000) });
          if (r2.ok) {
            const j = await r2.json();
            const first = Array.isArray(j) ? j[0] : null;
            const text = Array.isArray(first) ? first[0] : first;
            const src = Array.isArray(first) ? first[1] : upstream.searchParams.get("sl");
            if (typeof text === "string") {
              body = JSON.stringify([[[text, upstream.searchParams.get("q") || "", null, null, 1]], null, src || "auto"]);
              r = { status: 200, headers: new Headers({ "content-type": "application/json; charset=utf-8" }) };
            }
          }
        }
        // Cache answers and clean misses; don't pin transient upstream errors.
        if (r.status === 200 || r.status === 404) {
          lyricsCache.set(cacheKey, {
            at: Date.now(),
            status: r.status,
            type: r.headers.get("content-type") || "application/json",
            body,
          }, body.length * 2);
        }
        res.writeHead(r.status, relayedHeaders(r.headers.get("content-type") || "application/json"));
        res.end(body);
      } catch {
        sendJson(res, 502, { error: "lyrics_upstream_failed" });
      }
      return;
    }

    // Lyrics that take more than one relayed request: YouTube Music's
    // Lyrics tab and YouTube captions for the exact video. (Genius answers
    // servers with 403, its bot check, so it isn't offered.)
    // { lines: [{ms, text}], timed } or 404; cached like the relays.
    if (req.method === "GET" && (url.pathname === "/lyrics/ytmusic" || url.pathname === "/lyrics/ytcaptions")) {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      const key = `${url.pathname}|${id}`;
      const hit = lyricsCache.get(key);
      if (hit && Date.now() - hit.at < LYRICS_CACHE_MS) {
        res.writeHead(hit.status, { "Content-Type": hit.type });
        res.end(hit.body);
        return;
      }
      try {
        let out = url.pathname === "/lyrics/ytmusic" ? await ytmLyrics(id) : await ytCaptions(id);
        // YouTube Music isn't offered where it places some mirrors (the US
        // one is seen as Iran): a mirror that got nothing asks home.
        if (!out && url.pathname === "/lyrics/ytmusic" && !homeCatalog && archive) {
          out = (await archive.home.post("/archive/ytm-lyrics", { id }, 20_000).catch(() => null))?.lyrics || null;
        }
        const status = out ? 200 : 404;
        const body = JSON.stringify(out || { error: "not_found" });
        lyricsCache.set(key, { at: Date.now(), status, type: "application/json", body }, body.length * 2);
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        sendJson(res, 502, { error: "lyrics_upstream_failed" });
      }
      return;
    }

    // Proxy YouTube thumbnails: i.ytimg.com is blocked for some MiniPlayer
    // users (e.g. Iran without VPN) while this host stays reachable.
    if (req.method === "GET" && url.pathname === "/thumb") {
      if (!requireApiToken(req, res, { optional: true })) return;
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      if (url.searchParams.get("hd") === "1") {
        const hd = await upstreamCache
          .get(
            `thumb|${id}|hd`,
            async () => {
              const b = await hdThumb(id);
              if (!b) throw new Error("thumb_not_found");
              return { value: b, bytes: b.length };
            },
            { ttlMs: 24 * 3600_000, route: "thumb", maxEntryBytes: 300 * 1024 },
          )
          .catch(() => null);
        const body = hd?.value;
        if (body) {
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Content-Length": body.length,
            "Cache-Control": "public, max-age=604800, immutable",
            "X-MP-Cache": hd.state,
          });
          res.end(body);
        } else {
          sendJson(res, 404, { error: "thumb_not_found" });
        }
        return;
      }
      const loadThumb = async () => {
        for (const name of ["hqdefault", "mqdefault", "default"]) {
          try {
            const upstream = await fetch(
              `https://i.ytimg.com/vi/${id}/${name}.jpg`,
              { signal: AbortSignal.timeout(10_000) },
            );
            if (!upstream.ok) continue;
            const body = Buffer.from(await upstream.arrayBuffer());
            return { value: { body, type: upstream.headers.get("content-type") || "image/jpeg" }, bytes: body.length };
          } catch {
            // try the next size
          }
        }
        throw new Error("thumb_not_found");
      };
      try {
        const { value, state } = await upstreamCache.get(`thumb|${id}|sd`, loadThumb, {
          ttlMs: 24 * 3600_000,
          route: "thumb",
          maxEntryBytes: 300 * 1024,
        });
        res.writeHead(200, {
          "Content-Type": value.type,
          "Content-Length": value.body.length,
          "Cache-Control": "public, max-age=604800, immutable",
          "X-MP-Cache": state,
        });
        res.end(value.body);
      } catch {
        sendJson(res, 404, { error: "thumb_not_found" });
      }
      return;
    }

    // Proxy audio through this host so clients are not bound to the server's
    // googlevideo IP (needed for MiniPlayer on another network).
    // --- Share a clip: a 5–60 s MP3 piece of a song (title/artist/cover in).
    if (req.method === "GET" && url.pathname === "/clip") {
      if (!requireApiToken(req, res)) return;
      const p = clipParams(url.searchParams);
      if (!p) {
        sendJson(res, 400, { error: "invalid_clip" });
        return;
      }
      if ((globalThis.__clips || 0) >= 2) {
        sendJson(res, 429, { error: "busy" });
        return;
      }
      globalThis.__clips = (globalThis.__clips || 0) + 1;
      let made = null;
      try {
        const localFile = archive ? await archive.localFile(p.id).catch(() => null) : null;
        made = await makeClip(p, {
          ytdlp: YTDLP_BIN,
          ffmpeg: FFMPEG_BIN,
          ytdlpArgs: [...ytdlpNetArgs(), ...ytdlpCookieArgs()],
          localFile,
        });
        res.setHeader("X-MP-Source", localFile ? `archive:${archive.serverId}` : "youtube");
        const size = statSync(made.file).size;
        res.writeHead(200, {
          "Content-Type": made.mime || "audio/mpeg",
          "Content-Length": size,
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(made.name)}`,
        });
        const dir = made.dir;
        const stream = createReadStream(made.file);
        stream.on("close", () => rmSync(dir, { recursive: true, force: true }));
        stream.pipe(res);
      } catch (e) {
        if (made) rmSync(made.dir, { recursive: true, force: true });
        console.error("clip failed:", String(e).slice(0, 300));
        if (!res.headersSent) sendJson(res, 502, { error: "clip_failed" });
      } finally {
        globalThis.__clips -= 1;
      }
      return;
    }

    // --- Clean song info for matching lyrics in the app.
    if (req.method === "GET" && url.pathname === "/song/meta") {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!archive || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const meta = songMetaWithIsrc(await archive.home.lookup(id).catch(() => null), catalog, id);
      if (!meta && storeReads && catalog && !catalog.has(id)) {
        const r = await storeReads.song("/song/meta", id, { user: req.mpUser });
        if (r) {
          sendJson(res, r.status, r.status === 200 ? blocks.mark(r.body, id) : r.body);
          return;
        }
      }
      sendJson(res, meta ? 200 : 404, blocks.mark(meta, id) || { error: "not_found" });
      return;
    }
    // The Videos list for a song, and the listener's choice from it.
    if (req.method === "GET" && url.pathname === "/video/candidates") {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      const q = url.searchParams;
      try {
        const hint = { title: (q.get("title") || "").slice(0, 200), artist: (q.get("artist") || "").slice(0, 200), durationS: Number(q.get("d")) || null };
        sendJson(res, 200, blocks.hide(await videoChoices(id, hint, req.mpUser || "owner")));
      } catch (e) {
        console.error("[video] candidates:", e.message);
        sendJson(res, 502, { error: "search_failed" });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/video/choose") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 2_000).catch(() => ({}));
      const id = String(body.id || "").replace(/^yt_/, "");
      const src = String(body.videoId || "");
      if (!catalog || !/^[A-Za-z0-9_-]{11}$/.test(id) || !/^[A-Za-z0-9_-]{11}$/.test(src)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      if (blocks.any([id, src])) {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      sendJson(res, 200, catalog.videoVote(id, req.mpUser || "owner", src, String(body.title || "").slice(0, 200) || null));
      return;
    }

    // "Wrong video?" from the app.
    if (req.method === "POST" && url.pathname === "/video/report") {
      if (!requireApiToken(req, res)) return;
      const body = await readBody(req, 2_000).catch(() => ({}));
      const id = String(body.id || "").replace(/^yt_/, "");
      if (!archive || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { error: "invalid_id" });
        return;
      }
      try {
        const out = catalog ? await reportVideo(id) : await archive.home.post("/archive/video-report", { id }, 20000);
        sendJson(res, 200, out);
      } catch {
        sendJson(res, 502, { error: "report_failed" });
      }
      return;
    }

    // --- Music videos (archived in the Telegram channel; servers keep only a
    // temporary file while a video is being downloaded and uploaded).
    if (req.method === "GET" && (url.pathname === "/video/info" || url.pathname === "/video" || url.pathname === "/video/prepare")) {
      if (!requireApiToken(req, res)) return;
      const id = String(url.searchParams.get("id") || "").replace(/^yt_/, "");
      if (!archive || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, archive ? 400 : 404, { error: archive ? "invalid_id" : "no_archive" });
        return;
      }
      // A video the listener chose from the Videos list (v=), otherwise:
      // official audio tracks play their matched music video instead.
      const chosen = url.searchParams.get("v") || "";
      const map = /^[A-Za-z0-9_-]{11}$/.test(chosen)
        ? { srcId: chosen }
        : await archive.home.videoMap(id).catch(() => ({ srcId: id }));
      const src = map?.srcId || null;
      // The video matched to this song may be the one taken down.
      if (blocks.has(src)) {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      if (url.pathname === "/video/info") {
        if (!src) {
          sendJson(res, 200, { hasVideo: false, stored: false, width: null, height: null });
          return;
        }
        const [song, video] = await Promise.all([
          src === id ? archive.home.lookup(id).catch(() => null) : null,
          archive.home.videoLookup(src).catch(() => null),
        ]);
        const hasVideo = video ? video.status !== "none" : src !== id || Boolean(chosen) || needsVideo(song);
        sendJson(res, 200, { hasVideo, stored: video?.status === "stored", width: video?.width || null, height: video?.height || null });
        return;
      }
      if (!src) {
        sendJson(res, 404, { error: "no_video" });
        return;
      }
      if (url.pathname === "/video/prepare") {
        sendJson(res, 200, await prepareVideo(src).catch(() => ({ state: "busy" })));
        return;
      }
      await handleVideo(req, res, src);
      return;
    }

    if (req.method === "GET" && url.pathname === "/audio") {
      if (!requireApiToken(req, res)) return;
      const pageUrl = playableUrl(url.searchParams.get("url") || "");
      if (!isAllowedMediaUrl(pageUrl) || !needsExtractor(pageUrl)) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      if (archive && (await archive.handleAudio(req, res, pageUrl, url.searchParams.get("q") || ""))) return;
      res.setHeader("X-MP-Source", "youtube"); // not archived (or archiving elsewhere)
      pipeExtractorAudio(
        pageUrl,
        req,
        res,
        userCookieArgs(ytSessionHeader(req, "cookie")),
        url.searchParams.get("q") || "",
        archive,
      );
      return;
    }

    const roomMatch = url.pathname.match(
      /^\/rooms\/([a-z0-9]{8,40})(?:\/(enqueue|pause|resume|skip|stop|status))?$/,
    );
    if (!roomMatch) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    // Meet's own server (app/api/music) is the only caller: it sends the
    // server key. Open before 2026-12, so anyone could make the bot join a
    // call and fetch any address (ROOMS_OPEN=1 keeps that for an old Meet).
    if (serverAuth.configured && process.env.ROOMS_OPEN !== "1" && !serverHas(req, "peer")) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const roomId = roomMatch[1];
    const action =
      roomMatch[2] ||
      (req.method === "GET" ? "status" : null);

    if (!isValidRoomId(roomId) || !action) {
      sendJson(res, 400, { error: "invalid_request" });
      return;
    }

    // Status polls must not create lasting sessions (panel refreshes often).
    if (action === "status" && req.method === "GET") {
      const existing = sessions.get(roomId);
      sendJson(res, 200, existing ? publicStatus(existing) : idleStatus(roomId));
      return;
    }

    const session = getOrCreateSession(roomId);

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    if (action === "enqueue") {
      const body = await readBody(req);
      // Never the server's own network (ffmpeg fetches it from inside).
      const mediaUrl = playableUrl(body.url);
      if (!isAllowedMediaUrl(mediaUrl) || !isPublicHttpUrl(mediaUrl)) {
        sendJson(res, 400, { error: "invalid_url" });
        return;
      }
      if (blocks.has(videoIdFromUrl(mediaUrl))) {
        sendJson(res, 451, { error: "unavailable" });
        return;
      }
      const status = await handleEnqueue(session, mediaUrl);
      sendJson(res, 200, status);
      return;
    }

    if (action === "pause") {
      sendJson(res, 200, await handlePause(session));
      return;
    }
    if (action === "resume") {
      sendJson(res, 200, await handleResume(session));
      return;
    }
    if (action === "skip") {
      sendJson(res, 200, await handleSkip(session));
      return;
    }
    if (action === "stop") {
      sendJson(res, 200, await handleStop(session));
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    const status = error?.status || 500;
    console.error("[music-bot] request error:", error);
    sendJson(res, status, {
      error: status === 500 ? "server_error" : error.message || "error",
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[music-bot] listening on :${PORT}`);
});

// Safety net if a ParticipantDisconnected event is missed.
setInterval(() => {
  for (const session of sessions.values()) {
    if (session.room?.isConnected) {
      scheduleLeaveIfEmpty(session);
    }
  }
}, EMPTY_ROOM_SWEEP_MS).unref();

async function shutdown() {
  console.log("[music-bot] shutting down");
  try {
    push?.flush();
  } catch (e) {
    console.error("[push]", e.message);
  }
  for (const session of [...sessions.values()]) {
    await disconnectSession(session);
  }
  await dispose().catch(() => undefined);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

// A failed background task (e.g. a write on a full disk) is logged, not fatal.
process.on("unhandledRejection", (e) => console.error("[music-bot] unhandled:", e?.stack || e));
// A busy catalog (another writer held the lock past busy_timeout) in a
// fire-and-forget path is not worth a restart; anything else still crashes.
process.on("uncaughtException", (e) => {
  if (e?.code === "ERR_SQLITE_ERROR" && (e.errcode & 0xff) === 5) {
    console.error("[music-bot] busy catalog, skipped:", e.stack?.split("\n").slice(0, 4).join(" | "));
    return;
  }
  console.error(e?.stack || e);
  process.exit(1);
});
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
