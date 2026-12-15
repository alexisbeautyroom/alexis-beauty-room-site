// Pulls real successful Stripe charges within a date range, formatted to match
// our internal payment record shape so they can be merged with manually-logged
// cash/Payment App records in the admin panel.
//
// NOTE: this cannot be tested until STRIPE_SECRET_KEY is actually set in
// Netlify's environment variables, which depends on her finishing Stripe's
// account verification. Until then, this returns an empty list with a note
// rather than an error, so the admin panel doesn't break while waiting on that.
//
// Charges tagged metadata.source === 'admin_action' are skipped here — those
// are charges/refunds triggered from the Schedule tab (Complete Payment,
// Edit Completed, Cancel/No-show), which are already written into the
// payments table with full appointment context. Showing them here too would
// double-count them. Only the original deposit charges (metadata.source ===
// 'deposit', or no metadata at all for anything older than this tagging)
// are meant to be picked up through this live pull.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json'
};

// `from`/`to` are Chicago-local calendar dates, and the charge date shown in
// Earnings needs to be the Chicago-local date too, so everything lines up
// with the rest of the app (same reasoning as get-appointments.js and the
// payments-table writers). A bare 'Z' suffix on the date string treats it as
// already UTC, which is off by Chicago's offset in both directions.
function getChicagoOffsetMinutes(utcDate) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', timeZoneName: 'shortOffset' });
  const tzPart = dtf.formatToParts(utcDate).find(p => p.type === 'timeZoneName').value;
  const match = tzPart.match(/GMT([+-]\d+)/);
  return (match ? parseInt(match[1], 10) : -6) * 60;
}
function chicagoWallTimeToUtc(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guessUtc = new Date(Date.UTC(y, m - 1, d, hh + 6, mm));
  const offsetMinutes = getChicagoOffsetMinutes(guessUtc);
  const utc = new Date(Date.UTC(y, m - 1, d, 0, 0));
  utc.setUTCMinutes(hh * 60 + mm - offsetMinutes);
  return utc;
}
function toChicagoDateStr(utcDate) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = dtf.formatToParts(utcDate);
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  const suppliedPassword = event.headers['x-admin-password'];
  const realPassword = process.env.ADMIN_PASSWORD;
  if (!realPassword) {
    return {
      statusCode: 500,
      headers: CORS_HEADERS,
      body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' })
    };
  }
  if (!suppliedPassword || suppliedPassword !== realPassword) {
    return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    // Stripe isn't connected yet — return an empty, non-error result so the
    // admin panel just shows $0 from Stripe rather than breaking.
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ records: [], note: 'Stripe is not connected yet (no STRIPE_SECRET_KEY set).' })
    };
  }

  const { from, to } = event.queryStringParameters || {};
  const params = new URLSearchParams({ limit: '100' });
  if (from) params.append('created[gte]', String(Math.floor(chicagoWallTimeToUtc(from, '00:00').getTime() / 1000)));
  if (to) params.append('created[lte]', String(Math.floor(chicagoWallTimeToUtc(to, '23:59').getTime() / 1000)));

  try {
    const res = await fetch(`https://api.stripe.com/v1/charges?${params.toString()}`, {
      headers: {
        'Authorization': 'Basic ' + Buffer.from(secretKey + ':').toString('base64')
      }
    });
    const data = await res.json();

    if (!res.ok) {
      return {
        statusCode: res.status,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: (data.error && data.error.message) || 'Stripe request failed' })
      };
    }

    const records = (data.data || [])
      .filter(charge => charge.paid)
      .filter(charge => !(charge.metadata && charge.metadata.source === 'admin_action'))
      // A charge that's been refunded directly in Stripe (rather than
      // through this app's own Complete Payment / Cancel / Edit buttons,
      // which already log their own offsetting entry) needs to show up as
      // its NET amount here, not its original gross amount — otherwise a
      // fully-refunded charge would overstate revenue by the full amount,
      // and a partially-refunded one (charge.refunded is only true for a
      // FULL refund) would still overstate it by whatever was refunded.
      // A charge refunded down to exactly $0 is dropped — there's nothing
      // left to show.
      .map(charge => ({ charge, netCents: charge.amount - (charge.amount_refunded || 0) }))
      .filter(({ netCents }) => netCents > 0)
      .map(({ charge, netCents }) => {
        const name = (charge.billing_details && charge.billing_details.name) || '';
        const [firstName, ...rest] = name.split(' ');
        return {
          id: 'stripe_' + charge.id,
          date: toChicagoDateStr(new Date(charge.created * 1000)),
          firstName: firstName || '',
          lastName: rest.join(' ') || '',
          services: [(charge.description || 'Card payment') + (netCents < charge.amount ? ' (partially refunded)' : '')],
          amount: netCents / 100,
          method: 'card',
          source: 'stripe'
        };
      });

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ records }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
