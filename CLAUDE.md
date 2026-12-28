# Oregon Hunt Planner — working notes

Single-file PWA (`index.html`) for Oregon controlled-hunt draw odds and harvest
data. Family-only app. Firestore backend (compat SDK, no auth by design).
GitHub Pages serves **directly from `main`** — there is no build step, so
whatever is on `main` is what the family sees.

## Shipping (standing instruction from the owner)

- **Merge to `main` and push at the end of every turn.** The owner gave
  standing permission for this. Work still happens on the assigned feature
  branch, but a turn is not finished until it is merged into `main` and pushed
  — otherwise the change is invisible on the live site.
- **Do not re-run the full test suite against merged `main` as a pre-push
  gate.** Testing belongs in development, where it catches things; repeating
  the whole battery after the merge was redundant and slow. Still verify work
  while building it, just don't gate the merge on a second full run.
- Bump the version chip in the header (`class="ver"`) and the `CACHE` constant
  in `sw.js` when shipping user-visible changes, so the service worker rolls
  over and the owner can tell at a glance which build they're looking at.
- **Start each turn by returning to the feature branch**, since the previous
  turn's merge leaves you on `main`:
  `git checkout <branch> && git merge --ff-only main`. Editing first and
  switching later means `git checkout` refuses (or a stash pop conflicts),
  because the branch tip is behind the merge commit.

## Owner's product rules

- **Don't over-explain to hunters.** The family knows how points, choices and
  draws work. Show the number, not a paragraph about it. No "drawing this as
  your 1st choice spends all your points…" style callouts. Owner tools can
  keep instructions; hunter-facing screens should read like a field guide.
- **The app only runs installed** (home screen / installed PWA). A browser tab
  gets the install screen (`#installGate`, platform-specific steps from
  `renderInstallGate()`); the decision is made in a `<head>` script before
  first paint, and a tab never downloads hunt data.
- **Notifications are optional.** Asked once on first launch (`#notifAsk`,
  our own screen before the system prompt — a "Don't Allow" on iOS can't be
  re-asked), changeable any time in Settings (gear icon). Never make them a
  requirement.

## Layout

- `index.html` — the entire app: styles, markup, and one inline script.
  Notable sections are marked with `─── BANNER ───` comments.
- `sw.js` — offline service worker. Network-first for the page, cache-first for
  assets, never caches Firestore or Gemini.
- `scripts/fetch-odfw.mjs` — monthly ODFW scraper (draw XLSX + harvest PDF).
- `scripts/ai-queue.mjs` — headless Gemini queue drainer for the nightly Action.
- `worker/push-worker.js` — Cloudflare Worker (`hunt-planner-push`, daily
  cron 15:00 UTC) that sends web push: deadline reminders (May 1/12/15,
  ~June 20), new ODFW data, answers for saved hunts. Dedupes via
  `meta/pushState`, reports to `meta/push` (shown in Owner tools). Web Push
  encryption and VAPID signing are hand-written on WebCrypto because the
  web-push npm package doesn't run in Workers.
- **Calls tab** embeds the owner's separate ElkCalls app
  (`jeells96.github.io/ElkCalls/`, same origin) in an iframe, created on first
  tap and kept so audio survives tab switches. Change that app in its own repo.
- `scripts/scrape-synopsis.py` — pulls yellow-highlighted changes out of the
  Big Game Synopsis PDF.

## Things that will bite you

- **Derived-value cache.** `grade`/`blendHarvest`/`trendData`/`specialKeys` and
  friends are memoised behind `invalidate()`. Anything that mutates `S.years`,
  `P`, or the stored tag definitions must call it — `saveLocal()` and
  `savePrefs()` already do.
- **localStorage is near its limit.** Safari counts UTF-16, ~5 MB. The
  offline copy is packed (`packYears`: per-point rows as arrays, no per-hunt
  harvest or derived values, which `applyHarvest` rebuilds on load): five
  seasons ~2.8 MB. `saveLocal()` still trims the oldest season if it must, and
  stores a `snap` fingerprint of every season so a trimmed one isn't announced
  as "new data" next launch.
- **Gemini model choice is the whole ballgame on the free tier.** `AI_MODELS`
  is a ladder tried in order, dropping to the next on 503/404. Measured live:
  `gemini-flash-latest` returned 503 "experiencing high demand" on essentially
  every real prompt (47s to fail) and refused every grounded call with a 429 —
  which is why nightly runs managed ~4 answers against a 1,600-item queue.
  `gemini-2.5-flash` answers AND grounds fine on the same key. Never assume a
  429/503 means "out of quota": probe the API before concluding anything.
- **Quota is per MODEL, not just per key — including "daily".** A 429 whose
  QuotaFailure names PerDay applies to that model, not the key: the key that
  reported a daily limit answered fine on the same model a minute later and on
  another model immediately. So `aiCallKey` walks the ladder on 429 as well as
  503, and only when EVERY model is out does `keyOffN` get stamped. Getting
  this wrong benches the family's only working key for a day it could still be
  answering — it happened twice while building this.
- **Web search can vanish for months on a free key.** The 200 sourced
  answers all arrived Sep 16–26 2026 (~20/day); from then on every grounded
  call 429s on every model while plain calls still return 200, with no
  QuotaFailure detail. Owner tools show "Last answer with sources" and warn
  when it goes stale. A fresh key from a new Google project is the fix.
- **Grounding refusal is per (key, model) and runtime-only** (`_aiGroundOut`).
  Never persist it as a per-key day-marker: gemini-2.5-flash grounds fine on
  the same key flash-lite refuses, and the sourced research is the point.
- **Counts come from `:runAggregationQuery`, not from a page of docs.** The
  queue runs to four figures; the first cut of the progress view fed a
  `limit(300)` snapshot into the coverage maths and reported ~1,300 queued
  questions as "not asked" with an ETA 5x too rosy. `FB_CONFIG` exists so REST
  endpoints the compat SDK doesn't expose can reuse the project and key.
- **`keyDeadN` is permanent, `keyOffN` clears daily.** A 403 "project has been
  denied access" never recovers; benching it as a day-marker meant re-probing a
  dead key forever while the panel claimed it was "running on the next key".
- **The nightly run reports through `ai_log`, not console.log.** The GitHub
  Actions log is invisible to the owner. One summary row per run, plus a
  `meta/aiPulse` heartbeat so a run killed by the job timeout is
  distinguishable from one that never fired. A real 250-item run takes ~47 min,
  so the timeout is 75.
- **GitHub disables scheduled workflows after 60 days without a commit** (public
  repo). It killed both jobs on 2026-11-16 and nobody noticed for six weeks.
  The nightly job re-enables both through the API every run to reset the
  clock. If they still die, the AI panel's "has not reported in N days" verdict
  is the alarm — re-enable with `gh api -X PUT .../actions/workflows/<file>/enable`. Only the Action prunes `ai_log` —
  a phone-side pruner would read 200 docs per drain pass and race other devices.
- **The Gemini key is intentionally in the client.** Free tier, no billing
  attached — the owner's explicit choice. It is base64-wrapped only because
  GitHub push protection blocks the literal string. Same for `scripts/ai-queue.mjs`.
- **Push keys.** The VAPID public key is `meta/push.publicKey` and the Worker
  var `VAPID_PUBLIC_KEY`; the private key exists ONLY as the Worker secret
  `VAPID_PRIVATE_JWK`. Never commit, log or print it. The Worker checks the
  pair matches before signing and reports a mismatch to Owner tools.
- **Deploying the Worker** uses the Cloudflare token saved on this repo's own
  cloud environment ("ODFW"), entered via the secure credential form — not the
  default environment's token, which belongs to another project. Redeploy:
  `PUT /accounts/{id}/workers/scripts/hunt-planner-push` (multipart, module
  syntax, metadata with `keep_bindings: ["secret_text"]` so the secret
  survives). New cron schedules took ~10 min to start firing.
- **Design tokens keep their old names.** `--gold` is the accent (blaze
  orange), `--card2` an inset surface, `--onaccent` text on the accent. Inline
  styles across the script reference these, so change values, not names.
  Icons come from the SVG sprite at the top of `<body>` via `ic('name')` —
  don't reintroduce emoji as icons.
- **ODFW's per-point rows count only the preference-point pass.** Random-draw
  winners (~25% of tags) appear only in the hunt totals, so a per-point drawn
  rate is a MINIMUM (shown with "≥"), the 0-point row always reads 0, and a
  hunt where total drawn = total applicants means everyone drew at every level
  (sure tag at 0). `derive()` (app and scraper) and `oddsInfo()` encode this;
  verified against all 462 hunts in the 2026 files. Never present a blended or
  modelled odds number: random winners skew low-point, so an even split is wrong.
- **Facts, not projections.** Show what ODFW reported for the selected season.
  No estimates, trend predictions, "this year" promises, or interpretations
  stated as fact. A dash beats a guessed number.
- **AI answers are shown only if they cite web sources** (`aiSourced()`). Hunt
  questions are queued with `needSrc: true`: the engine never falls back to a
  plain (unsearched) answer, a reply with no sources fails the item, and a
  daily search-quota wall pauses until midnight Pacific. Unsourced answers are
  re-asked under `<hunt>__<q>__src`. The Q&A box was removed for the same reason.
- **Season default.** Seasons load oldest-first; unless `S.yearPinned`, the
  app follows the newest. The old code locked in whichever loaded first (2022)
  and every fresh install showed four-year-old odds as current.
- **AI text is untrusted.** Always render it through `aiHtml()` (escape first,
  then format), never raw into `innerHTML`.
