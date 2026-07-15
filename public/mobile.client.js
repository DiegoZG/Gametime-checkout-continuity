// Progressive enhancement only. Every action on this page already works via
// plain <form> POSTs + server redirects (see server.js) with no JS at all.
// This script adds two things JS is good at: a live countdown, and picking
// up state changes that happen on *another* surface (mobile tab, or the
// admin console simulating a price change / sell-out) without the fan
// having to manually refresh.
(function () {
  var SURFACE = "mobile";
  var card = document.querySelector('[data-role="checkout-card"]');
  if (!card) return;
  var sessionId = card.getAttribute('data-session-id');
  var knownVersion = null;

  function fetchLatest() {
    fetch('/api/checkout/sessions/' + sessionId + '?surface=' + SURFACE)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.session) return;
        if (knownVersion === null) { knownVersion = data.session.version; return; }
        if (data.session.version !== knownVersion) {
          // Backend state moved (price changed, sold out, expired, or
          // completed from another surface) — reload to get the fresh
          // server-rendered view rather than trying to patch the DOM by hand.
          window.location.reload();
        }
      })
      .catch(function () { /* offline/poll hiccup: try again next tick */ });
  }

  function tickExpiry() {
    var el = document.querySelector('[data-role="expiry"]');
    var textEl = document.querySelector('[data-role="expiry-text"]');
    if (!el || !textEl) return;
    var expiresAt = Number(el.getAttribute('data-expires-at'));
    var remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      textEl.textContent = 'expired';
      fetchLatest();
      return;
    }
    var s = Math.floor(remainingMs / 1000);
    var m = Math.floor(s / 60);
    var rem = s % 60;
    textEl.textContent = m + 'm ' + (rem < 10 ? '0' : '') + rem + 's remaining';
  }

  fetchLatest();
  tickExpiry();
  setInterval(fetchLatest, 2500);
  setInterval(tickExpiry, 1000);
})();
