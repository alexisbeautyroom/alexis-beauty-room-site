const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

exports.handler = async (event) => {
  try {
    const { appointmentId } = JSON.parse(event.body);
    if (!appointmentId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing appointmentId' }) };
    }

    // Only flips the row if it is STILL pending — if the 10-minute hold
    // already expired and got swept to 'expired', this does nothing and
    // we return 410 so the client knows to re-book instead of assuming
    // it worked.
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&status=eq.pending`,
      {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_SECRET_KEY,
          Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify({ status: 'confirmed', expires_at: null })
      }
    );

    const updated = await res.json().catch(() => []);

    if (!res.ok || !Array.isArray(updated) || updated.length === 0) {
      return { statusCode: 410, body: JSON.stringify({ error: 'This hold has expired.' }) };
    }

    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
