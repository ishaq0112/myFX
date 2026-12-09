// BILLING ROUTES  (Dodo Payments)
// ------------------------------------------------------------------
//   GET  /billing                 (session) -> plan, subscription, config
//   POST /billing/checkout        (session) { plan, cycle } -> { checkout_url }
//   POST /billing/change          (session) { plan, cycle } -> switch plan/cycle
//   POST /billing/cancel          (session) -> cancel at the end of the period
//   POST /billing/resume          (session) -> undo a pending cancel
//   POST /billing/portal          (session) -> { link } to Dodo's customer portal
//   POST /billing/sync            (session) { subscription_id } -> after checkout
//   POST /webhooks/dodo           (Dodo, signed) -> mounted in server.js with a raw body
//
// Plans only change from Dodo's real subscription state (see sync.js); nothing
// here sets users.plan directly.

import express from 'express';
import { requireAuth } from '../auth/middleware.js';
import { findUserById } from '../auth/store.js';
import {
  dodo,
  billingConfigured,
  webhooksConfigured,
  productFor,
  PAID_PLANS,
  CYCLES,
  DODO_ENV,
  dodoErrorMessage,
} from './dodo.js';
import {
  initBilling,
  currentSubscription,
  getDodoCustomer,
  webhookSeen,
  recordWebhook,
  setPendingChange,
  LIVE_STATUSES,
} from './store.js';
import { syncSubscription, ensureCustomer } from './sync.js';

const router = express.Router();
const APP_URL = process.env.APP_URL || 'http://localhost:3000';

function publicSubscription(s) {
  if (!s) return null;
  return {
    plan: s.plan,
    cycle: s.cycle,
    status: s.status,
    next_billing_date: s.next_billing_date,
    cancel_at_next_billing_date: s.cancel_at_next_billing_date,
    // A payment still in progress (amount in minor units, e.g. paise), and the
    // plan change waiting on it, if we know which one.
    processing_payment: s.processing_amount != null
      ? { amount: Number(s.processing_amount), currency: s.processing_currency }
      : null,
    pending_change: s.pending_plan ? { plan: s.pending_plan, cycle: s.pending_cycle } : null,
  };
}

// Shared guards: billing configured + a valid { plan, cycle } body.
function needBilling(res) {
  if (billingConfigured()) return false;
  res.status(503).json({ error: 'Payments aren’t set up yet.' });
  return true;
}
function readPlan(req, res) {
  const plan = String(req.body?.plan || '');
  const cycle = String(req.body?.cycle || '');
  if (!PAID_PLANS.includes(plan) || !CYCLES.includes(cycle)) {
    res.status(400).json({ error: 'Choose a plan (pro or business) and a cycle (monthly or yearly).' });
    return null;
  }
  return { plan, cycle, productId: productFor(plan, cycle) };
}
// Dodo API failures become a clean 502; the detail goes to the server log.
function dodoFailed(res, err, what) {
  console.error(`[billing] ${what} failed:`, dodoErrorMessage(err));
  res.status(502).json({ error: `Couldn’t ${what} with our payment provider. Try again in a moment.` });
}

// GET /billing  -> everything the Billing page needs. Refreshes the current
// subscription from Dodo first, so the page is right even without webhooks.
router.get('/billing', requireAuth, async (req, res, next) => {
  try {
    await initBilling();
    let sub = await currentSubscription(req.user.id);
    if (sub && billingConfigured()) {
      try {
        sub = (await syncSubscription(sub.subscription_id))?.subscription || sub;
      } catch (err) {
        console.error('[billing] refresh failed:', dodoErrorMessage(err)); // show what we have
      }
    }
    const user = await findUserById(req.user.id);
    res.json({
      configured: billingConfigured(),
      mode: DODO_ENV,
      plan: user?.plan || 'free',
      subscription: publicSubscription(sub),
      has_billing_account: Boolean(await getDodoCustomer(req.user.id)),
    });
  } catch (err) {
    next(err);
  }
});

// POST /billing/checkout  { plan, cycle }  -> Dodo hosted checkout URL
router.post('/billing/checkout', requireAuth, async (req, res, next) => {
  try {
    if (needBilling(res)) return;
    const choice = readPlan(req, res);
    if (!choice) return;
    await initBilling();
    const sub = await currentSubscription(req.user.id);
    if (sub && LIVE_STATUSES.includes(sub.status)) {
      // One subscription per user: switching goes through /billing/change.
      return res.status(409).json({ error: 'You already have a subscription. Switch plans instead.' });
    }
    const user = await findUserById(req.user.id);
    let session;
    try {
      const customerId = await ensureCustomer(user);
      session = await dodo().checkoutSessions.create({
        product_cart: [{ product_id: choice.productId, quantity: 1 }],
        customer: { customer_id: customerId },
        metadata: { user_id: user.id, plan: choice.plan, cycle: choice.cycle },
        return_url: `${APP_URL}/app/?billing=return`, // Dodo appends subscription_id & status
        cancel_url: `${APP_URL}/app/?billing=cancelled`,
      });
    } catch (err) {
      return dodoFailed(res, err, 'start checkout');
    }
    if (!session.checkout_url) return dodoFailed(res, new Error('no checkout_url'), 'start checkout');
    res.json({ checkout_url: session.checkout_url });
  } catch (err) {
    next(err);
  }
});

// POST /billing/change  { plan, cycle }  -> switch plan and/or billing cycle.
// Prorated; if the charge fails, the change doesn't happen. The charge can stay
// "processing" for a while (Indian cards: up to ~48h); then the response says
// pending: true and the new plan applies once it settles.
router.post('/billing/change', requireAuth, async (req, res, next) => {
  try {
    if (needBilling(res)) return;
    const choice = readPlan(req, res);
    if (!choice) return;
    await initBilling();
    const saved = await currentSubscription(req.user.id);
    // Re-read from Dodo first, so a payment already in progress is seen.
    const sub = saved ? (await syncSubscription(saved.subscription_id))?.subscription || saved : null;
    if (!sub || sub.status !== 'active') {
      return res.status(400).json({ error: 'You need an active subscription to switch plans.' });
    }
    if (sub.product_id === choice.productId) {
      return res.status(400).json({ error: 'You’re already on that plan.' });
    }
    if (sub.processing_amount != null) {
      return res.status(409).json({
        pending: true,
        error: 'A payment on your subscription is still processing. You can switch plans once it completes.',
        subscription: publicSubscription(sub),
      });
    }
    let failure = null;
    try {
      // Sent ONCE (no automatic retries): a retried plan change after a slow or
      // failed response can hit "a pending plan change already exists", because
      // the first attempt may already have created the charge.
      await dodo().subscriptions.changePlan(sub.subscription_id, {
        product_id: choice.productId,
        quantity: 1,
        proration_billing_mode: 'prorated_immediately',
        on_payment_failure: 'prevent_change',
      }, { maxRetries: 0, timeout: 60_000 });
      await setPendingChange(sub.subscription_id, choice.plan, choice.cycle);
    } catch (err) {
      failure = err;
    }
    // Whatever Dodo answered, re-read the real state: an error can still mean
    // the change was accepted and its payment is processing.
    const synced = await syncSubscription(sub.subscription_id);
    const now = synced?.subscription;
    const applied = now?.plan === choice.plan && now?.cycle === choice.cycle;
    const pending = !applied && now?.processing_amount != null;
    if (failure && !applied && !pending) return dodoFailed(res, failure, 'change your plan');
    if (failure) console.warn('[billing] change-plan error, but Dodo shows it in progress:', dodoErrorMessage(failure));
    res.json({ plan: synced?.plan, pending, subscription: publicSubscription(now) });
  } catch (err) {
    next(err);
  }
});

// POST /billing/cancel and /billing/resume  -> set/clear cancel-at-period-end.
// You keep the paid plan until the period you've paid for ends.
for (const [path, cancel] of [['/billing/cancel', true], ['/billing/resume', false]]) {
  router.post(path, requireAuth, async (req, res, next) => {
    try {
      if (needBilling(res)) return;
      await initBilling();
      const sub = await currentSubscription(req.user.id);
      if (!sub || !LIVE_STATUSES.includes(sub.status)) {
        return res.status(400).json({ error: 'You don’t have an active subscription.' });
      }
      try {
        await dodo().subscriptions.update(sub.subscription_id, { cancel_at_next_billing_date: cancel });
      } catch (err) {
        return dodoFailed(res, err, cancel ? 'cancel your subscription' : 'resume your subscription');
      }
      const synced = await syncSubscription(sub.subscription_id);
      res.json({ plan: synced?.plan, subscription: publicSubscription(synced?.subscription) });
    } catch (err) {
      next(err);
    }
  });
}

// POST /billing/portal  -> link to Dodo's customer portal (cards, invoices)
router.post('/billing/portal', requireAuth, async (req, res, next) => {
  try {
    if (needBilling(res)) return;
    await initBilling();
    const customerId = await getDodoCustomer(req.user.id);
    if (!customerId) return res.status(400).json({ error: 'You don’t have a billing account yet. It’s created when you upgrade.' });
    try {
      const session = await dodo().customers.customerPortal.create(customerId, { return_url: `${APP_URL}/app/?billing=portal` });
      res.json({ link: session.link });
    } catch (err) {
      dodoFailed(res, err, 'open the billing portal');
    }
  } catch (err) {
    next(err);
  }
});

// POST /billing/sync  { subscription_id }  -> right after checkout returns, so
// the plan updates even if the webhook hasn't arrived (or can't, locally).
router.post('/billing/sync', requireAuth, async (req, res, next) => {
  try {
    if (needBilling(res)) return;
    const id = String(req.body?.subscription_id || '');
    if (!/^sub_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Missing subscription.' });
    let synced;
    try {
      synced = await syncSubscription(id);
    } catch (err) {
      return dodoFailed(res, err, 'check your subscription');
    }
    // Only tell you about your own subscription.
    if (!synced || synced.userId !== req.user.id) return res.status(404).json({ error: 'Subscription not found.' });
    res.json({ plan: synced.plan, subscription: publicSubscription(synced.subscription) });
  } catch (err) {
    next(err);
  }
});

// POST /webhooks/dodo  -> Dodo's signed events. Mounted in server.js BEFORE the
// JSON parser, because the signature covers the exact raw bytes.
export async function dodoWebhook(req, res) {
  if (!webhooksConfigured()) return res.status(503).json({ error: 'Webhooks are not configured.' });
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const headers = {
    'webhook-id': req.get('webhook-id') || '',
    'webhook-signature': req.get('webhook-signature') || '',
    'webhook-timestamp': req.get('webhook-timestamp') || '',
  };
  let event;
  try {
    event = dodo().webhooks.unwrap(raw, { headers }); // throws unless signed by Dodo, within 5 minutes
  } catch {
    return res.status(401).json({ error: 'Invalid webhook signature.' });
  }
  try {
    await initBilling();
    const id = headers['webhook-id'];
    if (await webhookSeen(id)) return res.json({ received: true, duplicate: true });
    const subId = event?.data?.subscription_id;
    if (String(event?.type || '').startsWith('subscription.') && subId) {
      await syncSubscription(subId); // re-read from Dodo; the body is only a hint
    }
    await recordWebhook(id, String(event?.type || '')); // only after success, so retries re-run failures
    res.json({ received: true });
  } catch (err) {
    console.error('[billing] webhook processing failed:', dodoErrorMessage(err));
    res.status(500).json({ error: 'Webhook processing failed.' }); // Dodo will retry
  }
}

export default router;
