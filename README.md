# THE LAB

A personal cocktail experimentation PWA for iPhone. It combines a private on-device bar inventory, preference profile, tasting notes, ratings, JSON backups, an offline recommendation engine, and a Gemini-powered AI bartender proxied through a Cloudflare Worker.

## Architecture

```text
iPhone Safari / Home Screen PWA
└── Cloudflare Worker free tier
    ├── static assets: HTML, CSS, JS, manifest, icons, splash images
    ├── service worker app-shell cache for offline use
    ├── localStorage for inventory, compressed bottle thumbnails, recipes, activity history, ratings, notes, and preferences
    ├── POST /api/recommend for cocktail generation
    └── POST /api/analyze-bottle for label-photo intake
        ├── GEMINI_API_KEY and ACCESS_TOKEN stored only as server-side Worker secrets
        ├── hard daily Gemini cap (SQLite-backed Durable Object, default 20 calls/day)
        ├── seven-day recommendation and exact-photo caches
        └── Google Gemini Interactions API, configurable free-tier-eligible model
```

This uses **Cloudflare Workers static assets**, which is a genuinely free hosting option and the current Cloudflare-recommended model for new full-stack apps. It is simpler than a separate Pages project plus Pages Function: one Worker serves both the app shell and `/api/recommend` from the same HTTPS origin.

There is no database subscription and no server-side user database. Inventory, compressed bottle thumbnails, preferences, recipes, activity history, ratings, experimental notes, and cached recommendations stay in browser storage on the device. Export backups before replacing the phone or clearing Safari website data.

## Cost design

Target operating cost is **$0/month**:

- Cloudflare Workers Free includes static assets, Worker requests, secrets, and the Cache API within free daily limits.
- Google AI Studio can issue a Gemini API key for an unbilled free-tier project. Do not attach a billing account or purchase credits.
- The default model is `gemini-3.5-flash-lite`, currently documented by Google as a stable Flash-Lite model recommended for new projects and reported as free-tier eligible. It is configurable through `GEMINI_MODEL` because Google's model lineup and free-tier eligibility change over time.
- **Assumption: no billing is enabled anywhere.** The Cloudflare account stays on Workers Free and the Google AI Studio project has no billing account attached. On both free tiers, exceeding a limit returns an error rather than a charge.
- The Worker enforces a **hard daily cap on Gemini calls** (`DAILY_LIMIT_GLOBAL`, default **20/day**, resetting at midnight Pacific) shared by `/api/recommend` and `/api/analyze-bottle`. The counter lives in a single SQLite-backed Durable Object (`UsageQuota`), which processes requests one at a time, so the cap holds across all Cloudflare locations and concurrent requests. SQLite-backed Durable Objects are included in Workers Free. `DAILY_LIMIT_PER_IP` (default 20, never above the global cap) adds a per-IP limit.
- If the quota counter is missing or unavailable, the Worker fails closed: it returns an error and does not call Gemini.
- When a cap is hit the Worker returns HTTP 429 `{ "error": "quota", "scope": "ip" | "global" | "gemini", "limit": 20, "message": "…" }` (503 with `"scope": "unavailable"` if the counter is down). Nothing retries automatically and there is no paid fallback.
- The app also keeps a client-side limit of 20 AI requests/day per device, and after any quota error it pauses AI calls on that device for the rest of the day.
- Cache hits (identical recommendation requests or the exact same compressed photo) do not call Gemini and do not use quota.
- Identical recommendation requests can be served from Cloudflare's cache and the client-side cache without another Gemini call. Re-analyzing the exact same compressed bottle photo can also use the Cloudflare cache.

## Required accounts

You need two free accounts:

1. **Google AI Studio** — create a Gemini API key at <https://aistudio.google.com/apikey>. Do not enable billing.
2. **Cloudflare** — create a free account at <https://dash.cloudflare.com/sign-up>.

No paid subscription, paid database, or paid API plan is required.

## Deploy

### One-time setup

1. Install a current LTS version of Node.js.
2. Clone this repository.
3. Install dependencies:

   ```bash
   npm install
   ```

4. Authenticate Wrangler with the free Cloudflare account:

   ```bash
   npx wrangler login
   ```

5. Create the initial deployment:

   ```bash
   npm run deploy
   ```

6. Store the Gemini key and a random private access token as server-side secrets:

   ```bash
   npx wrangler secret put GEMINI_API_KEY
   openssl rand -hex 24   # generate a token; save the output for your phone
   npx wrangler secret put ACCESS_TOKEN
   ```

   Paste each secret at its prompt. Never commit either value or put the Gemini key in frontend code. `wrangler secret put` creates and deploys a new Worker version containing the secret binding.

7. Open the deployed URL on your iPhone, go to Settings → **Private AI access**, paste the random `ACCESS_TOKEN` value, and tap **Save access token**. The token is stored only in that device's local storage and is excluded from JSON backups.

### Publish or update

```bash
npm run deploy
```

Wrangler prints the production `https://the-lab.<your-subdomain>.workers.dev` URL. Open that URL in Safari on the iPhone.

### Worker configuration

The two secrets are required for AI generation; the model and daily limits already have conservative defaults:

```bash
npx wrangler secret put GEMINI_API_KEY   # required for AI
npx wrangler secret put ACCESS_TOKEN     # required for AI proxy access
```

Non-secret variables live under `[vars]` in `wrangler.toml`:

```toml
[vars]
DAILY_LIMIT_GLOBAL = "20"   # hard cap on Gemini calls per day, all routes combined
DAILY_LIMIT_PER_IP = "20"   # per-IP cap, clamped to DAILY_LIMIT_GLOBAL
# GEMINI_MODEL = "gemini-3.5-flash-lite"
```

Keep the daily cap within the Gemini free-tier requests-per-day limit for your model. `wrangler.toml` also declares the `USAGE_QUOTA` Durable Object binding and its `new_sqlite_classes` migration; `npm run deploy` applies them. Redeploy after editing `wrangler.toml`.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars locally; never commit it
npm run dev
```

Then open the printed local URL and save the same local `ACCESS_TOKEN` in Settings. Without `.dev.vars`, the UI still works but AI generation falls back to the offline engine.

## iPhone installation

1. Open the deployed `https://…workers.dev` or custom-domain URL in **Safari**.
2. Tap **Share**.
3. Tap **Add to Home Screen**.
4. Launch **THE LAB** from the icon.

The app includes standalone display metadata, Apple touch icons, iPhone startup images, mobile-safe-area layout, and an offline app-shell service worker.

## Bottle photo intake

### Single bottle

Inventory → **Single bottle** → **Take or choose bottle photo** uses the iPhone camera or photo library through a standard browser file picker. The app compresses the image on-device and immediately sends the compressed copy to `/api/analyze-bottle` (a loading state shows while the label is read), then pre-fills the inventory form for review. Nothing is saved until you tap **Add ingredient**. **Read label again** re-sends the same compressed photo, which is normally served from the Worker cache without using quota. When editing an existing ingredient, a new photo is not analyzed automatically; tap **Read label again** to refill the fields.

### Scan multiple bottles

1. Inventory → **Scan multiple bottles**.
2. Tap **Photograph next bottle** repeatedly (or **Choose several photos** from the library). Each photo is compressed on-device and queued.
3. The queue sends one photo at a time to `/api/analyze-bottle`. Each result appears in the review list with its thumbnail, confidence, and editable name, category, amount, and notes. Low-confidence reads are flagged.
4. For each bottle tap **Confirm & add** to save it to inventory, or **Discard**. Nothing is added to inventory without that tap, so a misread label cannot silently corrupt inventory.

Unconfirmed results are kept on the device (thumbnails and parsed fields only) until you confirm or discard them, so closing the app does not lose analyzed bottles. The list holds up to 30 bottles.

If the daily quota is hit mid-batch, the queue stops immediately without retrying. Already-analyzed bottles stay in the review list, and the remaining photos become manual-entry cards with their thumbnails. Any other server error (offline, bad access token, Gemini error) also stops the queue the same way. A photo the Worker rejects as invalid only affects that card.

### Photo privacy and storage

Only compressed images leave the device: about 1000 px JPEG for analysis, never the original. Only a 420 px JPEG thumbnail is ever stored, and only if **Keep a compressed thumbnail** (single) or **Keep compressed thumbnails** (batch) is checked. Thumbnails are included in backups. Full-resolution photos are never uploaded or persisted.

If the label is unclear, the AI quota is exhausted, or the device is offline, every field remains editable and manual inventory entry continues to work.

## Activity history

The **History** tab keeps a local chronological record of up to 500 events. It records unique cocktails generated in the Lab (including unsaved experiments), saved recipes, ratings, tasting-note updates, removed recipes, and inventory additions, edits, and removals. Search scans cocktail names, bottle names, ingredients, notes, and event details; filters narrow the timeline to cocktails or inventory.

Existing recipes and inventory are seeded into history on first launch after upgrading, using their original creation timestamps when available. History entries deliberately exclude bottle photos and full recipes beyond compact ingredient lists so the timeline does not consume much device storage.

Settings → **Export readable history** downloads a human-readable Markdown timeline separate from the machine-readable JSON backup.

## Backup format

Settings → **Export JSON** downloads a versioned backup containing:

- inventory, including compressed bottle thumbnails when photo intake is used
- preferences
- saved recipes
- ratings and tasting notes
- activity history
- experimental notes
- local AI cache metadata

Use **Import JSON** on the same or another device to replace local state with a backup.

## Security and quota behavior

- The Gemini key and access token are read only from `env.GEMINI_API_KEY` and `env.ACCESS_TOKEN` inside the Cloudflare Worker.
- `POST /api/recommend` and `POST /api/analyze-bottle` require the private bearer-style access token before they can consume Gemini quota.
- The Gemini key is never shipped in HTML, JavaScript, the manifest, or the service worker; the access token is entered per device and excluded from backups.
- Gemini requests use the Interactions API with `store: false` and prefix caching disabled so notebook payloads are not retained for server-side conversation state. AI generation still necessarily sends the relevant inventory/preference/rating/note context to Google; bottle analysis necessarily sends the selected label photo to Google. Review Google's current free-tier data-use terms before using AI with sensitive notes or images.
- Quota errors (the Worker's hard daily cap or Gemini's own free-tier limit) return HTTP 429 with `error: "quota"` and a readable message. Neither the Worker nor the app retries.
- AI failures automatically fall back to deterministic local formulation.
- Repeated identical prompts can be served from Cloudflare's cache and the client-side cache instead of calling Gemini again.
- Do not enable Google billing unless you explicitly decide to leave the free tier.

## Repository layout

```text
public/                  static PWA assets served by the Worker
public/app.js            local state, local recommendation engine, AI client
public/sw.js             offline app-shell service worker
worker.js                Cloudflare Worker and secure Gemini proxy
wrangler.toml            Worker/static-assets configuration
.dev.vars.example        local secret template; copy to .dev.vars
scripts/validate.js      lightweight deployment sanity checks
```
