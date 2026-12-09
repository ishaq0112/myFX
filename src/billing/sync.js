// BILLING SYNC — Dodo is the source of truth; this copies its state to ours.
// ------------------------------------------------------------------
// Every path that learns "something changed" (a webhook, the return from
// checkout, a plan change we made) calls syncSubscription(id), which re-reads
// the subscription from Dodo's API. So webhook bodies are only a hint, and
// events arriving out of order or twice can't leave us with stale state.

import { dodo, planForProduct } from './dodo.js';
import {
  initBilling,
  findUserIdByDodoCustomer,
  getDodoCustomer,
  setDodoCustomer,
  upsertSubscription,
  recomputePlan,
  billableSubscriptions,
} from './store.js';
import { findUserById } from '../auth/store.js';

/** Re-read a subscription from Dodo and apply it. Returns { userId, plan,
 *  subscription } or null if it doesn't belong to any of our users. */
export async function syncSubscription(subscriptionId) {
  await initBilling();
  const sub = await dodo().subscriptions.retrieve(subscriptionId);

  // Map to a user: by the Dodo customer we created for them, else by the
  // user_id we put in checkout metadata (server-set, so trustworthy).
  let userId = sub.customer?.customer_id ? await findUserIdByDodoCustomer(sub.customer.customer_id) : null;
  if (!userId && sub.metadata?.user_id) {
    const u = await findUserById(String(sub.metadata.user_id));
    if (u) {
      userId = u.id;
      if (sub.customer?.customer_id) await setDodoCustomer(u.id, sub.customer.customer_id);
    }
  }
  if (!userId) {
    console.warn(`[billing] subscription ${subscriptionId} matches no user; ignored`);
    return null;
  }

  // A payment still in progress (e.g. a plan-change charge on an Indian card,
  // which can take up to ~48h to settle). Dodo won't accept another plan change
  // until it completes, so the Billing page shows it.
  const processing = await processingPayment(sub.subscription_id);

  const mapped = planForProduct(sub.product_id); // null = not one of our products
  const row = await upsertSubscription({
    subscription_id: sub.subscription_id,
    user_id: userId,
    product_id: sub.product_id,
    plan: mapped?.plan || null,
    cycle: mapped?.cycle || null,
    status: sub.status,
    next_billing_date: sub.next_billing_date || null,
    cancel_at_next_billing_date: Boolean(sub.cancel_at_next_billing_date),
    processing_amount: processing?.total_amount ?? null,
    processing_currency: processing?.currency ?? null,
  });
  const plan = await recomputePlan(userId);
  return { userId, plan, subscription: row };
}

/** The newest payment on a subscription that is still processing, or null. */
async function processingPayment(subscriptionId) {
  const page = await dodo().payments.list({ subscription_id: subscriptionId, status: 'processing', page_size: 1 });
  return page.items?.[0] || null;
}

/** The user's Dodo customer id, creating the customer on first use. */
export async function ensureCustomer(user) {
  await initBilling();
  const existing = await getDodoCustomer(user.id);
  if (existing) return existing;
  const name = (user.name && user.name.trim()) || user.email.split('@')[0];
  const customer = await dodo().customers.create({ email: user.email, name, metadata: { user_id: user.id } });
  return setDodoCustomer(user.id, customer.customer_id);
}

/** Cancel (immediately) every subscription that could still bill the user. Used
 *  before deleting an account, so nobody keeps being charged afterwards. Throws
 *  if Dodo can't be reached, so the caller can refuse to delete. */
export async function cancelAllSubscriptions(userId) {
  await initBilling();
  const subs = await billableSubscriptions(userId);
  for (const { subscription_id } of subs) {
    await dodo().subscriptions.update(subscription_id, { status: 'cancelled', cancel_reason: 'cancelled_by_customer' });
  }
  return subs.length;
}
