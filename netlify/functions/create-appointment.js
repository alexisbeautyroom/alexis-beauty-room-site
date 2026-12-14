const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const HOLD_MINUTES = 10;

exports.handler = async (event) => {
  try {
    const body = JSON.parse(event.body);
    const {
      startTime, durationMinutes, serviceSlug, serviceName,
      totalPrice, depositAmount, firstName, lastName, email, phone
    } = body;

    if (!startTime || !durationMinutes || !serviceName || !email) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing required fields' }) };
    }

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
