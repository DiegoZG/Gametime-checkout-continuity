'use strict';

const path = require('path');
const express = require('express');
const { createStore } = require('./src/store');
const seedListings = require('./src/listings-seed');
const { renderHome, renderCheckout, renderMobile, renderAdmin } = require('./src/render');

const ERROR_STATUS = {
  not_found: 404,
  listing_not_found: 404,
  inventory_unavailable: 410,
  expired: 410,
  price_ack_required: 409,
  already_processing: 409,
  version_conflict: 409,
  payment_failed: 402,
  payment_previously_failed: 409,
  invalid_state: 409,
};

/**
 * Builds an Express app wired to the given store. Kept as a factory (rather
 * than a module-level singleton) so tests can spin up isolated apps with
 * their own store and short TTLs.
 */
function createApp(store) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(express.static(path.join(__dirname, 'public')));

  // ---------------------------------------------------------------
  // JSON API — the "small API surface" the brief asks for. Both the
  // SSR form routes below and any real mobile client would call this.
  // ---------------------------------------------------------------

  app.get('/api/listings', (req, res) => {
    res.json({ listings: store.listListings() });
  });

  app.post('/api/checkout/sessions', (req, res) => {
    const { listingId, quantity, surface } = req.body || {};
    const result = store.createSession({ listingId, quantity: quantity || 1, surface: surface || 'web' });
    if (result.error) return res.status(ERROR_STATUS[result.error] || 400).json(result);
    res.status(201).json(result);
  });

  // Resuming a session — whether that's a page load, a poll, or a deep
  // link — always goes through resumeSession so backend truth (price,
  // availability, expiration) is reconciled before anything is shown.
  app.get('/api/checkout/sessions/:id', (req, res) => {
    const surface = req.query.surface || 'web';
    const result = store.resumeSession(req.params.id, surface);
    if (result.error) return res.status(ERROR_STATUS[result.error] || 400).json(result);
    res.json(result);
  });

  app.post('/api/checkout/sessions/:id/acknowledge-price', (req, res) => {
    const surface = req.query.surface || req.body.surface || 'web';
    const result = store.acknowledgePrice(req.params.id, surface);
    if (result.error) return res.status(ERROR_STATUS[result.error] || 400).json(result);
    res.json(result);
  });

  app.post('/api/checkout/sessions/:id/retry', (req, res) => {
    const surface = req.query.surface || req.body.surface || 'web';
    const result = store.retryPayment(req.params.id, surface);
    if (result.error) return res.status(ERROR_STATUS[result.error] || 400).json(result);
    res.json(result);
  });

  app.post('/api/checkout/sessions/:id/complete', async (req, res) => {
    const surface = req.query.surface || req.body.surface || 'web';
    const version = req.body.version === undefined ? undefined : Number(req.body.version);
    const idempotencyKey = req.body.idempotencyKey;
    const result = await store.completeSession(req.params.id, { version, idempotencyKey, surface });
    if (result.error) return res.status(ERROR_STATUS[result.error] || 400).json(result);
    res.json(result);
  });

  // ---------------------------------------------------------------
  // Admin / simulation endpoints — stand in for inventory & payments
  // systems pushing changes, so the demo can trigger the "at least two
  // state changes that matter to the fan" without waiting on real ones.
  // ---------------------------------------------------------------

  app.post('/api/admin/listings/:id/price', (req, res) => {
    const result = store.adminChangePrice(req.params.id, Number(req.body.priceCents));
    if (result.error) return res.status(404).json(result);
    res.json(result);
  });

  app.post('/api/admin/listings/:id/sell-out', (req, res) => {
    const result = store.adminSellOut(req.params.id);
    if (result.error) return res.status(404).json(result);
    res.json(result);
  });

  app.post('/api/admin/sessions/:id/force-payment-failure', (req, res) => {
    const result = store.adminForcePaymentFailure(req.params.id);
    if (result.error) return res.status(404).json(result);
    res.json(result);
  });

  app.post('/api/admin/sessions/:id/expire-now', (req, res) => {
    const result = store.adminExpireNow(req.params.id);
    if (result.error) return res.status(404).json(result);
    res.json(result);
  });

  app.get('/api/admin/events', (req, res) => {
    res.json({ events: store.getEvents(req.query.sessionId) });
  });

  // ---------------------------------------------------------------
  // Server-rendered pages (web surface + simulated mobile surface)
  // ---------------------------------------------------------------

  app.get('/', (req, res) => {
    res.send(renderHome(store.listListings()));
  });

  app.post('/checkout/start', (req, res) => {
    const result = store.createSession({ listingId: req.body.listingId, quantity: 1, surface: 'web' });
    if (result.error) return res.redirect(`/?error=${result.error}`);
    res.redirect(303, `/checkout/${result.session.id}`);
  });

  app.get('/checkout/:id', (req, res) => {
    const result = store.resumeSession(req.params.id, 'web');
    if (result.error) return res.status(ERROR_STATUS[result.error] || 404).send(`<h1>Checkout session not found</h1><a href="/">Back home</a>`);
    const listing = store.getListing(result.session.listingId);
    res.send(renderCheckout(result.session, listing, { surface: 'web' }));
  });

  app.get('/mobile/:id', (req, res) => {
    const result = store.resumeSession(req.params.id, 'mobile');
    if (result.error) return res.status(ERROR_STATUS[result.error] || 404).send(`<h1>Checkout session not found</h1><a href="/">Back home</a>`);
    const listing = store.getListing(result.session.listingId);
    res.send(renderMobile(result.session, listing, { surface: 'mobile' }));
  });

  function formAction(handler) {
    return (req, res) => {
      const redirect = req.query.redirect ? decodeURIComponent(req.query.redirect) : `/checkout/${req.params.id}`;
      Promise.resolve(handler(req, res)).then(() => res.redirect(303, redirect)).catch((err) => {
        console.error(err);
        res.redirect(303, redirect);
      });
    };
  }

  app.post('/checkout/:id/acknowledge-price', formAction((req) => {
    store.acknowledgePrice(req.params.id, req.query.surface || 'web');
  }));

  app.post('/checkout/:id/retry', formAction((req) => {
    store.retryPayment(req.params.id, req.query.surface || 'web');
  }));

  app.post('/checkout/:id/complete', formAction(async (req) => {
    const version = req.body.version === undefined ? undefined : Number(req.body.version);
    await store.completeSession(req.params.id, {
      version,
      idempotencyKey: req.body.idempotencyKey,
      surface: req.query.surface || 'web',
    });
  }));

  // Admin console (HTML) + its form-friendly POST variants
  app.get('/admin', (req, res) => {
    res.send(renderAdmin(store.listListings(), {
      events: store.getEvents(),
      prefillSessionId: req.query.sessionId || '',
      prefillListingId: req.query.listingId || '',
    }));
  });

  app.post('/api/admin/listings/:id/price-form', (req, res) => {
    const priceCents = Math.round(Number(req.body.price) * 100);
    store.adminChangePrice(req.params.id, priceCents);
    res.redirect(303, '/admin');
  });

  app.post('/api/admin/listings/:id/sell-out-form', (req, res) => {
    store.adminSellOut(req.params.id);
    res.redirect(303, '/admin');
  });

  app.post('/api/admin/sessions/force-payment-failure-form', (req, res) => {
    if (req.body.sessionId) store.adminForcePaymentFailure(req.body.sessionId);
    res.redirect(303, `/admin?sessionId=${req.body.sessionId || ''}`);
  });

  app.post('/api/admin/sessions/expire-now-form', (req, res) => {
    if (req.body.sessionId) store.adminExpireNow(req.body.sessionId);
    res.redirect(303, `/admin?sessionId=${req.body.sessionId || ''}`);
  });

  return app;
}

function startServer(port) {
  const store = createStore();
  store.seedListings(seedListings);
  const app = createApp(store);
  const server = app.listen(port, () => {
    const addr = server.address();
    console.log(`Gametime checkout-continuity prototype listening on http://localhost:${addr.port}`);
  });
  return { app, server, store };
}

if (require.main === module) {
  startServer(process.env.PORT || 3000);
}

module.exports = { createApp, startServer };
