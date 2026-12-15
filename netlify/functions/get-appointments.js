// Pulls real appointments from Supabase within a date range, for the
// admin panel's Schedule view. Replaces cal-bookings.js entirely — this
// reads from our own database, not Cal.com.
//
// Also computes, per appointment:
//  - collected: deposit_amount + sum of any payments rows linked to this
//    appointment via appointment_id. This is the single number the
//    Schedule tab needs to know "how much has this booking collected so
//    far" — it never has to add up Stripe charges itself.
//  - card: the client's saved card (brand/last4), looked up live from
//    Stripe via their stripe_customer_id, so Complete Payment / Edit /
//    Cancel modals can show "card on file ending in ####" without us
//    storing card details ourselves.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json'
};

// `from`/`to` are Chicago-local calendar dates picked in the Schedule tab's
// date range. Converting them to UTC bounds with a bare 'Z' suffix (treating
// the date string as if it were already UTC) is off by Chicago's offset —
// it would miss appointments in the last few hours of each Chicago day and
// wrongly include ones from the evening before. Go through actual
// Chicago-wall-clock conversion instead, same as get-availability.js.
function getChicagoOffsetMinutes(utcDate) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', timeZoneName: 'shortOffset' });
  const tzPart = dtf.formatToParts(utcDate).find(p => p.type === 'timeZoneName').value; // e.g. "GMT-6"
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

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  const suppliedPassword = event.headers['x-admin-password'];
  const realPassword = process.env.ADMIN_PASSWORD;
  if (!realPassword) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' }) };
  }
  if (!suppliedPassword || suppliedPassword !== realPassword) {
    return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }

  const { from, to } = event.queryStringParameters || {};
  if (!from || !to) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required params: from, to' }) };
  }

  const headers = {
    'apikey': SUPABASE_SECRET_KEY,
    'Authorization': `Bearer ${SUPABASE_SECRET_KEY}`
  };

  try {
    const fromIso = chicagoWallTimeToUtc(from, '00:00').toISOString();
    const toIso = chicagoWallTimeToUtc(to, '23:59').toISOString();

    // 'expired' holds are abandoned checkouts, not real appointments —
    // excluded entirely rather than shown as clutter.
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?start_time=gte.${encodeURIComponent(fromIso)}&start_time=lte.${encodeURIComponent(toIso)}&status=neq.expired&order=start_time.asc`,
      { headers }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to read appointments');

    // Sum any payments linked to these appointments, so "collected so far"
    // = deposit_amount + this sum, with no need to touch Stripe here.
    const collectedByAppt = {};
    if (data.length > 0) {
      const idList = data.map(a => `"${a.id}"`).join(',');
      const payRes = await fetch(
        `${SUPABASE_URL}/rest/v1/payments?appointment_id=in.(${idList})&select=appointment_id,amount`,
        { headers }
      );
      const payData = await payRes.json();
      if (payRes.ok && Array.isArray(payData)) {
        payData.forEach(p => {
          if (!p.appointment_id) return;
          collectedByAppt[p.appointment_id] = (collectedByAppt[p.appointment_id] || 0) + Number(p.amount || 0);
        });
      }
      // If this fails we just fall back to "collected = deposit only" below
      // rather than failing the whole Schedule load over it.
    }

    // Look up each client's saved card from Stripe (brand/last4 only) so
    // the Schedule tab can show "card on file ending in ####". Best-effort —
    // if STRIPE_SECRET_KEY isn't set, or a particular lookup fails, that
    // appointment just shows no card info instead of breaking the page.
    const secretKey = process.env.STRIPE_SECRET_KEY;
    const cardCache = {};
    async function getCard(customerId) {
      if (!customerId || !secretKey) return null;
      if (cardCache[customerId] !== undefined) return cardCache[customerId];
      try {
        const authHeader = 'Basic ' + Buffer.from(secretKey + ':').toString('base64');
        const pmRes = await fetch(`https://api.stripe.com/v1/payment_methods?customer=${customerId}&type=card&limit=1`, {
          headers: { Authorization: authHeader }
        });
        const pmData = await pmRes.json();
        const pm = pmRes.ok && pmData.data && pmData.data[0];
        const card = pm ? { brand: pm.card.brand, last4: pm.card.last4 } : null;
        cardCache[customerId] = card;
        return card;
      } catch {
        cardCache[customerId] = null;
        return null;
      }
    }

    // Shaped to closely match what the admin panel already expects, to
    // keep the front-end rendering logic largely unchanged.
    const appointments = await Promise.all(data.map(async appt => ({
      uid: appt.id,
      eventType: appt.service_slug,
      title: appt.service_name,
      start: appt.start_time,
      end: appt.end_time,
      status: appt.status, // 'pending' | 'confirmed' | 'expired' | 'logged' | 'cancelled' | 'no_show'
      attendeeName: `${appt.client_first_name || ''} ${appt.client_last_name || ''}`.trim(),
      attendeeEmail: appt.client_email,
      noShow: appt.status === 'no_show',
      totalPrice: appt.total_price,
      depositAmount: appt.deposit_amount,
      collected: Math.round(((appt.deposit_amount || 0) + (collectedByAppt[appt.id] || 0)) * 100) / 100,
      notes: appt.notes || '',
      card: await getCard(appt.stripe_customer_id)
    })));

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ bookings: appointments }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
