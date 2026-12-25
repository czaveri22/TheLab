# THE LAB

A personal cocktail experimentation PWA for iPhone. It combines a private on-device bar inventory, preference profile, tasting notes, ratings, JSON backups, an offline recommendation engine, and a Gemini-powered AI bartender proxied through a Cloudflare Worker.

## Architecture

```text
iPhone Safari / Home Screen PWA
└── Cloudflare Worker free tier
    ├── static assets: HTML, CSS, JS, manifest, icons, splash images
    ├── service worker app-shell cache for offline use
    ├── localStorage for inventory, compressed bottle thumbnails, recipes, ratings, notes, and preferences
    ├── POST /api/recommend for cocktail generation
    └── POST /api/analyze-bottle for label-photo intake
        ├── GEMINI_API_KEY and ACCESS_TOKEN stored only as server-side Worker secrets
        ├── daily proxy usage limits
        ├── seven-day recommendation and exact-photo caches
        └── Google Gemini Interactions API, configurable free-tier-eligible model
```

This uses **Cloudflare Workers static assets**, which is a genuinely free hosting option and the current Cloudflare-recommended model for new full-stack apps. It is simpler than a separate Pages project plus Pages Function: one Worker serves both the app shell and `/api/recommend` from the same HTTPS origin.

There is no database subscription and no server-side user database. Inventory, compressed bottle thumbnails, preferences, recipes, ratings, experimental notes, and cached recommendations stay in browser storage on the device. Export backups before replacing the phone or clearing Safari website data.

## Cost design

Target operating cost is **$0/month**:

- Cloudflare Workers Free includes static assets, Worker requests, secrets, and the Cache API within free daily limits.
- Google AI Studio can issue a Gemini API key for an unbilled free-tier project. Do not attach a billing account or purchase credits.
- The default model is `gemini-3.5-flash-lite`, currently documented by Google as a stable Flash-Lite model recommended for new projects and reported as free-tier eligible. It is configurable through `GEMINI_MODEL` because Google's model lineup and free-tier eligibility change over time.
- The app implements a conservative client-side limit of 8 AI requests/day per device.
- The Worker implements best-effort daily per-IP and global limits using the free Cache API. Cache storage is regional, so these are protective limits rather than precise global billing controls; because the Google project remains unbilled, quota exhaustion returns an error instead of charges.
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

Non-secret variables can be added under `[vars]` in `wrangler.toml` if desired:

```toml
[vars]
GEMINI_MODEL = "gemini-3.5-flash-lite"
DAILY_LIMIT_PER_IP = "12"
DAILY_LIMIT_GLOBAL = "100"
```

Redeploy after editing `wrangler.toml`.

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

Inventory → **Take or choose bottle photo** uses the iPhone camera or photo library through a standard browser file picker. The app compresses the image on-device, sends it only when you tap **Read label with Gemini**, and pre-fills the inventory form for review. If **Keep a compressed thumbnail** is checked, a small local thumbnail is saved with the ingredient and included in backups; the full-resolution photo is not uploaded or stored by the app.

If the label is unclear, the AI quota is exhausted, or the device is offline, the form remains editable and manual inventory entry continues to work.

## Backup format

Settings → **Export JSON** downloads a versioned backup containing:

- inventory, including compressed bottle thumbnails when photo intake is used
- preferences
- saved recipes
- ratings and tasting notes
- experimental notes
- local AI cache metadata

Use **Import JSON** on the same or another device to replace local state with a backup.

## Security and quota behavior

- The Gemini key and access token are read only from `env.GEMINI_API_KEY` and `env.ACCESS_TOKEN` inside the Cloudflare Worker.
- `POST /api/recommend` and `POST /api/analyze-bottle` require the private bearer-style access token before they can consume Gemini quota.
- The Gemini key is never shipped in HTML, JavaScript, the manifest, or the service worker; the access token is entered per device and excluded from backups.
- Gemini requests use the Interactions API with `store: false` and prefix caching disabled so notebook payloads are not retained for server-side conversation state. AI generation still necessarily sends the relevant inventory/preference/rating/note context to Google; bottle analysis necessarily sends the selected label photo to Google. Review Google's current free-tier data-use terms before using AI with sensitive notes or images.
- Gemini quota errors return HTTP 429 with a readable message.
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
