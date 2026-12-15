// Handles the Schedule tab's "Add Appointment" button — lets the admin
// manually book a client (phone call, walk-in, special case) for ANY date,
// with no 4-week limit like the public booking page has. Creates the
// appointment as already 'confirmed' (there's no async payment step to wait
// on here — she's booking this in one sitting), with an optional deposit
// logged if she already collected one some other way (cash, Zelle, a card
// reader elsewhere). This never touches Stripe directly, so an appointment
// made this way has no card on file — Complete Payment/Edit already handle
// that gracefully ("no saved card, settle manually").
//
// Body: {
//   firstName, lastName, email, phone, notes,
//   startTime,                 // ISO string
//   durationMinutes,
//   serviceName, serviceSlug,  // comma-joined if multiple services
//   services,                  // array of service-name strings, for the payments log
//   totalPrice,
//   depositAmount, depositMethod  // depositMethod: 'cash' | 'zelle' | 'card_logged'; amount 0 = none
// }
//
// Trusts the admin's price/duration the same way Complete Payment and Edit
// already do — this is an admin-only action, not public-facing.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

// The payments table's `date` column is meant to be the Chicago-local
// calendar date of the appointment, so it lines up with how Earnings groups
// everything else by day. Slicing the raw UTC start_time instead would put
// any evening appointment (after 6pm CST / 7pm CDT) one day later than it
// actually is.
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
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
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

  const sbHeaders = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };

  try {
    const body = JSON.parse(event.body || '{}');
    const {
      firstName, lastName, email, phone, notes,
      startTime, durationMinutes, serviceName, serviceSlug, services,
      totalPrice, depositAmount, depositMethod
    } = body;

    if (!firstName || !startTime || !serviceName || !totalPrice) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required fields' }) };
    }

    const start = new Date(startTime);
    if (isNaN(start.getTime())) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid startTime' }) };
    }
    const duration = parseInt(durationMinutes, 10) || 60;
    const end = new Date(start.getTime() + duration * 60000);
    const deposit = parseFloat(depositAmount) || 0;

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify({
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        service_slug: serviceSlug || null,
        service_name: serviceName,
        total_price: totalPrice,
        deposit_amount: deposit,
        client_first_name: firstName,
        client_last_name: lastName || null,
        client_email: email || null,
        client_phone: phone || null,
        status: 'confirmed',
        notes: notes || null
      })
    });

    if (!insertRes.ok) {
      const errBody = await insertRes.json().catch(() => ({}));
      if (errBody.code === '23P01') {
        return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That time overlaps another appointment. Please pick a different time.' }) };
      }
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not add appointment.' }) };
    }

    const created = await insertRes.json();
    const row = Array.isArray(created) ? created[0] : created;

    // Log a deposit payment if one was actually collected — same shape the
    // rest of the app already uses for manually-logged payments.
    if (deposit > 0) {
      const method = depositMethod === 'zelle' ? 'zelle' : depositMethod === 'card_logged' ? 'card' : 'cash';
      const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
        method: 'POST',
        headers: sbHeaders,
        body: JSON.stringify({
          date: toChicagoDateStr(start),
          first_name: firstName,
          last_name: lastName || null,
          services: Array.isArray(services) && services.length ? services : [serviceName],
          amount: deposit,
          method,
          appointment_id: row.id
        })
      });
      if (!payRes.ok) {
        // The appointment itself is already saved — don't fail the whole
        // request over a logging hiccup, just tell her to check it.
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, appointmentId: row.id, warning: 'Appointment added, but logging the deposit failed — please log it manually from Complete Payment.' }) };
      }
    }

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, appointmentId: row.id }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
