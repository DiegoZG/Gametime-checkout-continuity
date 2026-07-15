'use strict';

// Stub inventory. In a real system this comes from the inventory/pricing
// service; here it's just enough shape to exercise the checkout flow.
module.exports = [
  {
    id: 'evt_lakers',
    eventName: 'Los Angeles Lakers vs. Golden State Warriors',
    venue: 'Crypto.com Arena',
    eventDate: '2026-07-18T19:30:00-07:00',
    section: '112',
    row: 'F',
    priceCents: 18900,
    totalQty: 6,
  },
  {
    id: 'evt_roan',
    eventName: 'Chappell Roan — The Rise and Fall Tour',
    venue: 'SoFi Stadium',
    eventDate: '2026-07-20T20:00:00-07:00',
    section: 'GA',
    row: '-',
    priceCents: 24900,
    totalQty: 4,
  },
  {
    id: 'evt_mulaney',
    eventName: 'John Mulaney: Live',
    venue: 'The Wiltern',
    eventDate: '2026-07-16T19:00:00-07:00',
    section: 'Orch',
    row: 'C',
    priceCents: 8900,
    totalQty: 8,
  },
];
