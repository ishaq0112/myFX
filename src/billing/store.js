// BILLING PERSISTENCE  (in Neon)
// ------------------------------------------------------------------
//   users.dodo_customer_id — the user's Dodo customer (created at first checkout)
//   subscriptions          — our copy of each Dodo subscription's state, always
//                            refreshed from Dodo's API (never trusted from a
//                            webhook body), so out-of-order events can't corrupt it
//   webhook_events         — processed webhook ids, so Dodo's retries are no-ops
//
// users.plan (what quotas read) is DERIVED from subscriptions by recomputePlan().

import { sql, hasDb } from '../db.js';
import { initAuth } from '../auth/store.js';

// Statuses that keep the paid plan. past_due is Dodo's retry window after a
// failed renewal; on_hold / paused / cancelled / failed / expired drop to Free.
export const PAID_STATUSES = ['active', 'past_due'];
// Statuses where the subscription still exists and should be fixed or resumed
// rather than replaced by a second checkout.
export const LIVE_STATUSES = ['active', 'past_due', 'on_hold', 'paused'];

let initDone = null;
export function initBilling() {
  if (initDone) return initDone;
  initDone = (async () => {
    if (!hasDb) return;
    await initAuth(); // subscriptions references users(id)
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS dodo_customer_id TEXT`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS users_dodo_customer_key ON users (dodo_customer_id) WHERE dodo_customer_id IS NOT NULL`;
    await sql`
      CREATE TABLE IF NOT EXISTS subscriptions (
        subscription_id             TEXT PRIMARY KEY,
        user_id                     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product_id                  TEXT NOT NULL,
        plan                        TEXT,
        cycle                       TEXT,
        status                      TEXT NOT NULL,
        next_billing_date           TIMESTAMPTZ,
        cancel_at_next_billing_date BOOLEAN NOT NULL DEFAULT false,
        created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
    await sql`CREATE INDEX IF NOT EXISTS subscriptions_user_id_idx ON subscriptions (user_id)`;
    // A payment still in progress on the subscription (e.g. a plan-change charge
    // on an Indian card, which can take up to ~48h), read from Dodo on each sync;
    // and the plan change we asked for that is waiting on it.
    await sql`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS processing_amount BIGINT`;
    await sql`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS processing_currency TEXT`;
    await sql`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pending_plan TEXT`;
    await sql`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pending_cycle TEXT`;
    await sql`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS pending_since TIMESTAMPTZ`;
    await sql`
      CREATE TABLE IF NOT EXISTS webhook_events (
        webhook_id  TEXT PRIMARY KEY,
        type        TEXT,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
  })();
  return initDone;
}

// --- Dodo customer link ---

/** Store the user's Dodo customer id unless one is already set; returns the id
 *  in effect (so two simultaneous first checkouts agree on one customer). */
export async function setDodoCustomer(userId, customerId) {
  await sql`UPDATE users SET dodo_customer_id = ${customerId} WHERE id = ${userId} AND dodo_customer_id IS NULL`;
  const rows = await sql`SELECT dodo_customer_id FROM users WHERE id = ${userId}`;
  return rows[0]?.dodo_customer_id || null;
}

export async function findUserIdByDodoCustomer(customerId) {
  const rows = await sql`SELECT id FROM users WHERE dodo_customer_id = ${customerId}`;
  return rows[0]?.id || null;
}

export async function getDodoCustomer(userId) {
  const rows = await sql`SELECT dodo_customer_id FROM users WHERE id = ${userId}`;
  return rows[0]?.dodo_customer_id || null;
}

// --- subscriptions ---

/** Save Dodo's view of a subscription. The pending plan change we recorded is
 *  cleared once it's settled: the subscription is on the requested product, or
 *  no payment is processing any more (it completed or failed). A short grace
 *  period covers Dodo not having listed the new payment yet. Returns the row. */
export async function upsertSubscription(s) {
  const rows = await sql`
    INSERT INTO subscriptions (subscription_id, user_id, product_id, plan, cycle, status, next_billing_date,
                               cancel_at_next_billing_date, processing_amount, processing_currency)
    VALUES (${s.subscription_id}, ${s.user_id}, ${s.product_id}, ${s.plan}, ${s.cycle}, ${s.status},
            ${s.next_billing_date}, ${s.cancel_at_next_billing_date}, ${s.processing_amount}, ${s.processing_currency})
    ON CONFLICT (subscription_id) DO UPDATE SET
      user_id = EXCLUDED.user_id, product_id = EXCLUDED.product_id, plan = EXCLUDED.plan,
      cycle = EXCLUDED.cycle, status = EXCLUDED.status, next_billing_date = EXCLUDED.next_billing_date,
      cancel_at_next_billing_date = EXCLUDED.cancel_at_next_billing_date,
      processing_amount = EXCLUDED.processing_amount, processing_currency = EXCLUDED.processing_currency,
      updated_at = now()
    RETURNING *`;
  await sql`
    UPDATE subscriptions SET pending_plan = NULL, pending_cycle = NULL, pending_since = NULL
    WHERE subscription_id = ${s.subscription_id} AND pending_since IS NOT NULL
      AND ((plan = pending_plan AND cycle = pending_cycle)
           OR (processing_amount IS NULL AND pending_since < now() - interval '2 minutes'))`;
  const fresh = await sql`SELECT * FROM subscriptions WHERE subscription_id = ${s.subscription_id}`;
  return fresh[0] || rows[0];
}

/** Remember the plan change we just asked Dodo for, until its payment settles. */
export async function setPendingChange(subscriptionId, plan, cycle) {
  await sql`
    UPDATE subscriptions SET pending_plan = ${plan}, pending_cycle = ${cycle}, pending_since = now()
    WHERE subscription_id = ${subscriptionId}`;
}

/** The subscription to show/act on: a live one first (best plan), else the newest. */
export async function currentSubscription(userId) {
  const rows = await sql`
    SELECT subscription_id, product_id, plan, cycle, status, next_billing_date, cancel_at_next_billing_date,
           processing_amount, processing_currency, pending_plan, pending_cycle
    FROM subscriptions WHERE user_id = ${userId}
    ORDER BY (status = ANY(${LIVE_STATUSES}::text[])) DESC,
             (plan = 'business') DESC,
             updated_at DESC
    LIMIT 1`;
  return rows[0] || null;
}

/** Every subscription that could still bill the user (for account deletion). */
export async function billableSubscriptions(userId) {
  return sql`
    SELECT subscription_id FROM subscriptions
    WHERE user_id = ${userId} AND status IN ('active', 'past_due', 'on_hold', 'paused', 'pending')`;
}

/** Set users.plan from the user's subscriptions. Enterprise (set by hand) is
 *  never touched. Returns the plan now in effect. */
export async function recomputePlan(userId) {
  const rows = await sql`
    SELECT plan FROM subscriptions
    WHERE user_id = ${userId} AND status = ANY(${PAID_STATUSES}::text[]) AND plan IN ('pro', 'business')
    ORDER BY (plan = 'business') DESC
    LIMIT 1`;
  const plan = rows[0]?.plan || 'free';
  const updated = await sql`
    UPDATE users SET plan = ${plan} WHERE id = ${userId} AND plan <> 'enterprise' RETURNING plan`;
  if (updated[0]) return updated[0].plan;
  const cur = await sql`SELECT plan FROM users WHERE id = ${userId}`;
  return cur[0]?.plan || 'free';
}

// --- webhook de-duplication ---

export async function webhookSeen(webhookId) {
  const rows = await sql`SELECT 1 FROM webhook_events WHERE webhook_id = ${webhookId}`;
  return rows.length > 0;
}

/** Record a webhook as processed. Call only after processing succeeded, so a
 *  failure leaves it unrecorded and Dodo's retry runs it again. */
export async function recordWebhook(webhookId, type) {
  await sql`INSERT INTO webhook_events (webhook_id, type) VALUES (${webhookId}, ${type}) ON CONFLICT DO NOTHING`;
}
