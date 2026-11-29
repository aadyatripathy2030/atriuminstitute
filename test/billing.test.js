// Pro billing rules: $4 of AI included per month, overage capped at $20,
// trials never billed, 14-day trial / launch month / one trial per account.
const test = require('node:test');
const assert = require('node:assert');
const billing = require('../billing-lib');
const stripeLib = require('../stripe-lib');

const NOV = new Date('2026-11-15T12:00:00Z');
const DEC = new Date('2026-12-02T12:00:00Z');

test('use within the included $4 is never owed', () => {
  let l = null;
  for (let i = 0; i < 39; i++) l = billing.accrue(l, 0.10, { billable: true, now: NOV });
  assert.strictEqual(billing.unbilledUsd(l), 0);
  assert.ok(Math.abs(l.monthMicros / 1e6 - 3.9) < 1e-9);
});

test('only the part above $4 is owed, and only when billable', () => {
  let l = billing.accrue(null, 3.5, { billable: true, now: NOV });
  l = billing.accrue(l, 1.25, { billable: true, now: NOV });
  assert.strictEqual(billing.unbilledUsd(l), 0.75);
  const trial = billing.accrue(billing.accrue(null, 3.5, { now: NOV }), 1.25, { billable: false, now: NOV });
  assert.strictEqual(billing.unbilledUsd(trial), 0);
});

test('a new month resets the allowance but keeps unbilled overage', () => {
  let l = billing.accrue(null, 6, { billable: true, now: NOV });
  assert.strictEqual(billing.unbilledUsd(l), 2);
  l = billing.accrue(l, 1, { billable: true, now: DEC });
  assert.strictEqual(l.month, '2026-12');
  assert.strictEqual(l.monthMicros, 1000000);
  assert.strictEqual(billing.unbilledUsd(l), 2);
});

test('allowance pauses trials at $4 and paid plans at $24', () => {
  const at5 = billing.accrue(null, 5, { now: NOV });
  assert.strictEqual(billing.allowance(at5, { trialing: true, now: NOV }).blocked, true);
  assert.strictEqual(billing.allowance(at5, { trialing: false, now: NOV }).blocked, false);
  const at24 = billing.accrue(null, 24, { now: NOV });
  assert.strictEqual(billing.allowance(at24, { now: NOV }).blocked, true);
  // Last month's heavy use doesn't block this month.
  assert.strictEqual(billing.allowance(at24, { now: DEC }).blocked, false);
});

test('flush bills whole cents and carries the remainder', () => {
  const l = billing.accrue(null, 4.123456, { billable: true, now: NOV });
  const { cents, ledger } = billing.flush(l);
  assert.strictEqual(cents, 12);
  assert.strictEqual(ledger.unbilledMicros, 3456);
  assert.strictEqual(ledger.billedMicros, 120000);
  assert.strictEqual(ledger.month, '2026-11');
});

test('trial length: launch month before New Year, 14 days after, none on re-subscribe', () => {
  assert.strictEqual(stripeLib.trialDaysFor({}, 0, new Date('2026-12-31T23:00:00Z')), 30);
  assert.strictEqual(stripeLib.trialDaysFor({}, 0, new Date('2027-01-02T00:00:00Z')), 14);
  assert.strictEqual(stripeLib.trialDaysFor({}, 60, new Date('2027-02-01T00:00:00Z')), 60);
  assert.strictEqual(stripeLib.trialDaysFor({ stripe_subscription_id: 'sub_1' }, 60, NOV), 0);
});
