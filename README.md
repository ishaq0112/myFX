# MyFX — Your Own Exchange-Rate API

A live currency-rate API **you own and operate**. It pulls official daily
reference rates from the European Central Bank (ECB), computes rates for any
base currency, and serves them as JSON under your brand. No third-party API
key required — *you* are the provider.

> **Stage 1** of the product: a working public API. API keys, usage metering,
> and billing come in later stages.

## Architecture

```
  ┌ ECB feed  (EUR-based, ~30) ┐
  │ NBP feed  (PLN-based, ~140)│─► dataSource.js ─► rateEngine.js ─► server.js ─► customers
  └ (add more central banks…) ─┘   fetch+merge       cross-rate math   your API      (JSON)
```

- **src/sources/** — one file per central-bank feed. Each normalizes its data
  to "units per 1 EUR". **Adding a source = adding one file here.**
- **src/dataSource.js** — fetches all sources in parallel and merges them
  (ECB wins on overlaps). **Scrapes once per day and persists the result**
  (see `store.js`); every request that day is served from storage. Survives any
  single source failing, and falls back to the last stored snapshot if all fail.
- **src/store.js** — persistence layer. Stores the daily snapshot in **Neon**
  (serverless Postgres) via `DATABASE_URL`, with an in-memory fallback if unset.
- **src/rateEngine.js** — converts the merged EUR table into any base currency.
- **server.js** — your public HTTP API.

**Coverage: ~149 currencies** (ECB majors + NBP's long tail of exotic ones).

## Run it

```bash
npm install
npm start
```

Runs out of the box with an **in-memory** store (rates lost on restart). To
**persist** the daily snapshot, add a Neon database — see below.

### Persistence (daily scrape → Neon)

Rates are scraped **once per calendar day (UTC)** and stored; every request that
day is served from the store — no re-scraping. The first visitor of a new day
triggers the next scrape. To keep data across restarts, point it at a
[Neon](https://neon.tech) (serverless Postgres) database:

1. Create a free Neon project and copy its **connection string**.
2. `cp .env.example .env` and paste the string into `DATABASE_URL`.
3. `npm start` — you'll see `Persistence: neon` on boot.

The `rate_snapshots` table is created automatically on first run. `.env` is
gitignored, so your credentials stay out of version control.

Then open:

```
http://localhost:3000/v1/latest?base=USD
http://localhost:3000/v1/convert?from=USD&to=INR&amount=100
http://localhost:3000/v1/currencies
```

## Endpoints

### `GET /v1/latest?base=USD`
All supported currencies relative to `base`.
```json
{
  "provider": "MyFX",
  "source": "European Central Bank",
  "base": "USD",
  "date": "2026-08-06",
  "rates": { "EUR": 0.917, "USD": 1, "INR": 83.12, "GBP": 0.78 }
}
```

### `GET /v1/convert?from=USD&to=INR&amount=100`
A single conversion.
```json
{
  "provider": "MyFX",
  "source": "European Central Bank",
  "from": "USD",
  "to": "INR",
  "amount": 100,
  "rate": 83.12,
  "result": 8312,
  "date": "2026-08-06"
}
```

## Accounts & authentication

Two ways to register — **email/password** or **Sign in with Google** — and a
**verified email is required** either way. Accounts live in Neon. Passwords are
hashed with scrypt (salted, `node:crypto`); logins return an opaque **session
token** — only its SHA-256 hash is stored, sent as `Authorization: Bearer
<token>`. Sessions last 30 days and are revocable. Requires `DATABASE_URL`.

### Email / password

**`POST /auth/signup`** `{ "email", "password" }` — creates an *unverified*
account (password ≥ 8 chars) and emails a verification link. Returns `201`; in
dev mode (no email provider) the response includes `dev_verify_url` and the link
is printed to the server console. `409` if the email is taken.

**`GET /auth/verify?token=…`** — marks the email verified and returns a session
token. Links expire in 24h.

**`POST /auth/resend-verification`** `{ "email" }` — sends a new link (generic
reply, doesn't reveal whether the email exists).

**`POST /auth/login`** `{ "email", "password" }` — returns a session token, or
`{ "two_factor_required": true, "challenge" }` when 2FA is on (see below).
`401` bad credentials, **`403` if the email isn't verified yet**. Repeated
failures are throttled (brute-force protection) and return `429`.

**`POST /auth/forgot-password`** `{ "email" }` — emails a password-reset link
(generic reply, doesn't reveal whether the email exists). The token is single-use
and expires in 1h; dev mode returns `dev_reset_url`.

**`POST /auth/reset-password`** `{ "token", "password" }` — sets a new password,
revokes all existing sessions, and returns a fresh session token (or a 2FA
challenge). `400` if the token is invalid/expired or the password is too short.

### Two-factor authentication (authenticator app)

Standard TOTP codes (Google Authenticator, Authy, 1Password). Needs `APP_SECRET`
in `.env`: secrets are encrypted with it, so **don't change it** once users have
2FA on. With 2FA on, every sign-in path (password login, password reset, email
verification, Google) returns a 5-minute `challenge` instead of a session:

- **`POST /auth/login/2fa`** `{ "challenge", "code" }` — `code` is the 6-digit
  app code or a recovery code. Returns the session token. Each app code and
  recovery code works once; wrong codes are rate-limited (`429`).
- **`POST /auth/2fa/setup`** *(Bearer)* — returns `secret`, `otpauth_url`, and a
  `qr` image (data URL). 2FA stays off until enabled.
- **`POST /auth/2fa/enable`** *(Bearer)* `{ "code" }` — confirms the app works,
  turns 2FA on, and returns 10 `recovery_codes` (shown once).
- **`POST /auth/2fa/disable`** *(Bearer)* `{ "code" }` — needs an app or recovery
  code, so a stolen session alone can't turn it off.

### Sign in with Google

The dashboard shows "Continue with Google" only when **`GET /auth/providers`**
says `{ "google": true }`.

1. **`GET /auth/google`** — sets a short-lived httpOnly cookie and redirects to
   Google's consent screen. The cookie ties the sign-in to this browser, so a
   callback link started elsewhere can't sign you into someone else's account.
2. **`GET /auth/google/callback`** — checks the state against that cookie,
   validates Google's ID token (`iss`, `aud`, `exp`), rejects unverified Google
   emails, then creates or links the account. It redirects to
   `/app/#google=<one-time code>` on success, or `/app/#google_error=<reason>`
   (`cancelled`, `expired`, `unverified`, `unavailable`, `failed`).
3. **`POST /auth/google/finish`** `{ "code" }` — the dashboard redeems the code
   (single use, 2 minutes) for a session token, or a 2FA challenge. No session
   token ever appears in a URL.

Linking: a Google sign-in with the email of an existing **verified** account
links to it, and its password keeps working. If the existing account was
**never verified**, nobody proved they own that email, so its password (and
any 2FA) is removed when Google links it. Otherwise someone who signed up first
with your email could log in to your account.

Setup: create an OAuth client in Google Cloud Console and set `GOOGLE_CLIENT_ID`
and `GOOGLE_CLIENT_SECRET` in `.env` (`APP_SECRET` signs the state). Redirect
URI: `http://localhost:3000/auth/google/callback`. See `.env.example`.

### Session routes
**`GET /auth/me`** *(Bearer)* — current account (includes `has_password` and
`two_factor_enabled`). **`PATCH /auth/me`** *(Bearer)* `{ "name" }` — update the
display name. **`POST /auth/change-password`** *(Bearer)*
`{ "current_password", "new_password" }` — signs out every other session; the
one making the change stays signed in. **`POST /auth/logout`** *(Bearer)* —
revokes the token. **`DELETE /auth/me`** *(Bearer)* — permanently deletes the
account; child rows (sessions, API keys, usage, tokens, 2FA codes) are removed by
`ON DELETE CASCADE`.

## API keys

`/v1/*` requires an **API key**, sent as `X-API-Key: myfx_live_…`. A logged-in
user (session Bearer token) manages their keys. Keys are stored as a SHA-256
hash only, and the full secret is shown **once**, at creation (identify keys
afterward by their `name`/`id`). A key works only while `status = 'active'` and
it hasn't passed its optional `expires_at`.

- **`POST /keys`** *(Bearer)* `{ name?, expires_in_days? }` — create a key.
  Returns the full `key` once, plus its metadata. `expires_in_days` is optional
  (omit for a key that never expires).
- **`GET /keys`** *(Bearer)* — list your keys (name + status + timestamps,
  never the secret).
- **`DELETE /keys/:id`** *(Bearer)* — revoke a key (soft: `status='revoked'`).

```bash
# 1. create a key (needs a session token from /auth/login or /auth/verify)
curl -X POST localhost:3000/keys -H "Authorization: Bearer <session>" \
  -H 'Content-Type: application/json' -d '{"name":"my app"}'
# 2. call the API with it
curl "localhost:3000/v1/latest?base=USD" -H "X-API-Key: myfx_live_..."
```

Statuses: `active` (works) · `suspended` (temporarily off, reversible) ·
`revoked` (permanently off).

## Usage

Every `/v1/*` call is metered against the key owner's plan (per-minute rate
limit + monthly quota, `429` when exceeded). All routes below are *(Bearer)*.

- **`GET /usage`** — this month's usage vs the plan: `used`, `today`,
  `remaining`, per-endpoint `byEndpoint`, `previous` (the same days last month,
  for the trend), and `errors` `{ total, failed, rate }` (calls that returned
  4xx/5xx, including 429 rejections).
- **`GET /usage/daily?days=30`** — requests per day, zero-filled, for the chart.
- **`GET /usage/activity?limit=5`** — the most recent calls (path, params, status,
  latency, key name). Only each user's newest 200 calls are kept.

## Billing (Dodo Payments)

Dodo Payments is the Merchant of Record: customers pay on Dodo's hosted
checkout, and Dodo handles cards, tax (GST, VAT, US sales tax) and invoices.
MyFX never sees card details. Runs in **test mode** unless
`DODO_PAYMENTS_ENVIRONMENT=live_mode` (see `.env.example` for setup).

A user's `plan` (what quotas enforce) is **derived from their Dodo
subscription**: `active` or `past_due` keeps the paid plan; `on_hold`, `paused`,
`cancelled`, `failed` or `expired` drops to Free. Every update re-reads the
subscription from Dodo's API, so webhook bodies are only a hint and duplicate
or out-of-order events can't leave stale state. All routes below are
*(Bearer)* except the webhook.

- **`GET /billing`** — plan, current subscription (plan, cycle, status,
  `next_billing_date`, `cancel_at_next_billing_date`), and whether payments are
  configured. Refreshes the subscription from Dodo first.
- **`POST /billing/checkout`** `{ "plan": "pro"|"business", "cycle": "monthly"|"yearly" }`
  — returns Dodo's `checkout_url`. `409` if you already have a subscription.
  Checkout returns to `/app/?billing=return`, which calls `/billing/sync`.
- **`POST /billing/change`** `{ plan, cycle }` — switch plan or billing cycle,
  prorated immediately. If the charge fails, the change doesn't happen.
- **`POST /billing/cancel`** / **`POST /billing/resume`** — cancel at the end of
  the paid period (you keep the plan until then), or undo that.
- **`POST /billing/portal`** — link to Dodo's customer portal (card, invoices).
- **`POST /billing/sync`** `{ subscription_id }` — re-read one of *your*
  subscriptions (used right after checkout, so local testing needs no webhooks).
- **`POST /webhooks/dodo`** — Dodo's signed events (Standard Webhooks). Invalid
  signatures get `401`; each `webhook-id` is processed once.

Deleting an account cancels its subscription with Dodo first. If Dodo can't be
reached, the account is kept (`502`) so nobody is billed after deleting.

> **Notes:** passwords travel in the request body — serve over **HTTPS** in
> production. Email delivery uses Resend when `RESEND_API_KEY` is set, otherwise
> dev-console mode. A failed send never fails the request: it's logged as
> `[mailer] Could not send …` with the provider's reason, signup tells the user to
> use "Resend verification", and forgot-password / resend-verification send in the
> background so their reply is the same either way. Login has brute-force throttling.

## Data & limitations
- **Sources:** ECB + National Bank of Poland — both official, free, and
  redistributable. ECB provides major currencies; NBP adds ~110 exotic ones.
- **Coverage:** ~149 currencies. See `/v1/currencies` for the live list.
- **Update frequency:** once per business day. Cached hourly.
- These are **reference/mid-market rates**, not live trading rates. For
  real-time rates, add or swap a licensed real-time feed in `src/sources/`
  later — the rest of the system stays the same.

## Adding another source
1. Create `src/sources/yourbank.js` exporting a function that returns
   `{ name, date, ratesPerEur }` (normalize its data to units per 1 EUR).
2. Add it to the `SOURCES` array in `src/dataSource.js` (order = priority).
That's it — coverage widens with zero changes anywhere else.

## Roadmap (next stages)
1. ✅ **Stage 1:** Working public API + daily scrape persisted to Neon.
2. ✅ **Stage 2:** User accounts & auth → API keys → **usage metering & per-plan
   rate limits/quotas (enforced with 429; see `src/usage/`, `src/plans.js`)**.
3. 🔨 **Stage 3:** Sign-up dashboard ✅ → **payments via Dodo Payments (built,
   test mode; next: test with a real Dodo test account, then go live)**.
