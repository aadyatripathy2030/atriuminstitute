// Thin wrapper around the Stripe SDK so server.js doesn't have to know
// SDK details. Holds the price-id lookup, builds Checkout Sessions with
// trials, and exposes a webhook constructor that validates signatures.
//
// Env vars consumed:
//   STRIPE_SECRET_KEY        sk_test_… or sk_live_…  (required to do anything)
//   STRIPE_PRICE_ID_MONTHLY  price_…  (required for the monthly plan)
//   STRIPE_PRICE_ID_YEARLY   price_…  (required for the yearly plan)
//   STRIPE_WEBHOOK_SECRET    whsec_…  (required to receive webhooks)
//   SITE_URL                 e.g. https://atriuminstitute.com (used as
//                            success/cancel URL roots; falls back to
//                            atriuminstitute.onrender.com)

const SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const PRICE_MONTHLY = process.env.STRIPE_PRICE_ID_MONTHLY || '';
const PRICE_YEARLY  = process.env.STRIPE_PRICE_ID_YEARLY  || '';
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const SITE_URL = (process.env.SITE_URL || 'https://atriuminstitute.onrender.com').replace(/\/$/, '');

// Kill switch. When PAYWALL_DISABLED is unset or anything other than the
// literal string "0", the paywall is OFF: isConfigured() returns false,
// every code path that asked "is Stripe live?" sees No, /api/claude does
// not gate, /api/stripe/checkout returns 503. The Stripe code stays in
// place so flipping this back to "0" re-enables everything.
const PAYWALL_DISABLED = (process.env.PAYWALL_DISABLED || '1') !== '0';

// Stripe Tax: on unless STRIPE_AUTOMATIC_TAX=0. Needs Stripe Tax set up in
// the Dashboard (at least a head office address, or Checkout refuses to
// open). Tax is only collected where a registration has been added.
const AUTOMATIC_TAX = (process.env.STRIPE_AUTOMATIC_TAX || '1') !== '0';

const TRIAL_DAYS = 14;

// Launch offer: anyone who starts Pro before New Year's (midnight US Eastern,
// Jan 1 2027) gets a free month instead of the 14-day trial.
const LAUNCH_OFFER_ENDS = Date.parse('2027-01-01T05:00:00Z');
const LAUNCH_OFFER_DAYS = 30;

// Trial length for a checkout. A referral perk can make it longer; the
// launch offer applies until New Year's; one trial per account, so someone
// who has subscribed before gets no trial (0).
function trialDaysFor(user, perkDays, now) {
  if (user && user.stripe_subscription_id) return 0;
  const t = (now instanceof Date ? now : new Date()).getTime();
  let days = t < LAUNCH_OFFER_ENDS ? LAUNCH_OFFER_DAYS : TRIAL_DAYS;
  if (Number.isFinite(perkDays) && perkDays > days) days = Math.floor(perkDays);
  return days;
}

let stripe = null;
try {
  // Lazy require so the rest of the app still boots if `stripe` isn't
  // installed yet (e.g. running tests locally without `npm install`).
  if (SECRET_KEY) stripe = require('stripe')(SECRET_KEY, { apiVersion: '2024-12-18.acacia' });
} catch (e) {
  console.warn('Stripe SDK not loaded:', e.message);
}

function isConfigured() {
  if (PAYWALL_DISABLED) return false;
  return !!(stripe && PRICE_MONTHLY && PRICE_YEARLY);
}

function priceFor(plan) {
  if (plan === 'yearly') return PRICE_YEARLY;
  return PRICE_MONTHLY;
}

// Map of statuses we treat as "paying / has access"
const ACTIVE_STATUSES = new Set(['active', 'trialing']);
function isActiveStatus(s) { return s && ACTIVE_STATUSES.has(s); }

// Make sure the user has a Stripe Customer attached. If not, create one
// and persist it via the provided db callback.
async function ensureCustomer(user, db) {
  if (!isConfigured()) throw new Error('Stripe is not configured on the server.');
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create({
    email: user.email,
    metadata: { atrium_user_id: user.id },
  });
  await db.setStripeCustomerId(user.id, customer.id);
  return customer.id;
}

async function createCheckoutSession(user, db, plan, opts) {
  if (!isConfigured()) throw new Error('Stripe is not configured.');
  opts = opts || {};
  const priceId = priceFor(plan);
  if (!priceId) throw new Error('Unknown plan: ' + plan);
  const customer = await ensureCustomer(user, db);
  // Referral perks extend the trial (one free month = 30 days). The referral
  // metadata rides on the subscription so the webhook can mark perks redeemed.
  const trialDays = Number.isFinite(opts.trialDays) ? Math.max(0, Math.floor(opts.trialDays)) : trialDaysFor(user, 0);
  const subMeta = { atrium_user_id: user.id, plan };
  if (opts.referralMeta && trialDays > 0) {
    if (opts.referralMeta.signupApplied) subMeta.atrium_ref_signup = '1';
    if (opts.referralMeta.rewardMonthsApplied > 0) subMeta.atrium_ref_reward_months = String(opts.referralMeta.rewardMonthsApplied);
  }
  const subscriptionData = { metadata: subMeta };
  if (trialDays > 0) subscriptionData.trial_period_days = trialDays;
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price: priceId, quantity: 1 }],
    subscription_data: subscriptionData,
    // Tax depends on where the customer lives, so Checkout asks for a billing
    // address and saves it on the customer for later invoices.
    automatic_tax: { enabled: AUTOMATIC_TAX },
    billing_address_collection: AUTOMATIC_TAX ? 'required' : 'auto',
    customer_update: AUTOMATIC_TAX ? { address: 'auto', name: 'auto' } : undefined,
    // A card is collected up front (Stripe's default, 'always'); Checkout
    // shows the date the first charge happens. The AI usage rule is shown
    // above the Subscribe button.
    custom_text: {
      submit: { message: 'Includes $4 of AI use each month. AI use beyond that is billed at cost the next month, up to $20 extra a month; at that limit AI features pause until the next month. Cancel anytime from Account, Billing.' },
    },
    allow_promotion_codes: true,
    success_url: `${SITE_URL}/?upgrade=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE_URL}/pricing?upgrade=cancelled`,
    client_reference_id: user.id,
    metadata: { atrium_user_id: user.id, plan },
  });
  return session.url;
}

// Cancel a user's active Stripe subscription immediately. Used by the
// self-serve account-delete flow so a deleted account doesn't keep
// getting charged. Safe to call when there's no subscription on file
// or when Stripe isn't configured -- both paths return false.
async function cancelSubscriptionForUser(user) {
  if (!isConfigured() || !stripe) return false;
  if (!user || !user.stripe_subscription_id) return false;
  try {
    await stripe.subscriptions.cancel(user.stripe_subscription_id);
    return true;
  } catch (e) {
    // Already-cancelled / unknown / 4xx Stripe errors are not fatal
    // for the account-delete flow. Log and carry on.
    console.warn('Stripe subscription cancel failed:', e.message);
    return false;
  }
}

async function createPortalSession(user, db) {
  if (!isConfigured()) throw new Error('Stripe is not configured.');
  const customer = await ensureCustomer(user, db);
  const portal = await stripe.billingPortal.sessions.create({
    customer,
    return_url: `${SITE_URL}/?from=portal`,
  });
  return portal.url;
}

// Add a one-off usage charge (in whole cents) onto a specific draft invoice —
// used to bill accumulated AI cost on top of the subscription line item. Called
// from the invoice.created webhook while the invoice is still a draft. No-op
// when Stripe isn't configured.
async function addUsageInvoiceItem(customerId, invoiceId, amountCents, description) {
  if (!isConfigured() || !stripe) return false;
  if (!customerId || !(amountCents > 0)) return false;
  await stripe.invoiceItems.create({
    customer: customerId,
    invoice: invoiceId,
    amount: Math.round(amountCents),
    currency: 'usd',
    description: description || 'AI usage this period',
  });
  return true;
}

// Bill overage right away on its own invoice (used at the start of a new
// month, so yearly subscribers are billed monthly too). The pending item is
// pulled onto a new invoice that Stripe charges to the card on file.
async function chargeUsageNow(customerId, amountCents, description) {
  if (!isConfigured() || !stripe) return false;
  if (!customerId || !(amountCents > 0)) return false;
  const desc = description || 'AI usage beyond the included $4';
  await stripe.invoiceItems.create({ customer: customerId, amount: Math.round(amountCents), currency: 'usd', description: desc });
  const inv = await stripe.invoices.create({
    customer: customerId,
    collection_method: 'charge_automatically',
    pending_invoice_items_behavior: 'include',
    auto_advance: true,
    description: desc,
    automatic_tax: { enabled: AUTOMATIC_TAX },
  });
  await stripe.invoices.finalizeInvoice(inv.id);
  return true;
}

function constructWebhookEvent(rawBody, signatureHeader) {
  if (!stripe) throw new Error('Stripe SDK not loaded');
  if (!WEBHOOK_SECRET) throw new Error('STRIPE_WEBHOOK_SECRET not set');
  return stripe.webhooks.constructEvent(rawBody, signatureHeader, WEBHOOK_SECRET);
}

// Translate a Stripe subscription object into the rows we want in our DB.
function subscriptionRow(sub) {
  const periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null;
  return {
    stripe_subscription_id: sub.id,
    subscription_status: sub.status,
    current_period_end: periodEnd,
    plan: planFromSubscription(sub),
  };
}

function planFromSubscription(sub) {
  if (!sub.items || !sub.items.data || !sub.items.data[0]) return null;
  const pid = sub.items.data[0].price && sub.items.data[0].price.id;
  if (pid === PRICE_YEARLY) return 'yearly';
  if (pid === PRICE_MONTHLY) return 'monthly';
  return null;
}

module.exports = {
  isConfigured,
  isActiveStatus,
  createCheckoutSession,
  createPortalSession,
  cancelSubscriptionForUser,
  addUsageInvoiceItem,
  chargeUsageNow,
  trialDaysFor,
  LAUNCH_OFFER_ENDS,
  constructWebhookEvent,
  subscriptionRow,
  priceFor,
  TRIAL_DAYS,
  // exposed for tests
  _planFromSubscription: planFromSubscription,
};
