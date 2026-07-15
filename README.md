# Checkout Continuity — Gametime prototype

A small end-to-end slice showing a checkout session that can be started on
one surface and resumed on another (web ↔ simulated mobile / deep link)
without creating duplicate orders, holding stale inventory forever, or
hiding a price change from the fan.

Context: Gametime sells last-minute tickets where prices legitimately move
as an event approaches, and inventory is genuinely scarce (a handful of
seats, not thousands). That makes "just show a cached cart" unsafe — this
prototype treats the checkout session as backend-owned truth that every
surface reconciles against, rather than something a client can trust its own
copy of.

## What's built

- An Express server holding an **in-memory** source of truth: stub listings
  (inventory + price), checkout sessions (the state machine this exercise is
  about), completed orders, and an event log for instrumentation.
- A **web surface**: a server-rendered checkout page at `/checkout/:id`.
- A **simulated mobile surface**: `/mobile/:id`, styled like an app screen,
  representing what opening `gametime://checkout/:id` would land on.
- An **admin/simulation console** at `/admin` standing in for the real
  inventory/pricing/payments systems — trigger a price change, sell a
  listing out, or force the next payment to fail, then watch an open
  checkout tab react.
- A JSON API (`/api/checkout/sessions/*`) that both SSR routes and the
  simulation console sit on top of.
- Unit tests on the state machine (`test/state.test.js`) and integration
  tests over HTTP (`test/api.test.js`), 15 tests total, including a
  concurrent-completion race.

## How to run it

```bash
npm install
npm start
# -> http://localhost:3000
```

1. Open `http://localhost:3000`, click **Buy** on a listing. You land on
   `/checkout/:id`.
2. Click **Open simulated mobile view** to resume the same session on the
   "mobile" surface in a new tab — that's the deep-link scenario.
3. In a third tab, open `/admin`, paste the session id (shown in the
   checkout page footer), and change the listing's price, mark it sold out,
   or force a payment failure. Within ~2.5s the open web/mobile tabs pick up
   the change (via poll) and re-render; or just refresh to see it instantly.
4. Click **Complete purchase** on either tab to finish the order.

Run tests:

```bash
npm test
```

## The checkout session state model

A session is a single state machine, backend-owned:

```
active ──────────┬──────────────► completing ──────► completed
  ▲               │                   │
  │  price change  │  sell-out         │ payment fails
  │  detected       ▼                  ▼
  └──── price_changed          inventory_unavailable   payment_failed
           │  (terminal)                                    │
           │ acknowledge                                    │ retry
           └───────────────────────────────────────────────►│
                                                              active
(any non-terminal state) ──── TTL elapses ────► expired  (terminal)
```

- **active** — session is valid, holds inventory, can be completed.
- **price_changed** — the listing's price moved since the session's last
  known price. Blocks completion until the fan explicitly acknowledges it.
- **inventory_unavailable** — the listing sold out from under the session
  (terminal; the hold is released).
- **completing** — a transient lock held only for the duration of the
  simulated payment call; no client action is valid here.
- **payment_failed** — the stubbed payment declined; the fan can retry,
  which returns the session to `active`.
- **completed** — terminal, has an `orderId`.
- **expired** — the session's TTL (2 minutes, `CHECKOUT_TTL_MS` in
  `src/store.js`) passed before completion; terminal, hold released.

Every transition is logged to an in-memory event stream (visible at
`/admin` and `GET /api/admin/events`) for the instrumentation question below.

### What lives on the backend vs. the client

The backend is the only thing that knows: current listing price, remaining
inventory, session status, expiration, and the monotonically increasing
`version` counter. The client (web or mobile) only ever caches the last
snapshot it was given — it never decides for itself whether a price is
current or a session is valid. Every time a surface opens or re-opens a
session (initial load, poll tick, or a deep link landing) it calls
`resumeSession()`, which is the single chokepoint that reconciles backend
truth against the session before anything is shown. This is deliberate:
a client cache can go stale the moment you look away from the tab, so the
UI treats its own state as provisional until confirmed.

## How web and mobile resume the same session

There's one `sessionId`, one row of truth. `GET /api/checkout/sessions/:id`
runs the same reconciliation regardless of who calls it — the web page on
load, the client-side poller, or the simulated mobile page after "opening a
deep link." Nothing about resuming is surface-specific except:

- The `surface` query/body param, purely for the event log (`web` vs.
  `mobile`), so you could later answer "do fans who resume cross-surface
  convert more or less?"
- How each surface *presents* a given status. Web shows a small inline
  banner. Mobile treats blocking/terminal states (`inventory_unavailable`,
  `expired`, `payment_failed`, `completed`) as full-screen takeovers with a
  single primary action — that's the "platform-appropriate recovery state"
  the brief asks for: a native app interrupts you, it doesn't footnote you.

The real deep link (`gametime://checkout/:id`) is shown as text on the web
checkout page; since there's no real app here, "Open simulated mobile view"
links to `/mobile/:id`, which is what that deep link would resolve to.

## Stale inventory, price changes, and duplicate completion

- **Stale inventory**: a session holds a `heldQty` against the listing at
  creation. If the listing sells out (via the admin console, standing in
  for real inventory pressure), the next `resumeSession()` call — from
  either surface — flips the session to `inventory_unavailable` and
  releases the hold. Completion is rejected with `410 Gone`.
- **Price changes**: same mechanism. If the listing's price differs from
  what the session last saw, resuming flips status to `price_changed` and
  surfaces both the old and new price. Completion is blocked
  (`price_ack_required`, `409`) until the fan calls
  `POST /checkout/sessions/:id/acknowledge-price`, which re-baselines the
  session and returns it to `active`. Nothing hides a price change from
  the fan to force a sale through.
- **Duplicate completion**: two guards, for two different failure modes.
  - *Same-instant race* (two devices tap "buy" within milliseconds):
    `completeSession()` runs its validity checks and flips
    `status = 'completing'` **synchronously**, before any `await`. Node
    runs that span to completion before yielding to any other request, so
    two concurrent calls can never both pass the guard — whichever the
    event loop schedules first wins, the second sees `completing` and gets
    `already_processing` (`409`). This is verified under an actual
    `Promise.all` race in both `state.test.js` and `api.test.js`.
  - *Stale-but-not-simultaneous* (device A cached version 1, price changed
    and was acknowledged by device B, device A tries to complete
    afterwards): every session carries a `version` that increments on any
    state-changing event. `complete` requires the version the caller last
    observed; a mismatch is a `409 version_conflict` instead of silently
    completing against terms the fan never actually saw. Device A has to
    re-fetch, see the current price, and try again.
  - *Retry-safety*: once a session is `completed`, or a given
    `idempotencyKey` has already been used, `complete` returns the
    existing order instead of minting a new one — so a network retry or a
    second tab racing in late doesn't double-charge.

## Instrumenting for conversion

Every meaningful transition is already logged with a timestamp, session id,
and surface: `session_created`, `session_resumed`, `price_change_detected`,
`price_change_acknowledged`, `inventory_unavailable_detected`,
`payment_failed`, `payment_retry_initiated`, `order_completed`,
`session_expired`. In production I'd ship these as real analytics events
and build a funnel like:

- **Cross-surface resume rate**: % of sessions with more than one distinct
  `surface` in `resumeHistory`.
- **Continuity conversion delta**: completion rate for sessions resumed on
  a second surface vs. single-surface sessions, holding price/inventory
  outcomes constant — this is the metric that actually answers "does
  continuity help," since naively comparing raw conversion would confound
  with fans who simply take longer (more time for price/inventory to move
  against them).
- **Cost of friction**: completion rate for sessions that hit
  `price_changed` or `payment_failed` vs. those that stayed `active`
  throughout, to quantify how much each interruption costs.
- **Time-to-resume**: gap between `session_created` and the first
  cross-surface `session_resumed`, to see whether continuity mostly serves
  "seconds later on the same device" or genuinely different-device,
  minutes-later behavior.

## Web performance judgment

The checkout page is server-rendered: event name, price, status banner, and
expiration are written into the HTML string on the server
(`src/render.js`), so they're visible on first paint with zero JavaScript.
Every action — accept a new price, retry payment, complete purchase — is a
plain `<form method="POST">`; the server handles it and 303-redirects back
to a freshly re-rendered page. That means the checkout flow is fully
functional before (or without) JS ever loading.

`public/checkout.client.js` / `mobile.client.js` are pure progressive
enhancement layered on top: a live countdown, and a ~2.5s poll that reloads
the page if the session's `version` has moved (e.g., the admin console
changed something, or the other surface acted). No inline `<script>` blocks,
no blocking `<head>` JS, no client-side templating required to render
anything a reviewer would actually judge the page on.

## Tradeoffs made

- **In-memory store, single process.** Fine for a prototype; the
  synchronous-critical-section trick that prevents duplicate completions
  relies on Node's single-threaded event loop and would need a real
  compare-and-set (e.g., a Postgres `UPDATE ... WHERE status = $1 AND
  version = $2 RETURNING *`, or a Redis lock) the moment there's more than
  one process.
- **Polling instead of push.** A 2.5s poll is enough to make cross-surface
  updates visible in a demo; a real product would use SSE or WebSockets so
  a price change or sell-out shows up immediately instead of within a
  couple seconds.
- **One session = one device-agnostic row**, not per-device sessions
  joined by a shared checkout id. Simpler, and matches "resume the *same*
  session," but it means the last surface to act wins the visible state —
  there's no explicit UI for "someone else is also looking at this."
- **Payment/inventory/auth are stubs** behind admin endpoints, as the brief
  allows, so "payment failure" is a boolean flag rather than any real
  gateway semantics (partial auths, 3DS, etc. are out of scope here).
- **Full-page reload on remote change** rather than patching the DOM
  in place, to avoid maintaining two copies of the rendering logic (server
  template vs. client template). Simple and correct; a bit more jarring
  than a hand-patched update would be.

## What I'd do differently with more time

- Move state transitions to a real datastore with row-level optimistic
  locking, and add a durable outbox for the instrumentation events instead
  of an in-memory array.
- Replace polling with SSE so both surfaces update within milliseconds,
  and use that same channel to show "your other device is looking at this
  too" without waiting for a poll.
- Real idempotency keys generated client-side and persisted across retries
  (right now the web form's key is derived from `sessionId + version`,
  which is good enough to survive a double-click but not a client restart).
- Per-device session tokens (rather than a bare session id in the URL) so a
  session can't be resumed by anyone who merely guesses or intercepts the
  id — this prototype intentionally left auth out of scope, but it's the
  first thing a real implementation would need.
- A proper countdown/expiry UX on mobile (progress ring, push notification
  when a hold is about to lapse) instead of a text line.
