'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../src/store');

const LISTING = {
  id: 'evt_test',
  eventName: 'Test Event',
  venue: 'Test Arena',
  eventDate: '2099-01-01T00:00:00-00:00',
  section: 'A',
  row: '1',
  priceCents: 10000,
  totalQty: 3,
};

function freshStore(ttlMs) {
  const store = createStore({ ttlMs: ttlMs || 60_000 });
  store.seedListings([LISTING]);
  return store;
}

test('creating a session holds inventory and starts active', () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 2, surface: 'web' });
  assert.equal(session.status, 'active');
  assert.equal(session.currentPriceCents, 10000);
  const listing = store.getListing('evt_test');
  assert.equal(listing.heldQty, 2);
});

test('resuming from a second surface reconciles a price change and requires acknowledgement', () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });

  store.adminChangePrice('evt_test', 15000);

  // Resume from mobile: this is the "discover on mobile / finish on desktop"
  // (or vice versa) scenario the brief describes.
  const resumed = store.resumeSession(session.id, 'mobile');
  assert.equal(resumed.session.status, 'price_changed');
  assert.equal(resumed.session.currentPriceCents, 15000);
  assert.equal(resumed.session.acknowledgedPrice, false);

  // Completing before acknowledging must be rejected.
  return store.completeSession(session.id, { version: resumed.session.version, surface: 'mobile' }).then((blocked) => {
    assert.equal(blocked.error, 'price_ack_required');

    const ack = store.acknowledgePrice(session.id, 'mobile');
    assert.equal(ack.session.status, 'active');
    assert.equal(ack.session.acknowledgedPrice, true);

    return store.completeSession(session.id, { version: ack.session.version, surface: 'mobile' }).then((done) => {
      assert.equal(done.session.status, 'completed');
      assert.equal(done.order.pricePaidCents, 15000);
    });
  });
});

test('sold-out inventory blocks completion and releases the hold', () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });
  store.adminSellOut('evt_test');

  const resumed = store.resumeSession(session.id, 'web');
  assert.equal(resumed.session.status, 'inventory_unavailable');

  const listing = store.getListing('evt_test');
  assert.equal(listing.heldQty, 0, 'hold should be released once inventory is gone');

  return store.completeSession(session.id, { surface: 'web' }).then((result) => {
    assert.equal(result.error, 'inventory_unavailable');
  });
});

test('a session past its TTL is treated as expired and cannot be completed', () => {
  const store = freshStore(20); // 20ms TTL
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });

  return new Promise((resolve) => setTimeout(resolve, 40)).then(() => {
    const resumed = store.resumeSession(session.id, 'web');
    assert.equal(resumed.session.status, 'expired');
    return store.completeSession(session.id, { surface: 'web' }).then((result) => {
      assert.equal(result.error, 'expired');
    });
  });
});

test('two devices completing the same session concurrently produce exactly one order', async () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });

  const [a, b] = await Promise.all([
    store.completeSession(session.id, { version: session.version, surface: 'web' }),
    store.completeSession(session.id, { version: session.version, surface: 'mobile' }),
  ]);

  const results = [a, b];
  const succeeded = results.filter((r) => r.session && r.session.status === 'completed');
  const rejected = results.filter((r) => r.error === 'already_processing');

  assert.equal(succeeded.length, 1, 'exactly one of the two racing completions should succeed');
  assert.equal(rejected.length, 1, 'the other should be turned away as already-processing, not double-charged');
  assert.equal(succeeded[0].order.id, succeeded[0].session.orderId);
});

test('a stale version on complete is rejected once the backend has moved on', async () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });
  const staleVersion = session.version; // what device A has cached

  // Meanwhile: the price changes, device B resumes and sees it, and
  // acknowledges the new price — the session is "active" again by the time
  // device A (still holding the old version) tries to complete.
  store.adminChangePrice('evt_test', 12000);
  const resumedByB = store.resumeSession(session.id, 'mobile');
  assert.equal(resumedByB.session.status, 'price_changed');
  const acked = store.acknowledgePrice(session.id, 'mobile');
  assert.equal(acked.session.status, 'active');
  assert.notEqual(acked.session.version, staleVersion);

  const staleAttempt = await store.completeSession(session.id, { version: staleVersion, surface: 'web' });
  assert.equal(staleAttempt.error, 'version_conflict', 'device A must refetch and see the new price before completing');
});

test('a failed payment can be retried and then succeeds', async () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });
  store.adminForcePaymentFailure(session.id);

  const failed = await store.completeSession(session.id, { version: session.version, surface: 'web' });
  assert.equal(failed.error, 'payment_failed');
  assert.equal(failed.session.status, 'payment_failed');

  const retried = store.retryPayment(session.id, 'web');
  assert.equal(retried.session.status, 'active');

  const completed = await store.completeSession(session.id, { version: retried.session.version, surface: 'web' });
  assert.equal(completed.session.status, 'completed');
});

test('replaying a completion with the same idempotency key returns the same order, not a new one', async () => {
  const store = freshStore();
  const { session } = store.createSession({ listingId: 'evt_test', quantity: 1, surface: 'web' });

  const first = await store.completeSession(session.id, { version: session.version, idempotencyKey: 'key-1', surface: 'web' });
  const replay = await store.completeSession(session.id, { idempotencyKey: 'key-1', surface: 'web' });

  assert.equal(first.order.id, replay.order.id);
  assert.equal(replay.replay, true);
});
