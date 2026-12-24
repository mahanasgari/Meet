# Recommender v2: our own signals first, YouTube second

Status: built and tested on branch `recommender-v2`, **off by default**
(`RECOMMENDER=v1`). Nothing in the app has to change: `/recommend`,
`/recommend/similar` and `/song/related` keep their JSON shapes.

## Files

| File | What it does |
| --- | --- |
| `src/rec_signals.js` | Pure functions: sound, tempo, key, tag and language similarity; the "ours" score; the YouTube blend; mood, discovery, popularity and language factors; MMR. |
| `src/rec_neighbors.js` | Song features in batches, the in-memory sound index, `NeighborFinder` (one song's own neighbours), `SqlNeighborStore` (table `rec_neighbors`), `RecBuilder` (background job). |
| `src/recommend_v2.js` | `RecommenderV2`: same API as v1 (`similarTo`, `forUser`, `historyOf`, `users`, `stats`, `build`) plus `explainSimilar`, `explainUser`, `seedsToBuild`. |
| `src/rec_eval.mjs` | Offline comparison of v1, v2, YouTube-only and ours-only. |
| `src/recommend.js` | v1, unchanged except for a public `model()`. v2 reads v1's listening model. |
| `test/rec_*.test.mjs`, `test/recommend_v2.test.mjs` | Tests. `test/rec_fixture.mjs` holds the shared fixtures and the synthetic world. |

## How it works

Like most streaming recommenders, v2 runs in two stages. Candidate
generation collects neighbours of the songs you play from several sources.
Ranking then scores those candidates for you and spreads the list out.

### 1. Signals: what makes two songs neighbours

Each signal gives a "part" between 0 and 1:

| Part | Where it comes from | How |
| --- | --- | --- |
| `co` | Co-listening: sessions of our listeners (the `plays` table and the app's `users/*.jsonl` files). v1 already builds this. | `sim(a,b) = Σ 1/distance / sqrt(n(a)·n(b))` over a 5-song window in sessions with gaps under 30 minutes, clamped to 1. It changes every 30 minutes, so it is added at request time and not stored. |
| `ext` | `lastfm_similar` (both directions) and `lb_similar` (scaled by the seed's best score, × 0.8) | The similarity value. |
| `tag` | `song_tags`: Last.fm, analysis genres, mood tags | Weighted cosine with idf, so rare tags count more than "pop". Noise tags ("seen live", years, ...) are ignored. idf comes from a capped count (`LIMIT 20001`) on the `song_tags_tag_w` index and is cached. |
| `artist` | `song_artists`, `artist_related`, `lastfm_artist_similar`, `lb_artist_similar` | Same artist = 1. A similar artist gets 0.7/(1+rank/5), or 0.7·match (Last.fm), or 0.5·score/best (ListenBrainz). |
| `audio` | `song_analysis` (128k analysed songs) | Sound vector of 12 values (energy, danceability, valence, arousal, happy, sad, relaxed, aggressive, party, acoustic, electronic, instrumental). `audioSim = 0.8·(1 − mean abs diff) + 0.1·tempo + 0.1·key`. Tempo treats half and double time as equal, and songs 25% apart score 0. Key uses the Camelot wheel: same key 1, a neighbour or the relative key 0.8, anything else 0.4. Raw values crowd into 0.7–0.95, so `audio = max(0, (audioSim − 0.8) / 0.2)`. |
| `lang` | Title/artist script (`guessLang`), or a known Persian artist (`persian_artists`) | Multiplier: same or unknown 1, fa↔ar 0.8, otherwise 0.55. |

### 2. The "ours" score of a neighbour

```
ours = (1.5·co + 0.9·ext + 0.7·tag + 0.5·artist + 0.6·audio·g) · lang
g    = 1 if any of co, ext, artist > 0 or tag ≥ 0.15, else 0.5
```

Sound alone is weak evidence, because very different songs can measure
alike. Each seed's list is then scaled so its best item is 1.

### 3. YouTube as the second source

For each seed, YouTube Music's `related` rows give
`yt = (related: 1, next: 0.7) / (1 + rank/10)`.

How much we trust our own list is measured per seed:

```
confidence = sqrt(min(1, strong/5 + content/20))
  strong  = neighbours with co ≥ 0.2 or ext ≥ 0.3
  content = neighbours with only tag ≥ 0.3 or audio ≥ 0.5 (same-artist songs don't count)
ytShare    = base + (1 − base)·(1 − confidence)          base = REC_YT_WEIGHT (default 0.35)
score      = (1 − ytShare)·ours + ytShare·yt + 0.1·min(ours, yt)     (both agree: bonus)
score     *= skip factor (v1's: songs most people skip, and "A then B skipped")
source     = "both" if ours ≥ 0.05 and yt ≥ 0.05, else whichever gave more
```

When we know nothing about a song (a cold song: no co-listening, no
analysis, no tags), the result is YouTube's list in YouTube's order. When we
know a lot, YouTube still has a 35% share and breaks ties.

### 4. `similarTo` (`/recommend/similar`, the `similar` row of `/song/related`)

Steps:

1. Take the blended neighbours of the seed.
2. Look up titles and status in batches. Drop songs with no title on this
   copy (home is thinned: a `related_id` may have no row), `unavailable` or
   `failed` songs, and "Unknown"/"Untitled".
3. Give a popularity nudge of `×(1 + 0.05·pop)`.
4. Keep at most 3 per artist.
5. Scale scores to 0..1.

Reasons are the strongest contributions, for example "Friends who play X also
play this", "Fans of X also like this", "Same style as X", "Sounds like X",
"Also by A", "By an artist like A", or "Related to X on YouTube Music".

### 5. `forUser` (`/recommend`)

1. **Seeds.** Long-term taste is v1's per-listener weights (14-day half-life,
   a like counts +2), damped by evidence (`min(1, plays/3)`). This is blended
   with the last 6 hours (up to 12 songs, 1/(1+i)), keeping up to 15 seeds.
   Disliked songs and songs skipped more often than finished are not seeds.
   Cold start uses the app's seed artists (`seeds=`). With no seeds at all, the
   list is friends' popular songs.
2. **Candidates.**
   - The top 60 blended neighbours of each seed, adding up `seedWeight · score`.
   - Friends' recent plays as a small prior.
   - If moods were sent, the mood model's best songs for each mood.
   - Songs like the ones you disliked or kept skipping are multiplied by `(1 − strength·sim)`.
3. **Filters.** These songs are left out:
   - Songs heard in the last 7 days, or more than 3 times.
   - Liked songs (they are already in the library).
   - Disliked songs, and songs skipped without ever being finished.
   - `disliked=` ids and `dislikedArtists=` names from the app.
   - Unplayable or untitled songs.
   - Songs not in the chosen languages, when languages were sent.
4. **Ranking** of the best 300:
   ```
   final = agg · taste · lang · mood · familiar · popularity
   taste      = 0.85 + 0.3·audioScore(timbreSim(song, seeds' weighted sound), floor 0.7)   (1 if not analysed)
   lang       = chosen languages: 1 / unknown 0.8 / other 0 (dropped)
                otherwise the learned mix of your last 60 songs: 0.4 + 0.6·share/maxShare
   mood       = 0.75 + 0.6·best fit of the asked moods (chill, happy, sad, party, romantic, energy, focus, sleep)
   familiar   = artist you play: 1 + 0.6·(0.4 − d); new artist: 1 + 0.3·(d − 0.4)      d = discovery 0..1 (default 0.4)
   popularity = 1 + 0.4·(0.4 − d)·(2·pop − 1)                                            pop = log listeners (Last.fm / ListenBrainz)
   ```
5. **Spread.** MMR with λ = 0.8 − 0.2·d: a pick that comes from the same seed
   as an earlier one loses 0.25, and a near-identical sound loses 0.35. At
   most 2 songs per artist.
6. **Reasons.** "Because you played X" (or "Because you like A" for seed
   artists), then the strongest signal. The app shows the first.

Any exception in v2 returns v1's answer, logged as `[recommend-v2]`.

### 6. Precomputed neighbours (`rec_neighbors`, background builder)

Searching every analysed song for sound-alikes is a linear scan of about
128k vectors (a few ms), too slow at request time. The builder does it ahead
of time for the songs our listeners play:

- **Table.** `rec_neighbors(video_id PK, built_at, ver, n, data)`, created by
  catalog migration v31.
  - `data` is a compact text list: `id,audio,tag,artist,ext,lang;...`, with
    each part 0..100. Only parts are stored, so a weight change needs no
    rebuild.
  - It is a rowid table, because `catalog_prune.js` walks tables by rowid and
    drops a pruned song's row.
  - It is **local**: `catalog_sync.js` `isLocal()` treats every `rec_` table
    as never synced. Each server builds its own, and no changesets go to
    peers or the store.
- **Seeds.** `seedsToBuild()` returns every song in v1's model (played in the
  last 90 days), most listened first, capped at `REC_MAX_SONGS`.
- **Steps.** Each step works for up to `REC_BUILD_BUDGET_MS` (40 ms, always at
  least one song), writes one short `BEGIN IMMEDIATE` transaction (the bot
  waits at most 2 s for a lock; these transactions take milliseconds), then
  pauses `REC_BUILD_PAUSE_MS` (1.5 s).
  - Every 20 steps it runs `PRAGMA wal_checkpoint(PASSIVE)`, never TRUNCATE or
    RESTART.
  - Progress is kept in meta `rec_build` (`{startedAt, pos}`), so a restart
    goes on from where it stopped.
- **Rebuilds.** A row is rebuilt when it is older than `REC_REBUILD_DAYS` (7)
  or `ver` changes. Rows not rebuilt for 30 days belong to songs nobody plays
  any more and are deleted at the end of a pass, 200 at a time with pauses.
  A new pass starts every 6 hours (only stale or missing rows cost anything).
- **Sound index.** Loaded at the start of a pass when it is older than a day:
  `song_analysis` read by rowid in slices of 2000 with 30 ms pauses, into
  typed arrays (about 12 MB for 90k songs, little garbage).
- **Live mode.** Seeds without a row (and every seed when the table is
  missing, for example on a read-only store copy) get a light request-time
  search: tags, artists, Last.fm/ListenBrainz, sound scored pairwise, no
  sound search. A `/recommend` call allows 3 of these. Results are cached for
  20 minutes per seed.

### Storage and speed

Measured on a synthetic catalog of 150k songs (90k analysed, 30 related per
song, 300 listeners), database in RAM (`/dev/shm`). The Germany disk is
slower, so treat these as relative numbers.

| | v1 | v2 |
| --- | --- | --- |
| `similarTo`, ms/call | 3.7 | 4.9 live, 1.3 from the table |
| `forUser`, ms/call | 47 | 18 (live or table) |
| builder, ms per song | — | about 9 (sound scan plus about 500 candidates) |
| builder heap kept | — | about 7 MB plus the 12 MB index; garbage is collected during the 1.5 s pauses |

The `rec_neighbors` row averages about **920 bytes** with 40 neighbours, plus
about 40 bytes of key and index. That puts **storage at about 37 MB per 40k
songs** (`REC_MAX_SONGS` = 40k, the default cap), about 18 MB for 20k played
songs, and about 0.7 KB per row with `REC_NEIGHBORS=30`. The real size is
shown at `/admin/api/recommend/builder` (`table.bytes`). A full first pass
over 40k songs is about 6 CPU-minutes spread over about 3–4 hours of pauses.

## Knobs (env)

| Env | Default | Meaning |
| --- | --- | --- |
| `RECOMMENDER` | `v1` | `v2` makes `/recommend`, `/recommend/similar`, `/song/related` and the archive prefetch use v2. Read by `index.js` and by the Iran catalog (`iran_catalog.js`). |
| `REC_YT_WEIGHT` | `0.35` | YouTube's share when our signals are strong (0..1). 1 = YouTube's order, 0 = ours only, unless we know nothing. |
| `REC_W_CO`, `REC_W_EXT`, `REC_W_TAG`, `REC_W_ARTIST`, `REC_W_AUDIO` | 1.5, 0.9, 0.7, 0.5, 0.6 | Weights of the "ours" score. |
| `REC_BUILD` | — | `1` runs the builder on any server (also with v1, to fill the table before switching). `0` stops it. Without it, the builder runs on home only when `RECOMMENDER=v2`. |
| `REC_BUILD_BUDGET_MS` | 40 | Work per step. |
| `REC_BUILD_PAUSE_MS` | 1500 | Pause between steps. |
| `REC_MAX_SONGS` | 40000 | Most songs with a stored row. |
| `REC_NEIGHBORS` | 40 | Neighbours kept per song. |
| `REC_REBUILD_DAYS` | 7 | Age before a row is redone. |
| `REC_BUILD_DELAY_MS` | 600000 | Wait after start before the first pass. |

`/recommend` also accepts the app's on-device choices. v2 uses them and v1
ignores them:

- `langs=fa,en`
- `moods=chill,sad` (the app's mood ids)
- `discovery=0..1`
- `disliked=<ids, yt_ ok>`
- `dislikedArtists=<names>`

## Admin and debugging (master token)

- `GET /admin/api/recommend/explain?id=<videoId>[&limit=]`: v2's list for one
  song. Each item has `why: {ours, yt, parts, pop}`, `source` and reasons. The
  answer also has the seed's `confidence`, `ytWeight` and `contentFrom`
  (`table` | `live`) and v1's list.
- `GET /admin/api/recommend/explain?uid=<uid>[&langs=&moods=&discovery=&seeds=&limit=]`:
  v2's picks with every ranking factor per item, the seeds, the learned
  language mix, each seed's neighbour stats, and v1's picks (`v1`) next to them.
- `GET /admin/api/recommend/builder`: which version answers, plus the
  builder's progress (pass, position, built, last step ms), table rows and
  bytes, and sound index size.
- With v2 on, `/recommend` items carry `source: "ours" | "youtube" | "both"`.
  The app ignores keys it doesn't know.

## Offline evaluation

The time split hides nothing from the model up to the cutoff and everything
after it:

- Every recommender is built as it was at `now − holdout-days`.
- Each listener's held-out set is the first `--holdout` songs they played,
  finished or liked after the cutoff that they had not played before
  (suggestions leave known songs out).
- Next-song pairs: consecutive plays a → b in the same session after the
  cutoff, b new to the listener. The test is whether b is in `similarTo(a, k)`.

Metrics per variant and k:

- `hitRate`: share of listeners with at least one held-out song in the top k.
- `recall`: held-out songs found in the top k, divided by held-out songs.
- `ndcg`: rank-aware recall.
- `coverage`: distinct songs suggested over all listeners / (listeners × k).
- `diversity`: distinct artists per list.
- `next`: next-song hit rate.

### On the store's copy (bl-store)

```sh
cd /path/to/music-bot     # any checkout of this branch, Node 24
node src/rec_eval.mjs --catalog /srv/mp-catalog/catalog-full.db --users /srv/mp-catalog/users \
     --holdout-days 14 --holdout 10 --k 10,20,50 --max-users 300 --json /tmp/rec-eval.json
# quicker / lighter: --no-audio (skips the 12 MB sound index), --variants v1,v2
```

- The catalog is opened read-only, so the copy is never written.
- Only `ext`, `tag`, `artist` and `audio` neighbours are computed, on demand,
  for the seeds used.
- Expect a few minutes on the 8.7 GB copy (v1's model build reads 120 days of
  plays and the listener files).
- To tune, run it again with `REC_YT_WEIGHT=0.2|0.5` or `REC_W_*` in the
  environment.
- Run it beside the store service at a quiet hour (it is single-threaded and
  read-only).

### Results on the test fixtures

`syntheticWorld()` in `test/rec_fixture.mjs` has 3 styles × 60 songs, 45
listeners and 60 days of plays. YouTube's lists are mostly the same style
plus noise. The table is the average over 6 worlds (seeds 7, 11, 23 × YouTube
noise 0.2 and 0.5) with a 14-day holdout:

| variant | hit@10 | recall@10 | recall@20 | nDCG@20 | next@10 | next@20 | coverage@20 | diversity@20 | ms/user |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1 | 0.604 | 0.123 | 0.291 | 0.174 | 0.075 | 0.157 | 0.177 | 0.683 | 9.9 |
| **v2** | **0.737** | **0.155** | **0.333** | **0.207** | **0.103** | 0.207 | 0.135 | 0.632 | 4.9 |
| YouTube only | 0.704 | 0.154 | 0.303 | 0.195 | 0.079 | 0.156 | 0.176 | 0.679 | 2.0 |
| ours only | 0.767 | 0.168 | 0.334 | 0.211 | 0.086 | 0.241 | 0.130 | 0.634 | 2.1 |

Compared with v1, v2 improves recall@10 by 26%, recall@20 by 14%, hit@10 by
22% and next-song@10 by 37%, and it is twice as fast. Coverage and diversity
are a little lower, because v2 follows strong co-listening more closely. In
this synthetic world YouTube's lists are noisier than the real ones, so
"ours only" scores slightly higher than the blend. The real data decides the
YouTube share, so run the evaluation on the store copy before switching.
Changing `REC_YT_WEIGHT` between 0.2 and 0.5 or `REC_W_*` moved the
synthetic results by at most ±0.02. The test `test/rec_eval.test.mjs` checks
that v2 is at least as good as YouTube-only on recall@20 and hit@20.

## Rollout

1. **Deploy the branch.** This runs catalog migration v31 on every server (one
   `CREATE TABLE IF NOT EXISTS`, instant).
   - The table is local, so peers and the store get no changesets for it.
   - The store copy (`/srv/mp-catalog/catalog-full.db`) and the slim copy
     don't need it: v2 then uses live mode. For schema parity (a later reseed
     from Germany's file brings it anyway) you can still add it on the store:
     stop `mp-catalog-store`, run the SQL below, start it again.
     ```sql
     CREATE TABLE IF NOT EXISTS rec_neighbors (video_id TEXT PRIMARY KEY, built_at INTEGER NOT NULL,
       ver INTEGER NOT NULL DEFAULT 1, n INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
     ```
     The store's column check (`checkSchema`) only covers synced tables, so
     leaving it out is safe.
   - Behaviour does not change: `RECOMMENDER` defaults to v1.
2. **Compare.** Run `rec_eval.mjs` on bl-store. Look at a few
   `/admin/api/recommend/explain?uid=…` and `?id=…` answers with the master
   token.
3. **Pre-build (optional).** Add `REC_BUILD=1` to Germany's env
   (`/root/music-keys.env`) and restart with `update-worker.sh`.
   - The builder starts 10 minutes after boot.
   - Watch `/admin/api/recommend/builder`, the `[slow-sql]` log and memory
     (`docker stats`; 800 MB limit).
   - If the disk is busy, raise `REC_BUILD_PAUSE_MS`.
4. **Switch.** Set `RECOMMENDER=v2` on Germany (home) and restart. The log
   says `[recommend] answering with v2`.
   - Mirrors serve these routes only when home is down. Set it there too if
     you want the same answers.
   - The Iran catalog service (`iran_catalog_main.mjs` on bl-store, if it
     runs with `USERS_DIR`) reads the same env var. Set it there too, or Iran
     answers keep coming from v1.
5. **Watch** `[recommend-v2]` errors (each one fell back to v1), `[slow-sql]`
   lines naming `rec_neighbors` / `song_tags` / `song_analysis`, and the
   per-surface skip rates in `/admin/api/recommend/stats`
   (`surfaces[].skipRate` for the shelves that use `/recommend`).
6. **Optional app change.** Send the on-device choices so v2 can use them
   (see below).

## Rollback

- **Answers.** Set `RECOMMENDER=v1` (or remove it) and restart. Answers come
  from v1 again at once; the shape is the same, so the app notices nothing.
- **Builder.** `REC_BUILD=0` stops it.
- **Table.** It can stay: about 40 MB, harmless, never synced. To reclaim the
  space: `DELETE FROM rec_neighbors;` (the space is reused by the catalog). A
  `DROP TABLE` would be re-created empty by the next start, which is also
  harmless.
- **Code.** Reverting the branch's commits leaves migration v31 recorded in
  meta. That is harmless: the table is simply unused.

## Suggested app change (not made)

`RecommendService._loadPicksNow` (`lib/services/recommend_service.dart`)
sends only `limit` and `seeds`. To use v2's ranking, also send the prefs
`SuggestEngine` already keeps:

```dart
final p = SuggestEngine.instance.prefs;            // however the engine is reached there
if (p.languages.isNotEmpty) q['langs'] = p.languages.join(',');
if (p.moods.isNotEmpty) q['moods'] = p.moods.join(',');
q['discovery'] = p.discovery.toStringAsFixed(2);
final dis = p.dislikedTracks.where((id) => id.startsWith('yt_')).take(100);
if (dis.isNotEmpty) q['disliked'] = dis.join(',');
if (p.dislikedArtists.isNotEmpty) q['dislikedArtists'] = p.dislikedArtists.take(50).join(',');
```

Picks are cached for 6 hours and invalidated when Tune changes, which is
already right for these values. Older apps keep working without them.
