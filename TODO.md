# MyFX — To-do / later

Running list of deferred work. Done items live in the code + README.

## P0 — launch blockers
- [ ] **Dodo Payments: real test run, then live** — *the integration is built
      and tested against a faked Dodo API (`src/billing/`).* Next: create a Dodo
      account in test mode, the 4 products (prices matching the Billing page),
      and a test API key; put them in `.env` (see `.env.example`) and pay with
      Indian test card `4576 2389 1277 1450` (06/32, CVC 123) or UPI
      `success@upi`; the US card `4242…` is declined for INR subscriptions.
      Optional locally: webhooks via the Dodo
      CLI (`dodo wh listen`). At launch: live key + `live_mode`, live products,
      and a webhook endpoint at `https://<your-domain>/webhooks/dodo`.
- [ ] **Deployment** — hosting with HTTPS and a domain. Set `APP_URL` to the
      real address, and enable Express `trust proxy` so the per-IP login limit
      sees the real client IP behind the proxy.
- [ ] **Email for real customers** — *Resend is live locally
      (`RESEND_API_KEY` set; tested end-to-end) but in testing mode: the default
      `onboarding@resend.dev` sender only delivers to the Resend account's own
      email.* To open it up: verify a domain in Resend, set
      `MAIL_FROM=MyFX <noreply@yourdomain.com>`, and swap the onboarding
      (full-access) key for a **Sending access** key. Shares the domain with
      deployment, so do them together.
- [ ] **Google sign-in for real customers** — *live locally (Testing mode,
      project "My First Project"): only listed test users can sign in.* At
      launch, in Google Auth Platform: add
      `https://<your-domain>/auth/google/callback` under the client's
      Authorized redirect URIs, and on the server set `GOOGLE_REDIRECT_URI` to
      it (plus `APP_URL`). Then fill in Branding (app domain, homepage, privacy
      policy and terms URLs, authorized domain) and click **Publish app** under
      Audience. Shares the domain with deployment, so do them together.

## Housekeeping
- [ ] **Docs base URL** — `https://api.myfx.dev` is a placeholder; update it
      once the real domain exists.

## Done
- [x] Stage 1: public FX API (ECB + NBP), daily scrape persisted to Neon.
- [x] Email/password accounts + sessions (scrypt, revocable Bearer tokens).
- [x] Email verification required before login.
- [x] Password reset — "forgot password" flow: emailed single-use 1h token,
      revokes existing sessions on reset (`/auth/forgot-password`, `/auth/reset-password`).
- [x] Delete account — `DELETE /auth/me`, type-your-email confirmation, cascades
      to sessions/API keys/usage/tokens.
- [x] Google sign-in flow: redirect back to the dashboard via a one-time code
      (2FA respected), browser-bound state (login-CSRF fix), ID-token
      `iss`/`aud`/`exp` checks, name saved, button shown only when configured,
      and the account pre-hijacking fix (an unverified sign-up's password is
      dropped when Google links that email). Real credentials set up and tested
      with a real Gmail sign-in; the button shows the official Google "G" logo.
- [x] UUID primary keys for users.
- [x] API keys: create/list/revoke, `/v1/*` gated behind `X-API-Key`.
- [x] Login rate-limiting — brute-force throttle by email + IP (`src/auth/loginLimiter.js`).
- [x] Usage metering + per-plan quotas/rate limits (enforced with 429),
      `/usage` endpoint, dashboard wired to real usage (`src/usage/`, `src/plans.js`).
- [x] Email delivery via Resend (testing mode; see P0 for going live).
- [x] Overview wired to real data: error rate (`outcome_daily`), month-over-month
      trend, and the Activity Log (`request_log`, newest 200 calls per user,
      `GET /usage/activity`).
- [x] Rotated the Neon password (it was exposed in plaintext during setup).
- [x] Settings wired: save name (`PATCH /auth/me`), change password (signs out
      other devices), and two-factor auth with an authenticator app: QR setup,
      10 recovery codes, a code step at login, and the same gate on password
      reset, email verification, and Google (`src/auth/totp.js`).
- [x] Fixed the Overview's sideways scroll (~820–1260px wide): its rows now
      respond to the content width via container queries (2×2 stat cards when
      four don't fit), so it also adapts when the sidebar is collapsed.
- [x] Deleted 14 test accounts; only `ishaqshaikh0112@gmail.com` remains.
- [x] Dodo Payments integration (test mode): hosted checkout, plan derived from
      the real subscription, plan/cycle switching, cancel at period end and
      resume, customer portal for cards and invoices, signed and de-duplicated
      webhooks, and subscription cancellation before account deletion. Billing
      page placeholders (fake card, fake invoices, fixed "Current" badge) removed.
