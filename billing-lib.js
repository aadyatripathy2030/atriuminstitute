// Usage-based AI billing ledger — pure, DB-free, unit-testable.
//
// Pricing rule (shown on the pricing card, the upgrade modal and Stripe
// Checkout): every Pro subscription includes INCLUDED_USD of AI use per
// calendar month (UTC). Use beyond that is billed at what it cost us, up to
// OVERAGE_CAP_USD extra per month. At the cap, AI features pause until the
// next month, so nobody gets a surprise bill. During a free trial nothing
// beyond the included amount is billed: AI features pause at INCLUDED_USD.
//
// Amounts are kept in MICRO-DOLLARS (integers, no float drift). At billing
// time whole cents are flushed onto a Stripe invoice and the sub-cent
// remainder carries forward, so every cent is billed exactly once.
//
// Units: $1 = 1,000,000 micro-dollars = 100 cents, so 1 cent = 10,000 micros.
var MICROS_PER_CENT = 10000;
var MICROS_PER_USD = 1000000;
var INCLUDED_USD = 4;
var OVERAGE_CAP_USD = 20;

function monthKey(now) {
  return (now instanceof Date ? now : new Date()).toISOString().slice(0, 7);
}

function int(v) { return (Number.isFinite(v) && v > 0) ? Math.floor(v) : 0; }

function normalize(l) {
  l = l && typeof l === 'object' ? l : {};
  return {
    month: typeof l.month === 'string' ? l.month : null,
    monthMicros: int(l.monthMicros),        // all billable-feature use this month
    unbilledMicros: int(l.unbilledMicros),  // overage owed, not yet invoiced
    billedMicros: int(l.billedMicros),      // overage invoiced, all time
  };
}

// Start a new month's count if the calendar month changed. Unbilled overage
// from earlier months is kept until it's invoiced.
function roll(l, now) {
  var s = normalize(l);
  var k = monthKey(now);
  if (s.month !== k) { s.month = k; s.monthMicros = 0; }
  return s;
}

// Add one call's cost. Only the part above the monthly allowance becomes
// owed, and only when `billable` (an active, paid subscription; a trial is
// never billed).
function accrue(l, costUsd, opts) {
  opts = opts || {};
  var s = roll(l, opts.now);
  var micros = (Number.isFinite(costUsd) && costUsd > 0) ? Math.round(costUsd * MICROS_PER_USD) : 0;
  var inc = INCLUDED_USD * MICROS_PER_USD;
  var before = s.monthMicros;
  var after = before + micros;
  s.monthMicros = after;
  if (opts.billable) {
    s.unbilledMicros += Math.max(0, after - inc) - Math.max(0, before - inc);
  }
  return s;
}

// Where a subscriber stands this month, and whether AI features should pause.
// `trialing` users stop at the included amount; paying users stop once the
// overage reaches the cap.
function allowance(l, opts) {
  opts = opts || {};
  var s = roll(l, opts.now);
  var used = s.monthMicros / MICROS_PER_USD;
  var over = Math.max(0, used - INCLUDED_USD);
  var limit = opts.trialing ? INCLUDED_USD : INCLUDED_USD + OVERAGE_CAP_USD;
  return {
    usedUsd: used,
    includedUsd: INCLUDED_USD,
    overageUsd: opts.trialing ? 0 : over,
    overageCapUsd: OVERAGE_CAP_USD,
    limitUsd: limit,
    blocked: used >= limit,
  };
}

// Compute whole cents to bill now; carry the sub-cent remainder forward.
// Returns { cents, ledger }. The caller persists `ledger` only AFTER the
// charge succeeds, so a failed Stripe call never loses the balance.
function flush(l) {
  var s = normalize(l);
  var cents = Math.floor(s.unbilledMicros / MICROS_PER_CENT);
  var billed = cents * MICROS_PER_CENT;
  s.unbilledMicros -= billed;
  s.billedMicros += billed;
  return { cents: cents, ledger: s };
}

// Dollar figures for display/inspection (not used for the charge itself).
function unbilledUsd(l) { return normalize(l).unbilledMicros / MICROS_PER_USD; }
function billedUsd(l) { return normalize(l).billedMicros / MICROS_PER_USD; }

module.exports = {
  MICROS_PER_CENT, INCLUDED_USD, OVERAGE_CAP_USD,
  monthKey, normalize, roll, accrue, allowance, flush, unbilledUsd, billedUsd,
};
