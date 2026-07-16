# Checkout Continuity — Gametime prototype

A checkout session that can start on one surface and resume on another
(web ↔ simulated mobile / deep link) without duplicate orders, stale
inventory, or a hidden price change. Gametime sells last-minute tickets
where price and inventory genuinely move while a fan is checking out, so
every surface treats the session as backend-owned truth and reconciles
against it — a client never trusts its own cached copy.

## Run it

```bash
npm install && npm start   # -> http://localhost:3000
npm test                   # 15 tests: state machine + HTTP, incl. a completion race
```

1. `/` → **Buy** a listing → lands on `/checkout/:id`.
2. **Open simulated mobile view** resumes the same session on `/mobile/:id`
   (what a `gametime://checkout/:id` deep link would open).
3. `/admin` (paste the session id from the checkout footer) lets you change
   a listing's price, mark it sold out, or force a payment failure — open
   tabs pick it up within ~2.5s (poll) or on refresh.

## What's built

Express server, in-memory store (listings/sessions/orders/event log), a
JSON API (`/api/checkout/sessions/*`), two server-rendered surfaces
(`/checkout/:id`, `/mobile/:id`), and an `/admin` console standing in for
real inventory/pricing/payment systems.

## State model

```
active ──┬── price change detected ──► price_changed ── acknowledge ──► active
         ├── sold out ──────────────► inventory_unavailable  (terminal)
         ├── complete ──► completing ──► completed  (terminal)
         │                    └── payment declines ──► payment_failed ── retry ──► active
         └── TTL elapses ───────────► expired  (terminal, hold released)
```

`resumeSession()` is the one chokepoint every surface calls on load/poll/deep
-link — it reconciles live price & inventory against the session and moves
it into `price_changed` / `inventory_unavailable` / `expired` as needed,
before anything is shown.

## Cross-surface resume

One `sessionId`, one row of truth — web and mobile call the same
`GET /api/checkout/sessions/:id`. The only surface-specific thing is how a
state is *presented*: web shows an inline banner; mobile treats blocking
states (`inventory_unavailable`, `expired`, `payment_failed`, `completed`)
as full-screen takeovers with one primary action, matching how a native app
interrupts rather than footnotes.

## Stale inventory, price changes, duplicate orders

- **Sold out / price changed**: caught on the next `resumeSession()` call
  from either surface. Sold-out is terminal and releases the hold;
  price changes block completion (`409 price_ack_required`) until the fan
  hits **acknowledge**, which re-baselines the session.
- **Same-instant duplicate tap**: `completeSession()` validates and flips
  `status = 'completing'` synchronously, before any `await`, so two
  concurrent requests can't both pass — the loser gets `409
  already_processing`. Verified under an actual `Promise.all` race in both
  test files.
- **Stale-but-not-simultaneous**: a `version` counter increments on every
  state change; `complete` rejects a mismatched version (`409
  version_conflict`) instead of completing against terms the fan never saw.
- **Retries**: a completed session or a reused `idempotencyKey` returns the
  existing order instead of minting a new one.

## Instrumentation

Every transition is logged (`session_created`, `session_resumed`,
`price_change_detected/acknowledged`, `inventory_unavailable_detected`,
`payment_failed`, `order_completed`, `session_expired` — see `/admin` or
`GET /api/admin/events`). In production I'd build: cross-surface resume
rate, completion-rate delta for cross-surface vs. single-surface sessions
(controls for "more time = more can go wrong"), and the conversion cost of
each interruption type (price change vs. payment failure).

## Web performance

`/checkout/:id` is server-rendered — event, price, status, expiry are in
the raw HTML, and every action is a plain `<form method="POST">` that works
with zero JS. `checkout.client.js` / `mobile.client.js` are pure progressive
enhancement: a countdown, and a poll that reloads if the session's
`version` moved elsewhere. No inline scripts, nothing blocking first paint.

## Tradeoffs / what's next

In-memory + single process: the synchronous-lock trick that blocks
duplicate completions relies on Node's single-threaded loop and would need
a real compare-and-set (DB row lock, Redis) across multiple processes.
Polling instead of push (SSE/WebSockets would make cross-surface updates
instant instead of ~2.5s). One session shared across devices rather than
per-device sessions joined by a common id — simpler, but the last surface
to act wins. Payment/inventory are boolean-flag stubs. Full-page reload on
remote change rather than hand-patching the DOM. With more time: durable
storage with row-level locking, SSE, persistent client-side idempotency
keys, and per-device session tokens (auth was intentionally out of scope
here).
