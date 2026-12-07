# MyFX — To-do / later

Running list of deferred work. Done items live in the code + README.

## P0 — launch blockers
- [ ] **Dodo Payments** — *parked until go-ahead.* Checkout, a webhook that
      updates the user's `plan`, and wiring the Billing buttons that still only
      show a toast: *Choose Business*, *Downgrade to Free*, *Update* card. Plans,
      quotas, and per-plan limits are already live.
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

## Deferred — auth
- [ ] **Google sign-in credentials** — *the flow is built and tested end to end
      against a faked Google; it just needs real credentials.* In Google Cloud
      Console: set up the OAuth consent screen (External; scopes `openid`,
      `email`, `profile`; add yourself as a test user), then create an OAuth
      client ID (Web application) with redirect URI
      `http://localhost:3000/auth/google/callback`. Put `GOOGLE_CLIENT_ID` and
      `GOOGLE_CLIENT_SECRET` in `.env` and restart; the button appears on its own.
      At launch: add the real domain's callback URI, set `GOOGLE_REDIRECT_URI`
      and `APP_URL`, and publish the consent screen.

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
      dropped when Google links that email).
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
