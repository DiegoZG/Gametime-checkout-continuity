'use strict';

// Server-rendered HTML. Everything a fan needs to *see* checkout state —
// event, price, status banner, expiration — is written into the HTML string
// here, on the server, before any JavaScript runs. The <script defer> at the
// bottom of each page only progressively enhances: it polls for live updates
// and turns plain <form> POSTs into no-reload fetch() calls. If JS never
// loads (slow network, disabled), every action still works via full-page
// form submits and SSR re-renders.

function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

const CRITICAL_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; background: #0b0c10; color: #f4f4f6; }
  a { color: inherit; }
  .wrap { max-width: 640px; margin: 0 auto; padding: 24px 16px 64px; }
  .brand { font-weight: 800; letter-spacing: -0.02em; font-size: 20px; color: #ffd400; margin-bottom: 20px; }
  .card { background: #16181d; border: 1px solid #24262c; border-radius: 14px; padding: 20px; margin-bottom: 16px; }
  .event-title { font-size: 20px; font-weight: 700; margin: 0 0 4px; }
  .muted { color: #9aa0aa; font-size: 14px; }
  .price { font-size: 32px; font-weight: 800; margin: 12px 0 4px; }
  .price-old { text-decoration: line-through; color: #9aa0aa; font-size: 18px; margin-right: 8px; }
  .banner { border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; font-size: 14px; font-weight: 600; }
  .banner.active { background: #113321; color: #4ade80; border: 1px solid #1e5c39; }
  .banner.price_changed { background: #3a2a05; color: #fbbf24; border: 1px solid #6b4e0c; }
  .banner.inventory_unavailable, .banner.expired { background: #3a1414; color: #f87171; border: 1px solid #6b1f1f; }
  .banner.payment_failed { background: #3a1414; color: #f87171; border: 1px solid #6b1f1f; }
  .banner.completing, .banner.payment_pending { background: #0e2a3a; color: #60a5fa; border: 1px solid #164a63; }
  .banner.completed { background: #113321; color: #4ade80; border: 1px solid #1e5c39; }
  button, .btn { font: inherit; font-weight: 700; border-radius: 10px; padding: 12px 18px; border: 0; cursor: pointer; width: 100%; margin-top: 8px; display: block; text-align: center; text-decoration: none; }
  .btn-primary { background: #ffd400; color: #14151a; }
  .btn-secondary { background: #24262c; color: #f4f4f6; }
  .btn-ghost { background: transparent; color: #9aa0aa; border: 1px solid #33353c; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .row { display: flex; gap: 10px; }
  .row > * { flex: 1; }
  code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #9aa0aa; word-break: break-all; }
  .meter { font-size: 13px; color: #9aa0aa; margin-top: 6px; }
  ul.plain { list-style: none; padding: 0; margin: 0; }
  .listing { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .footer-note { font-size: 12px; color: #676b76; margin-top: 24px; text-align: center; }
  .mobile-shell { max-width: 380px; margin: 40px auto; border: 10px solid #1a1b1f; border-radius: 36px; background: #000; padding: 6px; }
  .mobile-screen { background: #0b0c10; border-radius: 28px; padding: 22px 18px 28px; min-height: 560px; }
  .mobile-notch { width: 90px; height: 18px; background: #000; border-radius: 12px; margin: 0 auto 14px; }
  .full-takeover { text-align: center; padding: 60px 10px; }
  .full-takeover .icon { font-size: 48px; margin-bottom: 12px; }
  table.events { width: 100%; border-collapse: collapse; font-size: 12px; }
  table.events th, table.events td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #24262c; }
  input[type=number], input[type=text] { background: #0b0c10; border: 1px solid #33353c; color: #f4f4f6; border-radius: 8px; padding: 10px; width: 100%; }
  label { font-size: 13px; color: #9aa0aa; display: block; margin-bottom: 4px; }
`;

function layout({ title, body, script }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${CRITICAL_CSS}</style>
</head>
<body>
<div class="wrap">
${body}
</div>
${script ? `<script defer src="${script}"></script>` : ''}
</body>
</html>`;
}

const STATUS_COPY = {
  active: { label: 'Ready to check out', tone: 'active' },
  price_changed: { label: 'Price changed since you started', tone: 'price_changed' },
  inventory_unavailable: { label: 'These tickets are no longer available', tone: 'inventory_unavailable' },
  completing: { label: 'Processing your payment…', tone: 'completing' },
  payment_failed: { label: "Payment didn't go through", tone: 'payment_failed' },
  completed: { label: "You're going! Order confirmed", tone: 'completed' },
  expired: { label: 'This checkout session expired', tone: 'expired' },
};

function statusBanner(session) {
  const copy = STATUS_COPY[session.status] || { label: session.status, tone: 'active' };
  let extra = '';
  if (session.status === 'price_changed') {
    extra = `<div class="muted" style="margin-top:6px;">
      <span class="price-old">${money(session.priceAtCreationCents)}</span>
      <strong>${money(session.currentPriceCents)}</strong>
      ${session.currentPriceCents > session.priceAtCreationCents ? 'now &mdash; review before continuing.' : 'now &mdash; good news, it dropped.'}
    </div>`;
  }
  if (session.status === 'completed') {
    extra = `<div class="muted" style="margin-top:6px;">Order <span class="mono">${session.orderId}</span></div>`;
  }
  return `<div class="banner ${copy.tone}" data-role="status-banner" data-status="${session.status}">${copy.label}${extra}</div>`;
}

function actionButtons(session, { surface, returnTo }) {
  const id = session.id;
  const rt = encodeURIComponent(returnTo || `/checkout/${id}`);
  const idempotencyKey = `${id}-v${session.version}`;

  if (session.status === 'price_changed') {
    return `<form method="POST" action="/checkout/${id}/acknowledge-price?surface=${surface}&redirect=${rt}" data-action="acknowledge-price">
      <button type="submit" class="btn-primary">Accept new price &amp; continue</button>
    </form>`;
  }
  if (session.status === 'payment_failed') {
    return `<form method="POST" action="/checkout/${id}/retry?surface=${surface}&redirect=${rt}" data-action="retry">
      <button type="submit" class="btn-primary">Retry payment</button>
    </form>`;
  }
  if (session.status === 'inventory_unavailable' || session.status === 'expired') {
    return `<a class="btn btn-secondary" href="/">Browse other tickets</a>`;
  }
  if (session.status === 'completed') {
    return `<a class="btn btn-secondary" href="/">Back to browse</a>`;
  }
  return `<form method="POST" action="/checkout/${id}/complete?surface=${surface}&redirect=${rt}" data-action="complete" data-version="${session.version}">
    <input type="hidden" name="version" value="${session.version}" />
    <input type="hidden" name="idempotencyKey" value="${idempotencyKey}" />
    <button type="submit" class="btn-primary" data-role="complete-btn">Complete purchase &middot; ${money(session.currentPriceCents * session.quantity)}</button>
  </form>`;
}

function renderHome(listings) {
  const rows = listings.map((l) => {
    const soldOut = l.soldOut || l.soldQty >= l.totalQty;
    return `<div class="card listing">
      <div>
        <div class="event-title">${l.eventName}</div>
        <div class="muted">${l.venue} &middot; ${fmtDate(l.eventDate)}</div>
        <div class="muted">Sec ${l.section} Row ${l.row} &middot; ${l.totalQty - l.soldQty - l.heldQty} left</div>
        <div class="price">${money(l.priceCents)}</div>
      </div>
      <div style="width:140px;">
        ${soldOut
          ? `<button disabled class="btn-secondary">Sold out</button>`
          : `<form method="POST" action="/checkout/start"><input type="hidden" name="listingId" value="${l.id}" />
              <button type="submit" class="btn-primary">Buy</button></form>`}
      </div>
    </div>`;
  }).join('\n');

  return layout({
    title: 'Gametime — Checkout Continuity Prototype',
    body: `
      <div class="brand">🎟️ gametime</div>
      <div class="card">
        <strong>Checkout-continuity prototype.</strong>
        <div class="muted" style="margin-top:6px;">Start a purchase here, then resume it from the simulated mobile surface or a second tab. Use <a href="/admin">/admin</a> to trigger price changes, sell-outs, or payment failures while a session is open.</div>
      </div>
      ${rows}
    `,
  });
}

function renderCheckout(session, listing, { surface = 'web' } = {}) {
  const deepLink = `gametime://checkout/${session.id}`;
  const mobileUrl = `/mobile/${session.id}`;
  return layout({
    title: `Checkout — ${listing.eventName}`,
    script: '/checkout.client.js',
    body: `
      <div class="brand">🎟️ gametime <span class="muted" style="font-weight:400;font-size:13px;">web checkout</span></div>
      ${statusBanner(session)}
      <div class="card" data-role="checkout-card" data-session-id="${session.id}">
        <div class="event-title">${listing.eventName}</div>
        <div class="muted">${listing.venue} &middot; ${fmtDate(listing.eventDate)}</div>
        <div class="muted">Sec ${listing.section} Row ${listing.row} &middot; Qty ${session.quantity}</div>
        <div class="price" data-role="price">${money(session.currentPriceCents * session.quantity)}</div>
        <div class="meter" data-role="expiry" data-expires-at="${session.expiresAt}">Session ${session.status === 'expired' ? 'expired' : 'holds inventory until'} <span data-role="expiry-text">${new Date(session.expiresAt).toLocaleTimeString()}</span></div>
        <div data-role="actions">${actionButtons(session, { surface, returnTo: `/checkout/${session.id}` })}</div>
      </div>
      <div class="card">
        <div class="muted" style="margin-bottom:8px;"><strong>Resume on mobile</strong> — simulates opening the same session via deep link.</div>
        <div class="mono" style="margin-bottom:10px;">${deepLink}</div>
        <a class="btn btn-secondary" href="${mobileUrl}" target="_blank" rel="noopener">Open simulated mobile view →</a>
      </div>
      <div class="footer-note">session <span class="mono">${session.id}</span> &middot; v${session.version} &middot; <a href="/admin?sessionId=${session.id}&listingId=${listing.id}">simulate a state change</a></div>
    `,
  });
}

function renderMobile(session, listing, { surface = 'mobile' } = {}) {
  // Mobile treats terminal/blocking states as full-screen takeovers rather
  // than an inline banner — that's the "platform-appropriate recovery state"
  // the brief asks for: native apps interrupt, they don't footnote.
  const takeoverStates = { inventory_unavailable: '😕', expired: '⌛', payment_failed: '⚠️', completed: '🎉' };
  const isTakeover = Object.prototype.hasOwnProperty.call(takeoverStates, session.status);

  let content;
  if (isTakeover) {
    const titles = {
      inventory_unavailable: 'These tickets just sold out',
      expired: 'This deal expired',
      payment_failed: "Payment didn't go through",
      completed: "You're going!",
    };
    const subs = {
      inventory_unavailable: 'Someone else grabbed them while you were away. Prices change fast on last-minute tickets.',
      expired: 'Checkout holds are time-limited so inventory stays fair for everyone.',
      payment_failed: 'Your card wasn’t charged. You can try again.',
      completed: `Order <span class="mono">${session.orderId}</span> is confirmed. Tickets are in your wallet.`,
    };
    content = `<div class="full-takeover">
      <div class="icon">${takeoverStates[session.status]}</div>
      <div class="event-title">${titles[session.status]}</div>
      <div class="muted" style="margin-top:8px;">${subs[session.status]}</div>
      ${session.status === 'payment_failed'
        ? `<form method="POST" action="/checkout/${session.id}/retry?surface=${surface}&redirect=${encodeURIComponent(`/mobile/${session.id}`)}"><button class="btn-primary" style="margin-top:20px;">Retry payment</button></form>`
        : `<a class="btn btn-primary" style="margin-top:20px;" href="/">Browse tickets</a>`}
    </div>`;
  } else {
    content = `
      ${statusBanner(session)}
      <div class="event-title">${listing.eventName}</div>
      <div class="muted">${listing.venue} &middot; ${fmtDate(listing.eventDate)}</div>
      <div class="price" data-role="price">${money(session.currentPriceCents * session.quantity)}</div>
      <div class="meter" data-role="expiry" data-expires-at="${session.expiresAt}">Holds until <span data-role="expiry-text">${new Date(session.expiresAt).toLocaleTimeString()}</span></div>
      <div data-role="actions">${actionButtons(session, { surface, returnTo: `/mobile/${session.id}` })}</div>
    `;
  }

  return layout({
    title: `Gametime — Mobile · ${listing.eventName}`,
    script: '/mobile.client.js',
    body: `
      <div class="mobile-shell" data-role="checkout-card" data-session-id="${session.id}">
        <div class="mobile-screen">
          <div class="mobile-notch"></div>
          <div class="muted" style="text-align:center;margin-bottom:10px;">opened via deep link</div>
          ${content}
        </div>
      </div>
      <div class="footer-note">simulated mobile surface &middot; session <span class="mono">${session.id}</span> &middot; v${session.version}</div>
    `,
  });
}

function renderAdmin(listings, { events = [], prefillSessionId = '', prefillListingId = '' } = {}) {
  const listingRows = listings.map((l) => `<div class="card">
    <div class="event-title">${l.eventName}</div>
    <div class="muted">current price ${money(l.priceCents)} &middot; ${l.soldOut ? 'SOLD OUT' : `${l.totalQty - l.soldQty - l.heldQty} left (${l.heldQty} held)`}</div>
    <div class="row" style="margin-top:10px;">
      <form method="POST" action="/api/admin/listings/${l.id}/price-form">
        <label>New price ($)</label>
        <input type="text" name="price" value="${(l.priceCents / 100).toFixed(2)}" />
        <button class="btn-secondary" type="submit">Change price</button>
      </form>
      <form method="POST" action="/api/admin/listings/${l.id}/sell-out-form">
        <label>&nbsp;</label>
        <button class="btn-secondary" type="submit" style="margin-top:0;">Mark sold out</button>
      </form>
    </div>
  </div>`).join('\n');

  const eventRows = events.slice(-40).reverse().map((e) => `<tr>
    <td>${new Date(e.ts).toLocaleTimeString()}</td>
    <td>${e.type}</td>
    <td class="mono">${e.sessionId || ''}</td>
    <td>${e.surface || ''}</td>
  </tr>`).join('\n');

  return layout({
    title: 'Gametime — Admin / Simulation Console',
    body: `
      <div class="brand">🎟️ gametime <span class="muted" style="font-weight:400;font-size:13px;">admin / simulation console</span></div>
      <div class="card">
        <div class="muted">Trigger the backend-truth changes a real inventory/pricing/payments system would push. Open a checkout session in another tab, then use these controls and refresh — or just wait for the tab's poll — to watch it react.</div>
      </div>
      <div class="card">
        <div class="event-title" style="font-size:16px;">Session controls</div>
        <form method="POST" action="/api/admin/sessions/session-action-form" class="row" style="margin-top:10px;">
          <div>
            <label>Session ID</label>
            <input type="text" name="sessionId" value="${prefillSessionId}" placeholder="cs_..." />
          </div>
        </form>
        <div class="row">
          <form method="POST" action="/api/admin/sessions/force-payment-failure-form">
            <input type="hidden" name="sessionId" value="${prefillSessionId}" />
            <button class="btn-secondary" type="submit">Force next payment to fail</button>
          </form>
          <form method="POST" action="/api/admin/sessions/expire-now-form">
            <input type="hidden" name="sessionId" value="${prefillSessionId}" />
            <button class="btn-secondary" type="submit">Expire now</button>
          </form>
        </div>
        <div class="muted" style="margin-top:8px;">Tip: paste the session id from the checkout page footer, or arrive here via the "simulate a state change" link on a checkout page.</div>
      </div>
      <div class="event-title" style="font-size:16px;margin:20px 0 8px;">Listings</div>
      ${listingRows}
      <div class="event-title" style="font-size:16px;margin:20px 0 8px;">Recent instrumentation events</div>
      <div class="card">
        <table class="events">
          <thead><tr><th>time</th><th>event</th><th>session</th><th>surface</th></tr></thead>
          <tbody>${eventRows || '<tr><td colspan="4" class="muted">No events yet.</td></tr>'}</tbody>
        </table>
      </div>
    `,
  });
}

module.exports = { renderHome, renderCheckout, renderMobile, renderAdmin, money };
