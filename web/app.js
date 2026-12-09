/* ============================================================
   MyFX dashboard — live API client + UI logic
   Served same-origin from /app, so all fetches are relative.
   Session token -> localStorage; the API key (for /v1) -> sessionStorage.
   ============================================================ */
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const TOKEN_KEY = 'myfx_token';
const APIKEY_KEY = 'myfx_apikey';
let ME = null;

/* ---------- tiny API helper ---------- */
async function api(path, { method = 'GET', body, auth = false, apiKey = false } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) {
    const t = localStorage.getItem(TOKEN_KEY);
    if (t) headers['Authorization'] = 'Bearer ' + t;
  }
  if (apiKey) {
    const k = sessionStorage.getItem(APIKEY_KEY);
    if (k) headers['X-API-Key'] = k;
  }
  let res, data = null;
  try {
    res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    try { data = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: 'Network error — is the server running?' } };
  }
}

// Escape user-controlled text (key names, logged request params) before it goes into innerHTML.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- toasts ---------- */
function toast(msg, type = 'ok') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = 0; setTimeout(() => el.remove(), 250); }, 2600);
}

/* ============ AUTH ============ */
let authMode = 'signup';
let resetToken = null; // set when arriving via a ?reset=<token> link
let pendingChallenge = null; // 2FA: issued after a correct password, traded with a code
const showEl = (id, on) => $(id).classList.toggle('hidden', !on);
function setAuthMode(mode) {
  authMode = mode;
  const cfg = {
    signup: { heading: 'Create an account', sub: 'Sign up to get started. Enter your details below.', submit: 'Create account' },
    login:  { heading: 'Welcome back', sub: 'Log in to your MyFX dashboard.', submit: 'Log in' },
    forgot: { heading: 'Reset your password', sub: "Enter your email and we'll send you a link to reset it.", submit: 'Send reset link' },
    reset:  { heading: 'Set a new password', sub: 'Choose a new password for your account.', submit: 'Update password' },
    twofa:  { heading: 'Two-factor authentication', sub: 'Enter the 6-digit code from your authenticator app.', submit: 'Verify' },
  }[mode];
  $('#authHeading').textContent = cfg.heading;
  $('#authSub').textContent = cfg.sub;
  $('#authSubmit').textContent = cfg.submit;

  showEl('#nameField', mode === 'signup');
  showEl('#emailField', mode === 'signup' || mode === 'login' || mode === 'forgot');
  showEl('#passField', mode === 'signup' || mode === 'login' || mode === 'reset');
  showEl('#confirmField', mode === 'signup' || mode === 'reset');
  showEl('#codeField', mode === 'twofa');
  showEl('#forgotLink', mode === 'login');
  renderSocial();

  if (mode === 'signup') { $('#authSwitchText').textContent = 'Already have an account?'; $('#authToggle').textContent = 'Log in'; }
  else if (mode === 'login') { $('#authSwitchText').textContent = 'New to MyFX?'; $('#authToggle').textContent = 'Create one'; }
  else if (mode === 'twofa') { $('#authSwitchText').textContent = 'Wrong account?'; $('#authToggle').textContent = 'Back to log in'; }
  else { $('#authSwitchText').textContent = 'Remembered your password?'; $('#authToggle').textContent = 'Back to log in'; }

  $('#authNote').classList.add('hidden');
}
$('#authToggle').onclick = () =>
  setAuthMode(authMode === 'signup' ? 'login' : authMode === 'login' ? 'signup' : 'login');
$('#forgotLink').onclick = () => setAuthMode('forgot');

// show/hide password toggles
$$('.pw-eye').forEach((b) => {
  b.onclick = () => {
    const input = document.getElementById(b.dataset.eye);
    const reveal = input.type === 'password';
    b.classList.toggle('shown', reveal);
    // Blur the field out, swap text<->dots at peak blur, then blur back in
    // so the character/mask change reads as a smooth morph instead of a snap.
    input.classList.add('pw-morph');
    setTimeout(() => {
      input.type = reveal ? 'text' : 'password';
      input.classList.remove('pw-morph');
    }, 150);
  };
});

// Google sign-in: the button (and its "or continue with" divider) only shows
// when the server has Google configured. It leaves for Google and comes back to
// /app/#google=<code> (handled at BOOT).
let googleEnabled = false;
function renderSocial() {
  const on = googleEnabled && (authMode === 'signup' || authMode === 'login');
  showEl('#authDiv', on);
  showEl('#googleBtn', on);
}
api('/auth/providers').then(({ ok, data }) => {
  googleEnabled = ok && !!data?.google;
  renderSocial();
});
$('#googleBtn').onclick = () => { window.location.href = '/auth/google'; };

setAuthMode('signup'); // sync initial UI state

function note(type, html) {
  const n = $('#authNote');
  n.className = 'note ' + type;
  n.innerHTML = html;
  n.classList.remove('hidden');
}
// Strip ?reset=... from the address bar so a refresh doesn't re-trigger reset mode.
function clearResetParam() {
  try { history.replaceState(null, '', window.location.pathname); } catch (e) {}
}

// Any sign-in response (login, reset, verify) is either a session, or, with 2FA
// on, a challenge that still needs a code. Returns false if it was neither.
function handleSignIn(data) {
  if (data?.token) { localStorage.setItem(TOKEN_KEY, data.token); enterApp(); return true; }
  if (data?.two_factor_required) {
    pendingChallenge = data.challenge;
    setAuthMode('twofa');
    $('#authCode').value = '';
    $('#authCode').focus();
    return true;
  }
  return false;
}
// Enter submits the code step.
$('#authCode').onkeydown = (e) => { if (e.key === 'Enter') $('#authSubmit').click(); };

$('#authSubmit').onclick = async () => {
  // 2FA step: trade the challenge + a code for a session.
  if (authMode === 'twofa') {
    const code = $('#authCode').value.trim();
    if (!code) return note('err', 'Enter the code from your authenticator app.');
    const { ok, data } = await api('/auth/login/2fa', { method: 'POST', body: { challenge: pendingChallenge, code } });
    if (ok && handleSignIn(data)) { pendingChallenge = null; return; }
    return note('err', data?.error || 'Invalid code. Try again.');
  }

  // Password-reset request: only an email is needed.
  if (authMode === 'forgot') {
    const email = $('#authEmail').value.trim();
    if (!email) return note('err', 'Enter your email address.');
    const { ok, data } = await api('/auth/forgot-password', { method: 'POST', body: { email } });
    if (!ok) return note('err', data?.error || 'Something went wrong. Try again.');
    if (data.dev_reset_url) {
      note('info', 'Reset link ready (dev mode): <button class="btn btn-primary btn-sm" id="devReset" style="margin-top:8px">Set new password</button>');
      $('#devReset').onclick = () => {
        try { resetToken = new URL(data.dev_reset_url).searchParams.get('reset'); } catch (e) { resetToken = null; }
        setAuthMode('reset');
      };
    } else {
      note('ok', data.message || 'If an account exists for that email, a reset link has been sent.');
    }
    return;
  }

  // Set a new password from an emailed reset token.
  if (authMode === 'reset') {
    const password = $('#authPass').value;
    if (password.length < 8) return note('err', 'Password must be at least 8 characters.');
    if (password !== $('#authConfirm').value) return note('err', "Passwords don't match.");
    const { ok, data } = await api('/auth/reset-password', { method: 'POST', body: { token: resetToken, password } });
    if (!ok) return note('err', data?.error || 'Reset link is invalid or expired. Request a new one.');
    clearResetParam();
    if (handleSignIn(data)) return; // signed in, or (2FA on) asking for a code
    note('ok', 'Password updated. You can log in now.');
    setAuthMode('login');
    return;
  }

  const email = $('#authEmail').value.trim();
  const password = $('#authPass').value;
  if (!email || !password) return note('err', 'Email and password are required.');

  if (authMode === 'signup') {
    if (password.length < 8) return note('err', 'Password must be at least 8 characters.');
    if (password !== $('#authConfirm').value) return note('err', "Passwords don't match.");
    const { ok, data } = await api('/auth/signup', { method: 'POST', body: { email, password, name: $('#authName').value.trim() } });
    if (!ok) return note('err', data?.error || 'Signup failed.');
    // Dev mode returns a verify link — offer a one-click verify.
    if (data.dev_verify_url) {
      note('info', 'Account created. In dev mode you can verify instantly: <button class="btn btn-primary btn-sm" id="devVerify" style="margin-top:8px">Verify &amp; continue</button>');
      $('#devVerify').onclick = async () => {
        const r = await fetch(data.dev_verify_url);
        const d = await r.json();
        if (!handleSignIn(d)) note('err', d.error || 'Verification failed.');
      };
    } else if (data.email_failed) {
      note('warn', 'Account created, but we couldn’t send the verification email. Log in and choose <b>Resend verification</b> to try again.');
    } else {
      note('ok', 'Account created. Check your email to verify, then log in.');
    }
    return;
  }

  // login
  const { ok, status, data } = await api('/auth/login', { method: 'POST', body: { email, password } });
  if (ok && handleSignIn(data)) return;
  if (status === 403) {
    note('warn', 'Email not verified. <button class="btn btn-outline btn-sm" id="resend" style="margin-top:8px">Resend verification</button>');
    $('#resend').onclick = async () => {
      const r = await api('/auth/resend-verification', { method: 'POST', body: { email } });
      if (r.data?.dev_verify_url) {
        note('info', 'Verify link ready: <button class="btn btn-primary btn-sm" id="devVerify" style="margin-top:8px">Verify &amp; continue</button>');
        $('#devVerify').onclick = async () => {
          const v = await fetch(r.data.dev_verify_url); const d = await v.json();
          if (!handleSignIn(d)) note('err', d.error || 'Verification failed.');
        };
      } else toast('Verification email sent');
    };
    return;
  }
  note('err', data?.error || 'Invalid email or password.');
};

function logoutLocal() {
  localStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(APIKEY_KEY);
  ME = null;
  $('#app').classList.add('hidden');
  $('#auth').classList.remove('hidden');
}
async function doLogout() {
  await api('/auth/logout', { method: 'POST', auth: true });
  logoutLocal();
  toast('Logged out');
}
$('#logoutBtn').onclick = doLogout;
$('#logoutBtn2').onclick = doLogout;

/* ============ SETTINGS ============ */
const openScrim = (id) => $(id).classList.remove('hidden');
const closeScrim = (id) => $(id).classList.add('hidden');

// Show an error inside a modal's note box.
const modalNote = (id, msg) => { const n = $(id); n.textContent = msg; n.classList.remove('hidden'); };

// Profile: save the display name (empty clears it, falling back to the email).
$('#saveProfile').onclick = async () => {
  const btn = $('#saveProfile');
  btn.disabled = true;
  const { ok, data } = await api('/auth/me', { method: 'PATCH', auth: true, body: { name: $('#setName').value.trim() } });
  btn.disabled = false;
  if (!ok) return toast(data?.error || 'Could not save your profile.', 'err');
  ME = { ...ME, ...data.user };
  renderProfile();
  toast('Profile saved');
};

// Security: change password (signs out other devices; this one stays in).
$('#changePwBtn').onclick = () => {
  ['#pwCurrent', '#pwNew', '#pwConfirm'].forEach((s) => ($(s).value = ''));
  $('#pwNote').classList.add('hidden');
  openScrim('#changePwScrim');
  $('#pwCurrent').focus();
};
$('#pwSubmit').onclick = async () => {
  const cur = $('#pwCurrent').value, nw = $('#pwNew').value, cf = $('#pwConfirm').value;
  if (!cur || !nw) return modalNote('#pwNote', 'Fill in all fields.');
  if (nw.length < 8) return modalNote('#pwNote', 'New password must be at least 8 characters.');
  if (nw !== cf) return modalNote('#pwNote', 'New passwords don’t match.');
  const btn = $('#pwSubmit');
  btn.disabled = true;
  const { ok, data } = await api('/auth/change-password', { method: 'POST', auth: true, body: { current_password: cur, new_password: nw } });
  btn.disabled = false;
  if (!ok) return modalNote('#pwNote', data?.error || 'Could not change your password.');
  closeScrim('#changePwScrim');
  ['#pwCurrent', '#pwNew', '#pwConfirm'].forEach((s) => ($(s).value = ''));
  toast(data.message || 'Password updated');
};

// Two-factor. The switch only changes after the server confirms, so it never
// shows "on" while 2FA is actually off (or the reverse).
function renderTwofa() {
  const on = !!ME?.two_factor_enabled;
  $('#twofaToggle').checked = on;
  $('#twofaSub').textContent = on
    ? 'On. You’ll enter a code from your authenticator app when you sign in.'
    : 'Add an extra layer of security at sign-in.';
}
$('#twofaToggle').onchange = async () => {
  renderTwofa(); // snap back until the flow completes
  if (ME?.two_factor_enabled) {
    $('#tfOffCode').value = '';
    $('#tfOffNote').classList.add('hidden');
    openScrim('#twofaOffScrim');
    $('#tfOffCode').focus();
    return;
  }
  const { ok, data } = await api('/auth/2fa/setup', { method: 'POST', auth: true });
  if (!ok) return toast(data?.error || 'Could not start two-factor setup.', 'err');
  $('#tfQr').src = data.qr;
  $('#tfSecret').textContent = data.secret.match(/.{1,4}/g).join(' '); // grouped for reading
  $('#tfSecret').dataset.raw = data.secret;
  $('#tfCode').value = '';
  $('#tfNote').classList.add('hidden');
  $('#tfSetupStep').classList.remove('hidden');
  $('#tfCodesStep').classList.add('hidden');
  openScrim('#twofaScrim');
  $('#tfCode').focus();
};
$('#tfCopySecret').onclick = () => { copy($('#tfSecret').dataset.raw || ''); toast('Key copied'); };
$('#tfCode').onkeydown = (e) => { if (e.key === 'Enter') $('#tfEnable').click(); };
$('#tfEnable').onclick = async () => {
  const code = $('#tfCode').value.trim();
  if (!/^\d{6}$/.test(code)) return modalNote('#tfNote', 'Enter the 6-digit code from your app.');
  const btn = $('#tfEnable');
  btn.disabled = true;
  const { ok, data } = await api('/auth/2fa/enable', { method: 'POST', auth: true, body: { code } });
  btn.disabled = false;
  if (!ok) return modalNote('#tfNote', data?.error || 'That code didn’t match.');
  ME = { ...ME, two_factor_enabled: true };
  renderTwofa();
  const codes = data.recovery_codes || [];
  $('#tfCodes').innerHTML = codes.map((c) => `<span>${esc(c)}</span>`).join('');
  $('#tfCodes').dataset.text = codes.join('\n');
  $('#tfSetupStep').classList.add('hidden');
  $('#tfCodesStep').classList.remove('hidden');
  toast('Two-factor authentication is on');
};
$('#tfCopyCodes').onclick = () => { copy($('#tfCodes').dataset.text || ''); toast('Recovery codes copied'); };
$('#tfDownloadCodes').onclick = () => {
  const text = `MyFX recovery codes for ${ME?.email || 'your account'}\nEach code works once.\n\n${$('#tfCodes').dataset.text || ''}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'myfx-recovery-codes.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('#tfOffCode').onkeydown = (e) => { if (e.key === 'Enter') $('#tfDisable').click(); };
$('#tfDisable').onclick = async () => {
  const code = $('#tfOffCode').value.trim();
  if (!code) return modalNote('#tfOffNote', 'Enter a code to confirm.');
  const btn = $('#tfDisable');
  btn.disabled = true;
  const { ok, data } = await api('/auth/2fa/disable', { method: 'POST', auth: true, body: { code } });
  btn.disabled = false;
  if (!ok) return modalNote('#tfOffNote', data?.error || 'Invalid code.');
  ME = { ...ME, two_factor_enabled: false };
  renderTwofa();
  closeScrim('#twofaOffScrim');
  toast('Two-factor authentication is off');
};

// Danger zone
$('#deleteAcctBtn').onclick = () => { $('#delConfirmInput').value = ''; $('#deleteConfirm').disabled = true; openScrim('#deleteScrim'); };
$('#delConfirmInput').oninput = (e) => {
  $('#deleteConfirm').disabled = !ME || e.target.value.trim().toLowerCase() !== (ME.email || '').toLowerCase();
};
$('#deleteConfirm').onclick = async () => {
  const btn = $('#deleteConfirm');
  btn.disabled = true;
  const { ok, data } = await api('/auth/me', { method: 'DELETE', auth: true });
  if (!ok) {
    btn.disabled = false;
    return toast(data?.error || 'Could not delete account. Try again.', 'err');
  }
  closeScrim('#deleteScrim');
  logoutLocal(); // account is gone — clear local session and return to sign-in
  toast('Your account has been permanently deleted.');
};

/* ============ ENTER APP ============ */
// Name shown in the sidebar + Settings: the saved name, else derived from the email.
function renderProfile() {
  const hasName = ME.name && ME.name.trim();
  let display = hasName ? ME.name.trim() : (ME.email.split('@')[0] || 'there').replace(/[._-]+/g, ' ');
  if (!hasName) display = display.charAt(0).toUpperCase() + display.slice(1);
  $('#welcomeName').textContent = display;
  $('#setDisplayName').textContent = display;
  $('#setName').value = hasName ? ME.name.trim() : '';
}

async function enterApp(startScreen = 'overview') {
  const { ok, data } = await api('/auth/me', { auth: true });
  if (!ok) { logoutLocal(); return; }
  ME = data.user;
  const initial = (ME.email[0] || '?').toUpperCase();
  renderProfile();
  $('#sideAvatar').textContent = initial;
  $('#sideEmail').textContent = ME.email;
  // settings
  $('#setAvatar').textContent = initial;
  $('#setEmailInput').value = ME.email;
  // Google-only accounts have no password to change.
  showEl('#changePwBtn', ME.has_password);
  $('#pwSub').textContent = ME.has_password
    ? 'Change the password you use to sign in.'
    : 'You sign in with Google, so there’s no password to change.';
  renderTwofa();
  $('#stVerified').innerHTML = ME.email_verified ? '<span class="badge active">✓ Verified</span>' : '<span class="badge suspended">Unverified</span>';
  $('#stProvider').textContent = ME.has_password
    ? (ME.google_linked ? 'Email & password, or Google' : 'Email & password')
    : 'Google';
  $('#setJoined').textContent = 'Member since ' + (ME.created_at ? new Date(ME.created_at).toLocaleDateString() : '—');
  $('#delEmail').textContent = ME.email;
  renderPlanLabels();
  // API keys page footer
  const fd = $('#footDate'); if (fd) fd.textContent = fmtDate(ME.created_at);
  const fa = $('#footAuth'); if (fa) fa.textContent = ME.auth_provider === 'google' ? 'Google' : 'Password';
  // prefill rates key
  $('#ratesKey').value = sessionStorage.getItem(APIKEY_KEY) || '';

  // Restore the saved sidebar-collapsed state (desktop only) before showing the
  // app, so it appears already collapsed rather than animating shut.
  try {
    if (localStorage.getItem(NAV_COLLAPSED_KEY) === '1' && !isMobileNav()) $('#app').classList.add('collapsed');
  } catch (e) {}

  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
  go(startScreen);
  // The sidebar's quota bar comes from /usage. The Dashboard loads it itself;
  // any other starting page (e.g. Billing after checkout) needs it fetched here.
  if (startScreen !== 'overview') api('/usage', { auth: true }).then((u) => { if (u.ok) applyUsage(u.data); });
}

// Plan labels (sidebar + settings) from the real plan.
const PLAN_NAMES = { free: 'Free', pro: 'Pro', business: 'Business', enterprise: 'Enterprise' };
function renderPlanLabels() {
  const planLabel = (PLAN_NAMES[ME?.plan] || 'Free') + ' plan';
  ['#sidePlanName', '#sidePlanSmall', '#setPlanChip'].forEach((s) => { const el = $(s); if (el) el.textContent = planLabel; });
}

/* ============ NAV ============ */
const TITLES = { overview: 'Dashboard', keys: 'API Keys', rates: 'Live Rates', billing: 'Billing', docs: 'Docs', settings: 'Settings' };
function go(screen) {
  $$('.screen').forEach((s) => s.classList.toggle('hidden', s.id !== screen));
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.screen === screen));
  $('#pageTitle').textContent = TITLES[screen];
  $('#app').classList.remove('open');
  if (screen === 'overview') loadOverview();
  if (screen === 'keys') loadKeys();
  if (screen === 'rates') { ensureCurrencies(); updateKeyStatus(); }
  if (screen === 'billing') { moveBillInd(true); initBilling(); loadBilling(); }
}
function updateKeyStatus() { const d = document.getElementById('rkDot'); if (d) d.classList.toggle('on', !!sessionStorage.getItem(APIKEY_KEY)); }
$('#nav').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) go(b.dataset.screen); });
$$('[data-goto]').forEach((el) => (el.onclick = () => go(el.dataset.goto)));
$$('[data-toast]').forEach((el) => (el.onclick = () => toast(el.dataset.toast)));
// Sidebar toggle: on mobile (≤820px) it slides the drawer in/out; on desktop it
// collapses/expands the sidebar and remembers the choice.
const NAV_COLLAPSED_KEY = 'myfx_nav_collapsed';
const isMobileNav = () => window.matchMedia('(max-width: 820px)').matches;
$('#hb').onclick = () => {
  if (isMobileNav()) {
    $('#app').classList.toggle('open');
  } else {
    const collapsed = $('#app').classList.toggle('collapsed');
    try { localStorage.setItem(NAV_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch (e) {}
  }
};
// Tap the backdrop to close the mobile drawer.
$('#navScrim').onclick = () => $('#app').classList.remove('open');

/* ============ BILLING (plan cycle toggle) ============ */
const billToggle = $('#billToggle');
const billInd = document.querySelector('.bt-ind');
// Slide the orange pill under the active option. Must run while the screen is
// visible — offsetWidth is 0 while #billing is hidden.
function moveBillInd(instant) {
  const active = $('#billToggle button.active');
  if (!billInd || !active) return;
  if (instant) billInd.style.transition = 'none'; // place without sliding when the screen first opens
  billInd.style.width = active.offsetWidth + 'px';
  billInd.style.left = active.offsetLeft + 'px';
  if (instant) { void billInd.offsetWidth; billInd.style.transition = ''; }
}
// --- Localized pricing ---
// Prices are defined in USD (data-m / data-y). We detect the visitor's currency
// from their locale, let them override it, and convert using our OWN live rates
// (via the stored API key) — falling back to a small static table if unavailable.
const BILL_LOCALE = navigator.language || 'en-US';
const REGION_CURRENCY = {
  US:'USD', GB:'GBP', IN:'INR', JP:'JPY', AU:'AUD', CA:'CAD', CH:'CHF', CN:'CNY',
  AE:'AED', SG:'SGD', BR:'BRL', ZA:'ZAR', MX:'MXN', NZ:'NZD',
  DE:'EUR', FR:'EUR', IT:'EUR', ES:'EUR', NL:'EUR', IE:'EUR', PT:'EUR', AT:'EUR', BE:'EUR', FI:'EUR', GR:'EUR',
};
const BILL_CURRENCIES = ['USD','EUR','GBP','INR','JPY','AUD','CAD','CHF','CNY','AED','SGD','BRL','ZAR','MXN','NZD'];
const STATIC_RATES = { USD:1, EUR:0.92, GBP:0.79, INR:83.3, JPY:150, AUD:1.52, CAD:1.36, CHF:0.88, CNY:7.2, AED:3.67, SGD:1.34, BRL:5.4, ZAR:18.5, MXN:18.7, NZD:1.66 };
let PRICE_RATES = { ...STATIC_RATES };
let billCycle = 'monthly';
let billCurrency = 'USD';
let billingReady = false;

function detectCurrency() {
  try { const rgn = new Intl.Locale(BILL_LOCALE).maximize().region; return REGION_CURRENCY[rgn] || 'USD'; }
  catch (e) { return 'USD'; }
}
// Base prices are defined in INR (data-m / data-y). Convert to the chosen currency
// via the USD-anchored rate table: inr -> USD -> target.
function fmtPrice(inr) {
  const inrRate = PRICE_RATES['INR'] || 83.3;
  const val = Math.round(inr * ((PRICE_RATES[billCurrency] || 1) / inrRate));
  try { return new Intl.NumberFormat(BILL_LOCALE, { style: 'currency', currency: billCurrency, maximumFractionDigits: 0 }).format(val); }
  catch (e) { return '₹' + val; }
}
function renderBillPrices(animate) {
  const yearly = billCycle === 'yearly';
  $$('.planc-price .amt').forEach((a) => {
    const annual = +a.dataset.y;
    const monthly = +a.dataset.m;
    // Yearly shows the effective per-month price (annual / 12) so it reads cheaper,
    // with the true annual total spelled out in the note below.
    const shown = yearly ? Math.round(annual / 12) : monthly;
    const txt = fmtPrice(shown);
    const per = a.closest('.planc-price').querySelector('.per');
    const billed = a.closest('.planc').querySelector('.planc-billed');
    const free = monthly === 0;
    const apply = () => {
      a.textContent = txt;
      if (per) per.textContent = '/ month';
      if (billed) billed.textContent = yearly && !free ? fmtPrice(annual) + ' billed yearly' : ' ';
    };
    if (animate) {
      a.classList.add('swapping'); if (billed) billed.classList.add('swapping');
      setTimeout(() => { apply(); a.classList.remove('swapping'); if (billed) billed.classList.remove('swapping'); }, 160);
    } else { apply(); }
  });
}
async function loadPriceRates() {
  const key = sessionStorage.getItem(APIKEY_KEY);
  if (key) {
    try {
      const r = await fetch('/v1/latest?base=USD', { headers: { 'X-API-Key': key } });
      if (r.ok) { const d = await r.json(); if (d && d.rates) { PRICE_RATES = { USD: 1, ...d.rates }; return; } }
    } catch (e) { /* fall back below */ }
  }
  PRICE_RATES = { ...STATIC_RATES };
}
async function initBilling() {
  if (billingReady) return; billingReady = true;
  billCurrency = 'INR'; // default display currency (was locale-detected via detectCurrency)
  const sel = $('#curSelect');
  if (sel) {
    const list = BILL_CURRENCIES.includes(billCurrency) ? BILL_CURRENCIES : [billCurrency, ...BILL_CURRENCIES];
    sel.innerHTML = list.map((c) => `<option value="${c}">${c}</option>`).join('');
    sel.value = billCurrency;
    sel.onchange = () => { billCurrency = sel.value; renderBillPrices(true); };
  }
  await loadPriceRates();
  renderBillPrices(false);
}

if (billToggle) {
  billToggle.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    billCycle = b.dataset.cycle;
    $$('#billToggle button').forEach((x) => x.classList.toggle('active', x === b));
    moveBillInd();
    renderBillPrices(true);
    renderPlanCards(); // button labels depend on the cycle ("Switch to yearly")
  });
}

/* ============ BILLING (plans + Dodo Payments) ============ */
// The cards' badges and buttons come from GET /billing (the real subscription).
// Checkout happens on Dodo's hosted page; we come back to /app/?billing=return.
let BILLING = null; // { configured, mode, plan, subscription, has_billing_account }; null = failed to load
let billingLoaded = false;
const LIVE_SUB = ['active', 'past_due', 'on_hold', 'paused'];
const PLAN_RANK = { free: 0, pro: 1, business: 2 };
const fmtDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
// Dodo amounts are in minor units (paise, cents).
const fmtMoney = (minor, currency) => {
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'INR' }).format(minor / 100); }
  catch (e) { return `${(minor / 100).toFixed(2)} ${currency || ''}`.trim(); }
};

async function loadBilling() {
  billingLoaded = false;
  renderPlanCards(); // disabled while loading
  const r = await api('/billing', { auth: true });
  BILLING = r.ok ? r.data : null;
  billingLoaded = true;
  if (BILLING && ME && BILLING.plan !== ME.plan) {
    ME.plan = BILLING.plan;
    renderPlanLabels();
    // The sidebar quota comes from /usage; refresh it so it matches the new plan.
    api('/usage', { auth: true }).then((u) => { if (u.ok) applyUsage(u.data); });
  }
  renderPlanCards();
  renderBillingDetails();
}

function renderPlanCards() {
  const b = BILLING;
  const sub = b?.subscription;
  const live = !!sub && LIVE_SUB.includes(sub.status);
  const cur = b?.plan || ME?.plan || 'free';
  const cancelling = live && sub.cancel_at_next_billing_date;
  const needsFix = live && sub.status !== 'active'; // past_due / on_hold / paused
  // A payment still processing (e.g. a plan-change charge): Dodo accepts no
  // other plan change until it completes.
  const processing = live && !!sub.processing_payment;
  const pendingTo = processing ? sub.pending_change : null;
  $$('.plans .planc').forEach((card) => {
    const p = card.dataset.plan;
    const btn = card.querySelector('.planc-cta');
    const badge = card.querySelector('.planc-badge');
    const name = PLAN_NAMES[p];

    const isCur = p === cur;
    // On hold / paused: the subscription still exists, but Free limits apply.
    const held = needsFix && p === sub.plan && !isCur;
    badge.textContent = isCur ? 'Current' : held ? (sub.status === 'paused' ? 'Paused' : 'On hold') : badge.dataset.default || '';
    badge.classList.toggle('hidden', !(isCur || held || badge.dataset.default));

    let label = p === 'free' ? 'Current plan' : `Choose ${name}`;
    let action = null;
    let disabled = false;
    if (!billingLoaded) disabled = true;
    else if (!b) action = () => toast('Couldn’t load your billing details. Refresh to try again.', 'err');
    else if (cur === 'enterprise') { label = p === 'free' ? '—' : 'Contact support'; disabled = true; }
    else if (p === 'free') {
      if (cancelling) { label = `Free from ${fmtDay(sub.next_billing_date)}`; disabled = true; }
      else if (live && cur !== 'free') { label = 'Downgrade to Free'; action = confirmDowngrade; }
      else { label = 'Current plan'; disabled = true; } // includes on hold: Free limits apply now
    } else if (!b.configured) action = () => toast('Payments aren’t set up yet.', 'info');
    else if (needsFix) {
      if (p === sub.plan) { label = 'Fix payment'; action = openPortal; }
      else action = () => toast('Fix the payment on your current plan first, then switch.', 'info');
    } else if (!live) action = () => startCheckout(p);
    else if (processing && !(p === sub.plan && sub.cycle === billCycle)) {
      const isTarget = pendingTo && pendingTo.plan === p && pendingTo.cycle === billCycle;
      label = isTarget ? 'Payment processing…' : p === sub.plan ? `Switch to ${billCycle}` : `Switch to ${name}`;
      disabled = true; // the status strip explains why
    } else if (p === sub.plan && sub.cycle === billCycle) {
      if (cancelling) { label = 'Resume subscription'; action = resumeSubscription; }
      else { label = 'Current plan'; disabled = true; }
    } else if (p === sub.plan) { label = `Switch to ${billCycle}`; action = () => confirmSwitch(p); }
    else { label = `Switch to ${name}`; action = () => confirmSwitch(p); }

    btn.textContent = label;
    btn.disabled = disabled;
    btn.onclick = action ? async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try { await action(); } finally { renderPlanCards(); }
    } : null;
  });
}

function setStatus(id, html, cls) {
  const el = $(id);
  el.className = 'bill-status' + (cls ? ' ' + cls : '');
  el.innerHTML = html;
  el.classList.toggle('hidden', !html);
}

function renderBillingDetails() {
  const b = BILLING;
  const sub = b?.subscription;
  const live = !!sub && LIVE_SUB.includes(sub.status);
  const portal = !!b?.configured && !!b?.has_billing_account;

  // Status strip: the most important thing about the subscription, if anything.
  let html = '';
  let cls = '';
  let btn = '';
  if (!b) { html = 'Couldn’t load your billing details. Refresh to try again.'; cls = 'warn'; }
  else if (live && sub.status !== 'active') {
    const plan = esc(PLAN_NAMES[sub.plan] || 'paid');
    html = sub.status === 'past_due'
      ? `Your last payment for ${plan} didn’t go through. Update your card to keep ${plan}.`
      : `Your ${plan} plan is on hold because a payment failed, so Free limits apply until it’s fixed.`;
    cls = 'warn';
    btn = '<button class="btn btn-sm btn-outline" id="billFixBtn">Fix payment</button>';
  } else if (live && sub.processing_payment) {
    const amt = esc(fmtMoney(sub.processing_payment.amount, sub.processing_payment.currency));
    const to = sub.pending_change;
    html = to
      ? `Switching to <b>${esc(PLAN_NAMES[to.plan])}</b> (${esc(to.cycle)}): a payment of <b>${amt}</b> is processing. ${esc(PLAN_NAMES[to.plan])} limits apply once it completes. Indian card payments can take up to 48 hours.`
      : `A payment of <b>${amt}</b> is processing on your subscription. Plan changes are paused until it completes. Indian card payments can take up to 48 hours.`;
    btn = '<button class="btn btn-sm btn-outline" id="billRecheckBtn">Check again</button>';
  } else if (live && sub.cancel_at_next_billing_date) {
    html = `Your ${esc(PLAN_NAMES[sub.plan] || 'paid')} plan ends on <b>${esc(fmtDay(sub.next_billing_date))}</b>. After that you’re on Free and won’t be charged again.`;
    btn = '<button class="btn btn-sm btn-outline" id="billResumeBtn">Resume</button>';
  } else if (live) {
    html = `You’re on <b>${esc(PLAN_NAMES[sub.plan] || 'a paid plan')}</b>, billed ${esc(sub.cycle || '')}. Renews on <b>${esc(fmtDay(sub.next_billing_date))}</b>.`;
  }
  setStatus('#billStatus', html ? `<span>${html}</span>${btn}` : '', cls);
  const fix = $('#billFixBtn'); if (fix) fix.onclick = openPortal;
  const res = $('#billResumeBtn'); if (res) res.onclick = resumeSubscription;
  const re = $('#billRecheckBtn'); if (re) re.onclick = () => loadBilling();

  // Test-mode reminder, so nobody types a real card.
  setStatus('#billTestMode', b?.configured && b.mode !== 'live_mode'
    // Plans are priced in INR, so Dodo only accepts Indian test methods (its
    // US test card 4242… is declined for INR subscriptions).
    ? '<span><b>Test mode:</b> no real money moves. Pay with the Indian test card <code>4576 2389 1277 1450</code>, expiry <code>06/32</code>, CVC <code>123</code> (or UPI <code>success@upi</code>).</span>'
    : '', 'test');

  // Card + invoices both live in Dodo's customer portal.
  $('#billCardInfo').textContent = portal ? 'Saved with Dodo Payments' : 'No card on file yet';
  $('#billInvInfo').textContent = portal ? 'Receipts for every payment' : 'No invoices yet';
  showEl('#billPortalBtn', portal);
  showEl('#billInvBtn', portal);
}
$('#billPortalBtn').onclick = () => openPortal();
$('#billInvBtn').onclick = () => openPortal();

async function startCheckout(plan) {
  const { ok, data } = await api('/billing/checkout', { method: 'POST', auth: true, body: { plan, cycle: billCycle } });
  if (!ok) return toast(data?.error || 'Couldn’t start checkout. Try again.', 'err');
  window.location.href = data.checkout_url; // Dodo's hosted checkout
}

async function openPortal() {
  const { ok, data } = await api('/billing/portal', { method: 'POST', auth: true });
  if (!ok) return toast(data?.error || 'Couldn’t open the billing portal. Try again.', 'err');
  window.location.href = data.link; // comes back to /app/?billing=portal
}

// After a plan change: refresh everything from the server, then say what happened.
async function afterBillingChange(data, doneMsg, pendingMsg, isDone) {
  if (ME && data?.plan) { ME.plan = data.plan; renderPlanLabels(); }
  await loadBilling();
  toast(isDone(data) ? doneMsg : pendingMsg, isDone(data) ? 'ok' : 'info');
}

// Small reusable confirm dialog. run() throws to show an error and stay open.
function askConfirm({ title, desc, ok, danger, run }) {
  $('#confirmTitle').textContent = title;
  $('#confirmDesc').textContent = desc;
  $('#confirmNote').classList.add('hidden');
  const btn = $('#confirmOk');
  btn.textContent = ok;
  btn.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
  btn.disabled = false;
  btn.onclick = async () => {
    btn.disabled = true;
    try { await run(); closeScrim('#confirmScrim'); }
    catch (e) { modalNote('#confirmNote', e.message); }
    finally { btn.disabled = false; }
  };
  openScrim('#confirmScrim');
}

function confirmSwitch(plan) {
  const sub = BILLING.subscription;
  const cycle = billCycle;
  const target = `${PLAN_NAMES[plan]}, billed ${cycle}`;
  const up = PLAN_RANK[plan] > PLAN_RANK[sub.plan] || (plan === sub.plan && cycle === 'yearly');
  askConfirm({
    title: `Switch to ${target}?`,
    desc: (up ? 'We’ll charge the prorated difference to your card on file. ' : 'The change is prorated, so you’re only charged for what you use. ')
      + 'Your new limits apply once the payment completes. Indian card payments can take up to 48 hours.',
    ok: 'Switch plan',
    run: async () => {
      const { ok, status, data } = await api('/billing/change', { method: 'POST', auth: true, body: { plan, cycle } });
      if (!ok && status === 409 && data?.pending) { await loadBilling(); toast(data.error, 'info'); return; }
      if (!ok) throw new Error(data?.error || 'Couldn’t switch plans. Try again.');
      await afterBillingChange(data, `You’re now on ${target}.`,
        `Plan change requested. ${PLAN_NAMES[plan]} applies once the payment completes (Indian cards can take up to 48 hours).`,
        (d) => d.subscription?.plan === plan && d.subscription?.cycle === cycle);
    },
  });
}

function confirmDowngrade() {
  const sub = BILLING.subscription;
  const until = fmtDay(sub.next_billing_date);
  askConfirm({
    title: 'Downgrade to Free?',
    desc: `You keep ${PLAN_NAMES[sub.plan]} until ${until}, the end of the period you’ve paid for. After that you move to Free (2,500 requests / month) and aren’t charged again. You can resume any time before then.`,
    ok: 'Downgrade',
    danger: true,
    run: async () => {
      const { ok, data } = await api('/billing/cancel', { method: 'POST', auth: true });
      if (!ok) throw new Error(data?.error || 'Couldn’t downgrade. Try again.');
      await afterBillingChange(data, `Done. You’ll move to Free on ${until}.`, 'Downgrade requested. It will show here in a moment.',
        (d) => d.subscription?.cancel_at_next_billing_date === true);
    },
  });
}

async function resumeSubscription() {
  const { ok, data } = await api('/billing/resume', { method: 'POST', auth: true });
  if (!ok) return toast(data?.error || 'Couldn’t resume your subscription. Try again.', 'err');
  await afterBillingChange(data, 'Your subscription will keep renewing.', 'Resume requested. It will show here in a moment.',
    (d) => d.subscription?.cancel_at_next_billing_date === false);
}

// Back from Dodo (/app/?billing=return|cancelled|portal): confirm with the
// server, open Billing, and say what happened.
async function handleBillingReturn(kind, params) {
  clearResetParam(); // drop ?billing=... so a refresh doesn't repeat this
  let msg = null;
  let type = 'info';
  if (kind === 'return') {
    const subId = params.get('subscription_id');
    const r = subId ? await api('/billing/sync', { method: 'POST', auth: true, body: { subscription_id: subId } }) : null;
    const status = r?.data?.subscription?.status;
    if (r?.ok && (r.data.plan === 'pro' || r.data.plan === 'business') && status === 'active') {
      msg = `Payment received. You’re now on ${PLAN_NAMES[r.data.plan]}.`; type = 'ok';
    } else if (r?.ok && status === 'failed') {
      msg = 'The payment didn’t go through, so your plan wasn’t changed.'; type = 'err';
    } else {
      msg = 'Payment is processing. Your plan will update here in a moment.';
    }
  } else if (kind === 'cancelled') {
    msg = 'Checkout cancelled. You weren’t charged.';
  }
  await enterApp('billing');
  if (msg) toast(msg, type);
}

/* ============ DOCS (code tabs + sub-nav) ============ */
// Language tabs + copy on each code block.
$$('[data-ct]').forEach((ct) => {
  const langs = [...ct.querySelectorAll('.ct-langs button')];
  const panels = [...ct.querySelectorAll('.ct-panel')];
  const copy = ct.querySelector('.ct-copy');
  langs.forEach((btn) => (btn.onclick = () => {
    langs.forEach((b) => b.classList.toggle('active', b === btn));
    panels.forEach((p) => p.classList.toggle('active', p.dataset.lang === btn.dataset.lang));
  }));
  if (copy) copy.onclick = async () => {
    const active = ct.querySelector('.ct-panel.active');
    try { await navigator.clipboard.writeText(active.textContent.trim()); } catch (e) {}
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1400);
  };
});

// Sub-nav: click to scroll, and scroll-spy to highlight the current section.
const docsNavLinks = $$('#docsNav a');
if (docsNavLinks.length) {
  docsNavLinks.forEach((a) => (a.onclick = (e) => {
    e.preventDefault();
    document.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  const spy = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (en.isIntersecting) {
        const id = '#' + en.target.id;
        docsNavLinks.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === id));
      }
    });
  }, { rootMargin: '-8% 0px -75% 0px', threshold: 0 });
  $$('.doc-section').forEach((s) => spy.observe(s));
}

/* ============ OVERVIEW (hero) ============ */
// The chart plots REAL daily usage (GET /usage/daily). It's sparse until the API
// gets called day-to-day, and fills in on its own as usage accrues.
let ovRange = 'month';
let OV_SERIES = []; // [{ day:'YYYY-MM-DD', count }]

const dayLabel = (s) => {
  if (!s) return '';
  const d = new Date(s + 'T00:00:00Z');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

async function loadDaily() {
  const days = ovRange === '30d' ? 30 : Math.max(7, new Date().getUTCDate()); // 'month' = this month so far
  const r = await api('/usage/daily?days=' + days, { auth: true });
  OV_SERIES = r.ok && Array.isArray(r.data.days) ? r.data.days : [];
  renderOvChart();
}

function renderOvChart() {
  const svg = $('#ovChart'); if (!svg) return;
  const series = OV_SERIES.length >= 2 ? OV_SERIES : [{ day: '', count: 0 }, { day: '', count: 0 }];
  const counts = series.map((s) => s.count);
  const W = 1000, H = 240, pad = 8;
  const n = counts.length, max = Math.max(1, Math.max(...counts) * 1.15);
  const dx = W / (n - 1), X = (i) => i * dx, Y = (v) => H - pad - (v / max) * (H - pad * 2);
  let line = ''; counts.forEach((v, i) => (line += (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1) + ' '));
  const area = line + `L${W} ${H} L0 ${H} Z`;
  const c = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  svg.innerHTML = `<defs><linearGradient id="og" x1="0" x2="0" y1="0" y2="1">
    <stop offset="0" stop-color="${c}" stop-opacity=".22"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
    <path d="${area}" fill="url(#og)"/>
    <line id="ovGuide" x1="0" y1="4" x2="0" y2="236" stroke="${c}" stroke-opacity="0.28" stroke-width="1.5" style="opacity:0"/>
    <path d="${line}" fill="none" stroke="${c}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    <circle id="ovDot" r="4.5" fill="${c}" stroke="#fff" stroke-width="2" style="opacity:0"/>`;
  svg._meta = { series, counts, n, X, Y };
  // x-axis: 5 evenly-spaced real dates
  const xEl = $('#ovX');
  if (xEl) {
    const idxs = [0, Math.floor((n - 1) * 0.25), Math.floor((n - 1) * 0.5), Math.floor((n - 1) * 0.75), n - 1];
    xEl.innerHTML = idxs.map((i) => `<span>${dayLabel(series[i] && series[i].day)}</span>`).join('');
  }
}

// Hover tooltip: show the day + that day's requests, and move the dot.
(function () {
  const svg = $('#ovChart'), tip = $('#ovTip');
  if (!svg || !tip) return;
  svg.addEventListener('mousemove', (e) => {
    const m = svg._meta; if (!m) return;
    const r = svg.getBoundingClientRect();
    let i = Math.round(((e.clientX - r.left) / r.width) * (m.n - 1));
    i = Math.max(0, Math.min(m.n - 1, i));
    const val = m.counts[i];
    const dot = document.getElementById('ovDot');
    if (dot) { dot.setAttribute('cx', m.X(i)); dot.setAttribute('cy', m.Y(val)); dot.style.opacity = 1; }
    const g = document.getElementById('ovGuide');
    if (g) { g.setAttribute('x1', m.X(i)); g.setAttribute('x2', m.X(i)); g.style.opacity = 1; }
    // Set content first so offsetWidth/Height are accurate, then clamp inside the plot
    // (the card clips overflow, so an un-clamped tooltip gets cut at the edges).
    const lbl = dayLabel(m.series[i] && m.series[i].day);
    tip.innerHTML = `<b>${lbl}</b>${val.toLocaleString()} request${val === 1 ? '' : 's'}`;
    tip.style.opacity = 1;
    const halfW = tip.offsetWidth / 2;
    const rawLeft = (m.X(i) / 1000) * r.width;
    tip.style.left = Math.max(halfW + 4, Math.min(r.width - halfW - 4, rawLeft)) + 'px';
    const rawTop = (m.Y(val) / 240) * r.height;
    tip.style.top = Math.max(tip.offsetHeight * 1.5, rawTop) + 'px';
  });
  svg.addEventListener('mouseleave', () => {
    tip.style.opacity = 0;
    const d = document.getElementById('ovDot'); if (d) d.style.opacity = 0;
    const g = document.getElementById('ovGuide'); if (g) g.style.opacity = 0;
  });
})();
async function loadOverview() {
  const k = await api('/keys', { auth: true });
  if (k.ok) { const active = (k.data.keys || []).filter((x) => x.status === 'active').length; const el = $('#stKeys'); if (el) el.textContent = active; }
  const u = await api('/usage', { auth: true });
  if (u.ok) applyUsage(u.data);
  loadDaily();
  loadActivity();
}

// "↑ 12.5%" / "↓ 4%" / "0%". Hidden when there's no last-month usage to compare.
function setDelta(id, pct, digits) {
  const el = document.getElementById(id); if (!el) return;
  if (pct == null || !isFinite(pct)) { el.textContent = ''; el.classList.add('hidden'); return; }
  const v = Number(Math.abs(pct).toFixed(digits));
  el.textContent = v === 0 ? '0%' : `${pct > 0 ? '↑' : '↓'} ${v.toLocaleString('en-US')}%`;
  el.classList.toggle('down', pct < 0 && v !== 0);
  el.classList.remove('hidden');
}

// Error rate as a percentage; "—" until there are calls to measure.
function fmtRate(rate, failed) {
  if (rate == null) return '—';
  const pct = rate * 100;
  if (failed > 0 && pct < 0.01) return '<0.01%';
  return pct.toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%';
}

/* ---------- activity log (GET /usage/activity) ---------- */
const ACT_ICON = {
  '/latest': '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  '/convert': '<path d="M17 3l4 4-4 4"/><path d="M3 7h18"/><path d="M7 21l-4-4 4-4"/><path d="M21 17H3"/>',
  '/currencies': '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
};
const ACT_ICON_OTHER = '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>';
const ACT_SHOWN = 5; // rows before "Show more"
let ACT = [];        // recent calls, newest first; null if loading failed
let actExpanded = false;

// One-line summary of a call's params, e.g. "base=USD" or "100 EUR→JPY".
function actDetail(a) {
  const p = new URLSearchParams(a.params || '');
  if (a.path === '/latest') return 'base=' + (p.get('base') || 'USD');
  if (a.path === '/convert') return `${p.get('amount') ? p.get('amount') + ' ' : ''}${p.get('from') || '?'}→${p.get('to') || '?'}`;
  if (a.path === '/currencies') return 'full list';
  return a.params || '';
}

function renderActivity() {
  const box = $('#ovAct'), more = $('#ovSeeAll');
  if (!box) return;
  if (!ACT || !ACT.length) {
    box.innerHTML = ACT
      ? '<div class="act-empty">No API calls yet. <a id="actFirstKey">Create a key</a> and make your first request. Calls show up here as they happen.</div>'
      : '<div class="act-empty">Couldn’t load recent activity. Refresh to try again.</div>';
    const a = $('#actFirstKey'); if (a) a.onclick = () => go('keys');
    if (more) more.classList.add('hidden');
    return;
  }
  const rows = actExpanded ? ACT : ACT.slice(0, ACT_SHOWN);
  box.innerHTML = rows.map((a) => {
    const small = [actDetail(a), a.key_name].filter(Boolean).map(esc).join(' · ');
    return `<div class="actrow"><span class="ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ACT_ICON[a.path] || ACT_ICON_OTHER}</svg></span><div class="nm"><b>/v1${esc(a.path)}</b><small>${small}</small></div><div class="stt ${a.status < 400 ? 'ok' : 'fail'}"><span class="dot"></span>${Number(a.status)}</div><div class="amt"><b>${Number(a.duration_ms).toLocaleString('en-US')} ms</b><small>${timeAgo(a.created_at)}</small></div></div>`;
  }).join('');
  if (more) {
    more.classList.toggle('hidden', ACT.length <= ACT_SHOWN);
    more.textContent = actExpanded ? 'Show less' : 'Show more';
  }
}

async function loadActivity() {
  const r = await api('/usage/activity?limit=25', { auth: true });
  ACT = r.ok && Array.isArray(r.data?.activity) ? r.data.activity : null;
  renderActivity();
}
$('#ovSeeAll').onclick = () => { actExpanded = !actExpanded; renderActivity(); };

// Wire the real metered usage from GET /usage into the overview + sidebar.
function applyUsage(d) {
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  const used = d.used || 0, today = d.today || 0, be = d.byEndpoint || {};
  const monthly = d.limits ? d.limits.monthly : null;
  const set = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
  set('ovMonth', n(used));
  set('ovMonthBig', n(used));
  set('ovToday', n(today));
  set('ovApiSub', n(used) + ' requests this month');
  set('ovLegLatest', n(be.latest)); set('ovLegConvert', n(be.convert)); set('ovLegCurr', n(be.currencies));
  const tot = (be.latest || 0) + (be.convert || 0) + (be.currencies || 0);
  const w = (id, v) => { const el = document.getElementById(id); if (el) el.style.width = (tot ? Math.round((v / tot) * 100) : 0) + '%'; };
  w('ovSegLatest', be.latest || 0); w('ovSegConvert', be.convert || 0); w('ovSegCurr', be.currencies || 0);
  // Month-over-month trend: this month so far vs the same days last month.
  const delta = d.previous ? ((used - d.previous) / d.previous) * 100 : null;
  setDelta('ovDelta', delta, 1);
  setDelta('ovApiDelta', delta, 0);
  set('ovErr', fmtRate(d.errors?.rate ?? null, d.errors?.failed || 0));
  set('sidePlanQuota', monthly != null ? n(monthly) + ' requests / month' : 'Unlimited requests');
  const bar = document.getElementById('sideUsageBar');
  if (bar) bar.style.width = (monthly ? Math.min(100, Math.round((used / monthly) * 100)) : 4) + '%';
}
const fmt = (v) => (v == null ? '—' : Number(v).toLocaleString(undefined, { maximumFractionDigits: 4 }));

/* ============ API KEYS ============ */
const fmtDate = (iso) => { if (!iso) return '—'; return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); };
function timeAgo(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 604800) return Math.floor(s / 86400) + 'd ago';
  return fmtDate(iso);
}
let previewEmpty = false;
async function loadKeys() {
  const list = $('#keyList'), empty = $('#keyEmpty');
  const { ok, data } = await api('/keys', { auth: true });
  if (!ok) { list.innerHTML = `<div class="k-empty" style="color:var(--danger)">${data?.error || 'Could not load keys.'}</div>`; empty.classList.add('hidden'); return; }
  const keys = data.keys || [];
  $('#keyCount').textContent = keys.length;
  if (previewEmpty || keys.length === 0) { list.innerHTML = ''; empty.classList.remove('hidden'); return; }
  empty.classList.add('hidden');
  const badge = (s) => `<span class="kbadge ${s}"><span class="kdot"></span>${s}</span>`;
  list.innerHTML = keys.map((k) => {
    const canRevoke = k.status === 'active' || k.status === 'suspended';
    const label = k.status === 'revoked' ? 'Revoked' : 'Revoke';
    return `<div class="krow">
      <div class="kmain"><div class="kname">${esc(k.name || 'untitled')} ${badge(k.status)}</div><div class="kmask">myfx_live_••••${(k.id || '').slice(-4)}</div></div>
      <div class="kcol"><div class="klabel">Created</div><div class="kval">${fmtDate(k.created_at)}</div></div>
      <div class="kcol"><div class="klabel">Last used</div><div class="kval">${k.last_used_at ? timeAgo(k.last_used_at) : 'Never'}</div></div>
      <div class="kact"><button class="btn btn-danger btn-sm" data-revoke="${k.id}" data-name="${esc(k.name || 'untitled')}" ${canRevoke ? '' : 'disabled'}>${label}</button></div>
    </div>`;
  }).join('');
  $$('[data-revoke]').forEach((b) => (b.onclick = () => { if (!b.disabled) openRevoke(b.dataset.revoke, b.dataset.name); }));
}
$('#previewEmptyBtn').onclick = () => {
  previewEmpty = !previewEmpty;
  $('#previewEmptyBtn').textContent = previewEmpty ? 'Show keys' : 'Preview empty state';
  loadKeys();
};

/* Quick start snippet switcher */
const QS = {
  latest: { code: `curl "${location.origin}/v1/latest?base=USD" \\\n  -H "X-API-Key: myfx_live_…"`, cap: "Returns every currency's rate against your base currency." },
  convert: { code: `curl "${location.origin}/v1/convert?from=USD&to=INR&amount=100" \\\n  -H "X-API-Key: myfx_live_…"`, cap: 'Converts an amount from one currency to another.' },
  currencies: { code: `curl "${location.origin}/v1/currencies" \\\n  -H "X-API-Key: myfx_live_…"`, cap: 'Lists all supported currency codes.' },
};
let curEp = 'latest';
function renderQS() { $('#qsSnippet').textContent = QS[curEp].code; $('#qsCaption').textContent = QS[curEp].cap; }
$('#epPills').addEventListener('click', (e) => {
  const b = e.target.closest('.ep-pill'); if (!b) return;
  $$('#epPills .ep-pill').forEach((x) => x.classList.remove('active'));
  b.classList.add('active'); curEp = b.dataset.ep; renderQS();
});
$('#qsCopy').onclick = () => { copy(QS[curEp].code); toast('Copied to clipboard'); };
renderQS();

/* create key modal */
function openCreate() { $('#createScrim').classList.remove('hidden'); $('#createStep').classList.remove('hidden'); $('#revealStep').classList.add('hidden'); $('#keyName').value = ''; $('#keyName').focus(); }
$('#createKeyBtn').onclick = openCreate;
$('#heroCreate').onclick = openCreate;
$('#ovRange').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $$('#ovRange button').forEach((x) => x.classList.remove('active'));
  b.classList.add('active'); ovRange = b.dataset.r; loadDaily();
});
$('#createConfirm').onclick = async function () {
  const name = $('#keyName').value.trim() || 'untitled-key';
  const days = $('#keyExpiry').value;
  const body = { name };
  if (days) body.expires_in_days = Number(days);
  this.innerHTML = '<span class="spin"></span> Creating…'; this.disabled = true;
  const { ok, data } = await api('/keys', { method: 'POST', auth: true, body });
  this.innerHTML = 'Create key'; this.disabled = false;
  if (!ok) { toast(data?.error || 'Could not create key', 'err'); return; }
  const secret = data.key;
  sessionStorage.setItem(APIKEY_KEY, secret); // so Rates page can use it
  $('#ratesKey').value = secret;
  updateKeyStatus();
  $('#revealKey').textContent = secret;
  $('#createStep').classList.add('hidden');
  $('#revealStep').classList.remove('hidden');
  $('#copyKey').onclick = () => { navigator.clipboard?.writeText(secret); toast('Key copied'); };
  loadKeys();
  toast('API key created');
};

/* revoke modal */
let revokeId = null;
function openRevoke(id, name) { revokeId = id; $('#revokeName').textContent = name; $('#revokeScrim').classList.remove('hidden'); }
$('#revokeConfirm').onclick = async () => {
  const { ok, data } = await api('/keys/' + revokeId, { method: 'DELETE', auth: true });
  $('#revokeScrim').classList.add('hidden');
  if (!ok) return toast(data?.error || 'Revoke failed', 'err');
  toast('Key revoked'); loadKeys();
};

/* close any modal */
$$('[data-close]').forEach((b) => (b.onclick = () => b.closest('.scrim').classList.add('hidden')));

/* ============ RATES ============ */
// Currency dropdowns, populated from /v1/currencies (needs a key).
let CURRENCIES = null, CUR_NAME = {};
async function ensureCurrencies(force) {
  if (CURRENCIES && !force) return;
  if (!sessionStorage.getItem(APIKEY_KEY)) return; // need a key to fetch the list
  const { ok, data } = await api('/v1/currencies', { apiKey: true });
  if (!ok || !data.currencies) return;
  CURRENCIES = data.currencies.map((o) => (typeof o === 'string' ? o : o.code));
  CUR_NAME = {};
  data.currencies.forEach((o) => { if (typeof o !== 'string') CUR_NAME[o.code] = o.name; });
  fillCurrencySelects();
}
function fillCurrencySelects() {
  if (!CURRENCIES) return;
  const opts = CURRENCIES.map((c) => `<option value="${c}" data-name="${CUR_NAME[c] || ''}">${c}</option>`).join('');
  const defaults = { ratesBase: 'USD', cvFrom: 'USD', cvTo: 'INR' };
  ['ratesBase', 'cvFrom', 'cvTo'].forEach((id) => {
    const el = document.getElementById(id); if (!el) return;
    const prev = el.value;
    el.innerHTML = opts;
    el.value = CURRENCIES.includes(prev) ? prev : (CURRENCIES.includes(defaults[id]) ? defaults[id] : CURRENCIES[0]);
    el.dispatchEvent(new Event('change')); // refresh the custom dropdown label
  });
}

// Replace each native <select.cur-select> with a styled dropdown.
// Handles option labels that differ from values (e.g. "30 days" -> "30"),
// and only shows the search box when the list is long (> 6 options).
function enhanceCurrencySelects() {
  $$('.cur-select').forEach((sel) => {
    if (sel.dataset.enhanced) return;
    sel.dataset.enhanced = '1';
    const wrap = document.createElement('div'); wrap.className = 'csel';
    sel.parentNode.insertBefore(wrap, sel); wrap.appendChild(sel); sel.classList.add('csel-native');
    const label = () => (sel.selectedOptions[0] ? sel.selectedOptions[0].text : (sel.value || '—'));
    wrap.insertAdjacentHTML('beforeend',
      `<button type="button" class="csel-btn"><span class="csel-val">${label()}</span>
         <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>
       <div class="csel-panel hidden"><input class="csel-search" placeholder="Search…" /><div class="csel-list"></div></div>`);
    const btn = wrap.querySelector('.csel-btn'), valEl = wrap.querySelector('.csel-val');
    const panel = wrap.querySelector('.csel-panel'), list = wrap.querySelector('.csel-list'), search = wrap.querySelector('.csel-search');
    const build = (f = '') => {
      const q = f.trim().toUpperCase();
      const shown = [...sel.options].map((o) => ({ v: o.value, t: o.text, n: o.dataset.name || '' }))
        .filter((o) => o.t.toUpperCase().includes(q) || o.v.toUpperCase().includes(q) || o.n.toUpperCase().includes(q));
      list.innerHTML = shown.length
        ? shown.map((o) => `<div class="csel-opt ${o.v === sel.value ? 'sel' : ''}" data-v="${o.v}"><span class="csel-code">${o.t}</span>${o.n ? `<span class="csel-name">${o.n}</span>` : ''}</div>`).join('')
        : '<div class="csel-empty">No match</div>';
    };
    const open = () => {
      // Close any other open dropdown — only one at a time.
      $$('.csel.open').forEach((w) => { w.classList.remove('open'); const p = w.querySelector('.csel-panel'); if (p) p.classList.add('hidden'); });
      wrap.classList.add('open'); panel.classList.remove('hidden'); search.value = '';
      search.style.display = sel.options.length > 6 ? '' : 'none';
      build();
      // Open upward if there isn't enough room below the button.
      wrap.classList.toggle('up', (window.innerHeight - btn.getBoundingClientRect().bottom) < 320);
      if (search.style.display !== 'none') search.focus();
    };
    const close = () => { wrap.classList.remove('open'); panel.classList.add('hidden'); };
    btn.onclick = (e) => { e.stopPropagation(); wrap.classList.contains('open') ? close() : open(); };
    search.oninput = () => build(search.value);
    list.onclick = (e) => { const o = e.target.closest('.csel-opt'); if (!o) return; sel.value = o.dataset.v; valEl.textContent = label(); sel.dispatchEvent(new Event('change')); close(); };
    sel.addEventListener('change', () => { valEl.textContent = label(); });
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) close(); });
  });
}
enhanceCurrencySelects();

$('#saveKey').onclick = () => {
  const k = $('#ratesKey').value.trim();
  if (k) { sessionStorage.setItem(APIKEY_KEY, k); toast('Key saved for this tab'); ensureCurrencies(true); }
  else { sessionStorage.removeItem(APIKEY_KEY); toast('Key cleared'); }
  updateKeyStatus();
};
$('#loadRates').onclick = async () => {
  const base = ($('#ratesBase').value.trim() || 'USD').toUpperCase();
  const meta = $('#ratesMeta'); const grid = $('#ratesGrid');
  if (!sessionStorage.getItem(APIKEY_KEY)) { toast('Enter an API key first', 'err'); return; }
  meta.textContent = 'loading…';
  const { ok, data } = await api('/v1/latest?base=' + encodeURIComponent(base), { apiKey: true });
  if (!ok) { meta.textContent = ''; grid.innerHTML = ''; toast(data?.error || 'Request failed', 'err'); return; }
  meta.textContent = `${data.count} currencies · ${data.source} · ${data.date}`;
  const codes = Object.keys(data.rates).filter((c) => c !== base).sort();
  grid.innerHTML = codes.map((c) => `<div class="rate"><div class="cur">${base} → ${c}</div>${CUR_NAME[c] ? `<div class="rname">${CUR_NAME[c]}</div>` : ''}<div class="val">${fmt(data.rates[c])}</div></div>`).join('');
};
$('#doConvert').onclick = async () => {
  const amount = $('#cvAmt').value, from = $('#cvFrom').value.trim().toUpperCase(), to = $('#cvTo').value.trim().toUpperCase();
  if (!sessionStorage.getItem(APIKEY_KEY)) { toast('Enter an API key first', 'err'); return; }
  const { ok, data } = await api(`/v1/convert?from=${from}&to=${to}&amount=${encodeURIComponent(amount)}`, { apiKey: true });
  if (!ok) { $('#cvResult').textContent = ''; toast(data?.error || 'Convert failed', 'err'); return; }
  $('#cvResult').textContent = `${amount} ${from} = ${fmt(data.result)} ${to}`;
};

/* ============ BOOT ============ */
// Back from Google: /app/#google=<one-time code> or #google_error=<reason>.
// Read it, wipe it from the address bar, then redeem the code for a session
// (or a 2FA step). This takes priority over any saved session.
const GOOGLE_ERRORS = {
  cancelled: 'Google sign-in was cancelled.',
  expired: 'Your Google sign-in expired or was started in another browser. Try again.',
  unverified: 'Your Google account’s email isn’t verified, so it can’t be used to sign in.',
  unavailable: 'Google sign-in isn’t available right now. Continue with email.',
  failed: 'Google sign-in didn’t work. Try again, or continue with email.',
};
const fromGoogle = new URLSearchParams(window.location.hash.slice(1));
const googleCode = fromGoogle.get('google');
const googleError = fromGoogle.get('google_error');
if (googleCode || googleError) clearResetParam(); // drops the #fragment too

const resetParam = new URLSearchParams(window.location.search).get('reset');
if (googleError) {
  setAuthMode('login');
  note('err', esc(GOOGLE_ERRORS[googleError] || GOOGLE_ERRORS.failed));
} else if (googleCode) {
  setAuthMode('login');
  api('/auth/google/finish', { method: 'POST', body: { code: googleCode } }).then(({ ok, data }) => {
    if (ok && handleSignIn(data)) return;
    setAuthMode('login');
    note('err', esc(data?.error || GOOGLE_ERRORS.failed));
  });
} else if (resetParam) {
  resetToken = resetParam;
  setAuthMode('reset');
} else if (localStorage.getItem(TOKEN_KEY)) {
  // Back from Dodo checkout or the billing portal? Open Billing with the result.
  const billingParams = new URLSearchParams(window.location.search);
  const billingKind = billingParams.get('billing');
  if (billingKind) handleBillingReturn(billingKind, billingParams);
  else enterApp();
}
