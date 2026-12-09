// DODO PAYMENTS CLIENT + PLAN <-> PRODUCT MAPPING
// ------------------------------------------------------------------
// Dodo is the Merchant of Record: customers pay on Dodo's hosted checkout, and
// Dodo handles cards, tax and invoices. We never see card details.
//
// Config (from .env):
//   DODO_PAYMENTS_API_KEY        test keys start with dodo_test_
//   DODO_PAYMENTS_WEBHOOK_KEY    the endpoint's signing secret (whsec_...)
//   DODO_PAYMENTS_ENVIRONMENT    test_mode (default) or live_mode
//   DODO_PRODUCT_PRO_MONTHLY, DODO_PRODUCT_PRO_YEARLY,
//   DODO_PRODUCT_BUSINESS_MONTHLY, DODO_PRODUCT_BUSINESS_YEARLY
//                                product ids (pdt_...) from the Dodo dashboard
//
// We default to TEST mode: real charges only happen if live_mode is set
// explicitly (with a live key).

import DodoPayments from 'dodopayments';

const API_KEY = process.env.DODO_PAYMENTS_API_KEY;
const WEBHOOK_KEY = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
export const DODO_ENV = process.env.DODO_PAYMENTS_ENVIRONMENT === 'live_mode' ? 'live_mode' : 'test_mode';

// plan -> cycle -> Dodo product id
const PRODUCTS = {
  pro: { monthly: process.env.DODO_PRODUCT_PRO_MONTHLY, yearly: process.env.DODO_PRODUCT_PRO_YEARLY },
  business: { monthly: process.env.DODO_PRODUCT_BUSINESS_MONTHLY, yearly: process.env.DODO_PRODUCT_BUSINESS_YEARLY },
};
export const PAID_PLANS = Object.keys(PRODUCTS);
export const CYCLES = ['monthly', 'yearly'];

/** Product env vars that aren't set (so startup can say what's missing). */
export function missingProducts() {
  const out = [];
  for (const [plan, cycles] of Object.entries(PRODUCTS)) {
    for (const [cycle, id] of Object.entries(cycles)) {
      if (!id) out.push(`DODO_PRODUCT_${plan.toUpperCase()}_${cycle.toUpperCase()}`);
    }
  }
  return out;
}

export function billingConfigured() {
  return Boolean(API_KEY) && missingProducts().length === 0;
}

export function webhooksConfigured() {
  return Boolean(API_KEY && WEBHOOK_KEY);
}

let client = null;
export function dodo() {
  if (!API_KEY) throw new Error('Dodo Payments is not configured (set DODO_PAYMENTS_API_KEY).');
  return (client ??= new DodoPayments({ bearerToken: API_KEY, webhookKey: WEBHOOK_KEY || null, environment: DODO_ENV }));
}

/** The Dodo product id for a plan + cycle, or null. */
export function productFor(plan, cycle) {
  return PRODUCTS[plan]?.[cycle] || null;
}

/** Which plan + cycle a Dodo product id sells, or null if it isn't one of ours. */
export function planForProduct(productId) {
  for (const [plan, cycles] of Object.entries(PRODUCTS)) {
    for (const [cycle, id] of Object.entries(cycles)) {
      if (id && id === productId) return { plan, cycle };
    }
  }
  return null;
}

/** A short, user-safe message from a Dodo SDK error (full detail goes to the log). */
export function dodoErrorMessage(err) {
  const msg = err?.error?.message || err?.message || 'Unknown error';
  return String(msg).slice(0, 200);
}
