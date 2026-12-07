// GOOGLE OAUTH  (OpenID Connect authorization-code flow, no dependencies)
// ------------------------------------------------------------------
// Flow:
//   1. /auth/google           -> redirect the browser to Google with a signed
//                                 `state` (CSRF guard).
//   2. Google redirects back to /auth/google/callback?code=...&state=...
//   3. We verify state, exchange the code for tokens at Google's token
//      endpoint (server-to-server over TLS), and read the id_token's claims
//      (email, email_verified, sub, name).
//
// The state is signed AND bound to the browser that started the flow: its
// nonce must match an httpOnly cookie set at step 1. Without that, an attacker
// could send someone a callback link that finishes the ATTACKER's Google login
// in the victim's browser (login CSRF).
//
// Config (from .env):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   (from Google Cloud Console)
//   GOOGLE_REDIRECT_URI  (default http://localhost:3000/auth/google/callback)
//   APP_SECRET           (signs the state param; falls back to a random secret)
//
// Note: the id_token comes straight from Google's token endpoint over our own
// TLS connection, so its payload is trustworthy without checking the RS256
// signature. We still check the claims OpenID Connect requires: it was issued
// by Google (iss), for THIS app (aud), and hasn't expired (exp).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
export const REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/auth/google/callback';

// Secret for signing the OAuth `state`. A per-process random secret is fine for
// a single instance; set APP_SECRET to survive restarts / multiple instances.
const STATE_SECRET = process.env.APP_SECRET || randomBytes(32).toString('hex');
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes to complete the flow

export const STATE_COOKIE = 'myfx_google_state';
export { STATE_TTL_MS };

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export function googleConfigured() {
  return Boolean(CLIENT_ID && CLIENT_SECRET);
}

// --- signed, browser-bound state (CSRF) ---

const safeEqual = (x, y) => {
  const a = Buffer.from(String(x));
  const b = Buffer.from(String(y));
  return a.length === b.length && timingSafeEqual(a, b);
};

/** A new state for the auth URL, plus the nonce to store in the state cookie. */
export function makeState() {
  const nonce = randomBytes(16).toString('hex');
  const payload = `${Date.now()}.${nonce}`;
  const sig = createHmac('sha256', STATE_SECRET).update(payload).digest('hex');
  return { state: Buffer.from(`${payload}.${sig}`).toString('base64url'), nonce };
}

/** True if the state is ours, unexpired, and its nonce matches this browser's
 *  state cookie. */
export function verifyState(state, cookieNonce) {
  try {
    if (!cookieNonce) return false;
    const decoded = Buffer.from(String(state), 'base64url').toString('utf8');
    const idx = decoded.lastIndexOf('.');
    if (idx < 0) return false;
    const payload = decoded.slice(0, idx);
    const sig = decoded.slice(idx + 1);
    const expected = createHmac('sha256', STATE_SECRET).update(payload).digest('hex');
    if (!safeEqual(sig, expected)) return false;
    const [tsPart, nonce] = payload.split('.');
    const ts = Number(tsPart);
    if (!Number.isFinite(ts) || Date.now() - ts >= STATE_TTL_MS) return false;
    return safeEqual(nonce, cookieNonce);
  } catch {
    return false;
  }
}

// --- flow steps ---

export function buildAuthUrl(state) {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
  });
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

export async function exchangeCodeForClaims(code) {
  const body = new URLSearchParams({
    code,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code',
  });

  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Google token exchange failed: HTTP ${res.status} ${detail}`);
  }
  const tokens = await res.json();
  if (!tokens.id_token) throw new Error('Google response missing id_token.');
  return decodeIdToken(tokens.id_token);
}

// Decode a JWT payload (base64url) without verifying signature — safe here
// because the token came directly from Google over TLS — and check the claims
// OpenID Connect requires. Returns the claims; throws if any check fails.
export function decodeIdToken(idToken, now = Date.now()) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw new Error('Malformed id_token.');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(CLIENT_ID)) throw new Error('id_token was not issued for this app (aud mismatch).');
  if (!GOOGLE_ISSUERS.has(payload.iss)) throw new Error('id_token was not issued by Google (iss mismatch).');
  if (!(Number(payload.exp) * 1000 > now)) throw new Error('id_token has expired.');
  if (!payload.sub) throw new Error('id_token has no subject.');
  return {
    sub: payload.sub,
    email: payload.email ? String(payload.email).toLowerCase() : null,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
    name: payload.name || null,
  };
}
