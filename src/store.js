'use strict';

const crypto = require('crypto');

const DEFAULT_TTL_MS = 2 * 60 * 1000; // 2 minutes — checkout holds are short-lived on purpose

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function now() {
  return Date.now();
}

/**
 * createStore() builds one isolated, in-memory backend for the prototype:
 * listings (stub inventory/pricing), checkout sessions (the source of truth
 * this whole exercise is about), orders, and an event log for instrumentation.
 *
 * Each call returns a fresh, independent store so tests never share state.
 */
function createStore(opts = {}) {
  const ttlMs = opts.ttlMs || DEFAULT_TTL_MS;

  const listings = new Map();
  const sessions = new Map();
  const orders = new Map();
  const events = [];

  function log(type, sessionId, surface, meta = {}) {
    events.push({ ts: now(), type, sessionId: sessionId || null, surface: surface || null, meta });
  }

  // ---------------- Listings (stub inventory) ----------------

  function seedListings(list) {
    for (const l of list) {
      listings.set(l.id, {
        id: l.id,
        eventName: l.eventName,
        venue: l.venue,
        eventDate: l.eventDate,
        section: l.section,
        row: l.row,
        priceCents: l.priceCents,
        totalQty: l.totalQty,
        heldQty: 0,
        soldQty: 0,
        soldOut: false,
        version: 1,
      });
    }
  }

  function getListing(listingId) {
    return listings.get(listingId) || null;
  }

  function listListings() {
    return Array.from(listings.values());
  }

  function listingAvailable(listing) {
    return !listing.soldOut && listing.soldQty + listing.heldQty < listing.totalQty;
  }

  function releaseHold(session) {
    const listing = getListing(session.listingId);
    if (listing && listing.heldQty > 0) {
      listing.heldQty = Math.max(0, listing.heldQty - session.quantity);
    }
  }

  // ---------------- Checkout sessions ----------------
  //
  // Status is the single source of truth for what a fan can do next:
  //   active              -> can complete
  //   price_changed       -> must acknowledge new price before completing
  //   inventory_unavailable -> terminal, tickets are gone
  //   completing          -> payment in flight (transient lock, no client action)
  //   payment_failed      -> can retry
  //   completed           -> terminal, order exists
  //   expired             -> terminal, hold released

  function createSession({ listingId, quantity = 1, surface = 'web' }) {
    const listing = getListing(listingId);
    if (!listing) return { error: 'listing_not_found' };
    if (!listingAvailable(listing)) return { error: 'inventory_unavailable' };

    listing.heldQty += quantity;

    const sessionId = genId('cs');
    const session = {
      id: sessionId,
      listingId,
      quantity,
      priceAtCreationCents: listing.priceCents,
      currentPriceCents: listing.priceCents,
      status: 'active',
      acknowledgedPrice: true,
      createdAt: now(),
      expiresAt: now() + ttlMs,
      lastResumedAt: now(),
      resumeHistory: [{ surface, at: now() }],
      version: 1,
      orderId: null,
      forcePaymentFailure: false,
      idempotencyKeysUsed: new Set(),
    };
    sessions.set(sessionId, session);
    log('session_created', sessionId, surface, { listingId, quantity, priceCents: listing.priceCents });
    return { session: toPublicSession(session) };
  }

  function expireSession(session) {
    session.status = 'expired';
    session.version += 1;
    releaseHold(session);
    log('session_expired', session.id, null, {});
  }

  function recordResume(session, surface) {
    session.lastResumedAt = now();
    session.resumeHistory.push({ surface, at: now() });
    log('session_resumed', session.id, surface, { status: session.status });
  }

  /**
   * Called every time a surface opens or re-opens a session (initial load,
   * poll, or deep link). This is the ONLY place that reconciles the client's
   * cached view against backend truth — it never trusts what a client claims
   * about price or availability.
   */
  function resumeSession(sessionId, surface) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };

    if (session.status === 'completed') {
      recordResume(session, surface);
      return { session: toPublicSession(session) };
    }

    if (now() > session.expiresAt && session.status !== 'expired' && session.status !== 'inventory_unavailable') {
      expireSession(session);
      recordResume(session, surface);
      return { session: toPublicSession(session) };
    }

    const listing = getListing(session.listingId);

    if (listing && listing.soldOut && session.status !== 'inventory_unavailable') {
      session.status = 'inventory_unavailable';
      session.version += 1;
      releaseHold(session);
      log('inventory_unavailable_detected', session.id, surface);
    }

    if (listing && !['inventory_unavailable', 'expired'].includes(session.status)) {
      if (listing.priceCents !== session.currentPriceCents) {
        const oldPrice = session.currentPriceCents;
        session.currentPriceCents = listing.priceCents;
        session.acknowledgedPrice = false;
        session.status = 'price_changed';
        session.version += 1;
        log('price_change_detected', session.id, surface, { oldPrice, newPrice: listing.priceCents });
      }
    }

    recordResume(session, surface);
    return { session: toPublicSession(session) };
  }

  function acknowledgePrice(sessionId, surface) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };
    if (now() > session.expiresAt) {
      expireSession(session);
      return { error: 'expired', session: toPublicSession(session) };
    }
    if (session.status !== 'price_changed') {
      return { error: 'invalid_state', session: toPublicSession(session) };
    }
    session.acknowledgedPrice = true;
    session.status = 'active';
    session.priceAtCreationCents = session.currentPriceCents; // fan's new agreed baseline
    session.version += 1;
    log('price_change_acknowledged', session.id, surface, { priceCents: session.currentPriceCents });
    return { session: toPublicSession(session) };
  }

  function retryPayment(sessionId, surface) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };
    if (session.status !== 'payment_failed') {
      return { error: 'invalid_state', session: toPublicSession(session) };
    }
    session.status = 'active';
    session.version += 1;
    log('payment_retry_initiated', session.id, surface);
    return { session: toPublicSession(session) };
  }

  /**
   * Complete a session. This is the operation two devices could both fire at
   * once, so it is written to be safe under that race:
   *
   *  - Every guard below runs synchronously, with NO `await` in between the
   *    check and the `session.status = 'completing'` write. Node runs that
   *    synchronous span to completion before yielding to any other request,
   *    so two concurrent calls can never both pass the guard: whichever is
   *    scheduled first flips the lock, the second sees status === 'completing'
   *    and bounces off with already_processing.
   *  - `version` is an optimistic-concurrency token. A client must present
   *    the version it last observed; if the backend has moved on (say, a
   *    price change landed from the other surface) the request is rejected
   *    instead of silently completing against stale terms.
   *  - Once completed, replays (retries, or a second surface racing in late)
   *    return the same order instead of creating a new one.
   */
  async function completeSession(sessionId, { version, idempotencyKey, surface } = {}) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };

    if (session.status === 'completed') {
      return { session: toPublicSession(session), order: orders.get(session.orderId), replay: true };
    }
    if (idempotencyKey && session.idempotencyKeysUsed.has(idempotencyKey)) {
      return { session: toPublicSession(session), order: orders.get(session.orderId), replay: true };
    }
    if (session.status === 'completing') {
      return { error: 'already_processing', session: toPublicSession(session) };
    }
    if (now() > session.expiresAt) {
      expireSession(session);
      return { error: 'expired', session: toPublicSession(session) };
    }
    if (session.status === 'inventory_unavailable') {
      return { error: 'inventory_unavailable', session: toPublicSession(session) };
    }
    if (session.status === 'price_changed' || !session.acknowledgedPrice) {
      return { error: 'price_ack_required', session: toPublicSession(session) };
    }
    if (session.status === 'payment_failed') {
      return { error: 'payment_previously_failed', session: toPublicSession(session) };
    }
    if (typeof version === 'number' && version !== session.version) {
      return { error: 'version_conflict', session: toPublicSession(session) };
    }
    if (session.status !== 'active') {
      return { error: 'invalid_state', session: toPublicSession(session) };
    }

    // ---- critical section: synchronous, nothing awaited above this line ----
    session.status = 'completing';
    session.version += 1;
    // ---- end critical section ----
    log('completion_started', session.id, surface, {});

    // Simulate payment-authorization latency.
    await new Promise((resolve) => setTimeout(resolve, 25));

    if (session.forcePaymentFailure) {
      session.status = 'payment_failed';
      session.version += 1;
      session.forcePaymentFailure = false;
      log('payment_failed', session.id, surface, {});
      return { error: 'payment_failed', session: toPublicSession(session) };
    }

    const listing = getListing(session.listingId);
    if (listing) {
      listing.heldQty = Math.max(0, listing.heldQty - session.quantity);
      listing.soldQty += session.quantity;
      if (listing.soldQty >= listing.totalQty) listing.soldOut = true;
    }

    const orderId = genId('ord');
    orders.set(orderId, {
      id: orderId,
      sessionId: session.id,
      listingId: session.listingId,
      quantity: session.quantity,
      pricePaidCents: session.currentPriceCents,
      createdAt: now(),
    });

    session.status = 'completed';
    session.orderId = orderId;
    session.version += 1;
    if (idempotencyKey) session.idempotencyKeysUsed.add(idempotencyKey);
    log('order_completed', session.id, surface, { orderId });

    return { session: toPublicSession(session), order: orders.get(orderId) };
  }

  function toPublicSession(session) {
    return {
      id: session.id,
      listingId: session.listingId,
      quantity: session.quantity,
      priceAtCreationCents: session.priceAtCreationCents,
      currentPriceCents: session.currentPriceCents,
      status: session.status,
      acknowledgedPrice: session.acknowledgedPrice,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastResumedAt: session.lastResumedAt,
      resumeHistory: session.resumeHistory.slice(-10),
      version: session.version,
      orderId: session.orderId,
    };
  }

  function getSessionRaw(sessionId) {
    return sessions.get(sessionId) || null;
  }

  function getPublicSession(sessionId) {
    const s = sessions.get(sessionId);
    return s ? toPublicSession(s) : null;
  }

  // ---------------- Admin / simulation hooks ----------------
  // Stand-ins for real inventory & payment systems, exposed so the demo
  // (and tests) can trigger the state changes the challenge asks for.

  function adminChangePrice(listingId, priceCents) {
    const listing = getListing(listingId);
    if (!listing) return { error: 'not_found' };
    listing.priceCents = priceCents;
    listing.version += 1;
    log('admin_price_change', null, null, { listingId, priceCents });
    return { listing };
  }

  function adminSellOut(listingId) {
    const listing = getListing(listingId);
    if (!listing) return { error: 'not_found' };
    listing.soldOut = true;
    listing.version += 1;
    log('admin_sell_out', null, null, { listingId });
    return { listing };
  }

  function adminForcePaymentFailure(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };
    session.forcePaymentFailure = true;
    log('admin_force_payment_failure', sessionId, null, {});
    return { session: toPublicSession(session) };
  }

  function adminExpireNow(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return { error: 'not_found' };
    session.expiresAt = now() - 1;
    log('admin_expire_now', sessionId, null, {});
    return { session: toPublicSession(session) };
  }

  function getEvents(sessionId) {
    return sessionId ? events.filter((e) => e.sessionId === sessionId) : events.slice(-200);
  }

  return {
    ttlMs,
    seedListings,
    getListing,
    listListings,
    createSession,
    resumeSession,
    acknowledgePrice,
    retryPayment,
    completeSession,
    getSessionRaw,
    getPublicSession,
    adminChangePrice,
    adminSellOut,
    adminForcePaymentFailure,
    adminExpireNow,
    getEvents,
  };
}

module.exports = { createStore };
