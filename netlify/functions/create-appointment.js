const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const HOLD_MINUTES = 10;

exports.handler = async (event) => {
  try {
    const body = JSON.parse(event.body);
    const { startTime, serviceSlug, firstName, lastName, email, phone } = body;

    if (!startTime || !serviceSlug || !email) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing required fields' }) };
    }

    // Price, name and duration come from OUR OWN services table, never from
    // the browser — otherwise anyone could edit the request in dev tools and
    // book an expensive service for a penny deposit. The slug is the only
    // thing we trust from the client, and even that just selects a row;
    // it doesn't carry any price information itself.
    const svcRes = await fetch(`${SUPABASE_URL}/rest/v1/services?slug=eq.${encodeURIComponent(serviceSlug)}&select=name,price,duration&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const svcRows = await svcRes.json();
    if (!svcRes.ok || !Array.isArray(svcRows) || svcRows.length === 0) {
      return { statusCode: 400, body: JSON.stringify({ error: 'That service is no longer available — please refresh and pick again.' }) };
    }
    const svc = svcRows[0];
    const serviceName = svc.name;
    const durationMinutes = svc.duration;
    const totalPrice = Number(svc.price);
    const depositAmount = Math.round(totalPrice * 0.5 * 100) / 100;

    // Self-clean stale pending holds first, so an abandoned hold on this
    // exact slot doesn't wrongly block this new booking.
    const nowIso = new Date().toISOString();
    await fetch(`${SUPABASE_URL}/rest/v1/appointments?status=eq.pending&expires_at=lt.${nowIso}`, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'expired' })
    });

    const start = new Date(startTime);
    const end = new Date(start.getTime() + durationMinutes * 60000);
    const expiresAt = new Date(Date.now() + HOLD_MINUTES * 60000);

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        service_slug: serviceSlug,
        service_name: serviceName,
        total_price: totalPrice,
        deposit_amount: depositAmount,
        client_first_name: firstName,
        client_last_name: lastName,
        client_email: email,
        client_phone: phone,
        status: 'pending',
        expires_at: expiresAt.toISOString()
      })
    });

    if (!insertRes.ok) {
      const errBody = await insertRes.json().catch(() => ({}));
      // Postgres exclusion-constraint violation = a genuine, structural
      // double-booking caught by the database itself.
      if (errBody.code === '23P01') {
        return {
          statusCode: 409,
          body: JSON.stringify({ error: 'That time was just booked by someone else. Please pick a different time.' })
        };
      }
      return { statusCode: 500, body: JSON.stringify({ error: errBody.message || 'Could not create appointment.' }) };
    }

    const created = await insertRes.json();
    const row = Array.isArray(created) ? created[0] : created;

    return {
      statusCode: 200,
      body: JSON.stringify({ appointmentId: row.id, expiresAt: expiresAt.toISOString() })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
