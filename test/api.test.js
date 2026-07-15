'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { createStore } = require('../src/store');

const LISTING = {
  id: 'evt_api_test',
  eventName: 'API Test Event',
  venue: 'Test Arena',
  eventDate: '2099-01-01T00:00:00-00:00',
  section: 'A',
  row: '1',
  priceCents: 5000,
  totalQty: 5,
};

function withServer(fn) {
  const store = createStore({ ttlMs: 60_000 });
  store.seedListings([LISTING]);
  const app = createApp(store);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, async () => {
      const { port } = server.address();
      const base = `http://127.0.0.1:${port}`;
      try {
        await fn({ base, store });
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

test('POST /api/checkout/sessions creates a session for a listing', () => withServer(async ({ base }) => {
  const res = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.session.status, 'active');
  assert.equal(body.session.listingId, 'evt_api_test');
}));

test('GET /api/checkout/sessions/:id resumes the same session from a second surface', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());

  const resumed = await fetch(`${base}/api/checkout/sessions/${create.session.id}?surface=mobile`).then((r) => r.json());
  assert.equal(resumed.session.id, create.session.id);
  assert.equal(resumed.session.status, 'active');
  const surfaces = resumed.session.resumeHistory.map((h) => h.surface);
  assert.ok(surfaces.includes('web') && surfaces.includes('mobile'), 'both surfaces should show up in resume history');
}));

test('a price change is surfaced on resume and must be acknowledged before completing', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());
  const id = create.session.id;

  await fetch(`${base}/api/admin/listings/evt_api_test/price`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ priceCents: 7500 }),
  });

  const resumed = await fetch(`${base}/api/checkout/sessions/${id}?surface=mobile`).then((r) => r.json());
  assert.equal(resumed.session.status, 'price_changed');
  assert.equal(resumed.session.currentPriceCents, 7500);

  const blocked = await fetch(`${base}/api/checkout/sessions/${id}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: resumed.session.version }),
  });
  assert.equal(blocked.status, 409);

  await fetch(`${base}/api/checkout/sessions/${id}/acknowledge-price`, { method: 'POST' });

  const latest = await fetch(`${base}/api/checkout/sessions/${id}`).then((r) => r.json());
  const completed = await fetch(`${base}/api/checkout/sessions/${id}/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: latest.session.version }),
  });
  assert.equal(completed.status, 200);
  const completedBody = await completed.json();
  assert.equal(completedBody.session.status, 'completed');
  assert.equal(completedBody.order.pricePaidCents, 7500);
}));

test('inventory selling out mid-session is reflected on resume and blocks completion', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());
  const id = create.session.id;

  await fetch(`${base}/api/admin/listings/evt_api_test/sell-out`, { method: 'POST' });

  const resumed = await fetch(`${base}/api/checkout/sessions/${id}`).then((r) => r.json());
  assert.equal(resumed.session.status, 'inventory_unavailable');

  const attempt = await fetch(`${base}/api/checkout/sessions/${id}/complete`, { method: 'POST' });
  assert.equal(attempt.status, 410);
}));

test('two surfaces racing to complete the same session over HTTP only produce one order', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());
  const id = create.session.id;
  const version = create.session.version;

  const [r1, r2] = await Promise.all([
    fetch(`${base}/api/checkout/sessions/${id}/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version, surface: 'web' }),
    }),
    fetch(`${base}/api/checkout/sessions/${id}/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version, surface: 'mobile' }),
    }),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409], 'one request completes, the other is rejected as already-processing');
}));

test('a forced payment failure can be retried to a successful completion', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());
  const id = create.session.id;

  await fetch(`${base}/api/admin/sessions/${id}/force-payment-failure`, { method: 'POST' });

  const failedRes = await fetch(`${base}/api/checkout/sessions/${id}/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: create.session.version }),
  });
  assert.equal(failedRes.status, 402);

  const retried = await fetch(`${base}/api/checkout/sessions/${id}/retry`, { method: 'POST' }).then((r) => r.json());
  assert.equal(retried.session.status, 'active');

  const completed = await fetch(`${base}/api/checkout/sessions/${id}/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: retried.session.version }),
  });
  assert.equal(completed.status, 200);
}));

test('SSR checkout page renders event, price, and status before any client JS', () => withServer(async ({ base }) => {
  const create = await fetch(`${base}/api/checkout/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ listingId: 'evt_api_test', quantity: 1, surface: 'web' }),
  }).then((r) => r.json());

  const html = await fetch(`${base}/checkout/${create.session.id}`).then((r) => r.text());
  assert.match(html, /API Test Event/);
  assert.match(html, /\$50\.00/);
  assert.match(html, /Ready to check out/);
  // The only script tag should be an external, deferred hydration script —
  // no inline JS is required to produce the content asserted above.
  assert.match(html, /<script defer src="\/checkout\.client\.js"><\/script>/);
}));
