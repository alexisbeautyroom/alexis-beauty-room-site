const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

exports.handler = async (event) => {
  try {
    const { appointmentId, paymentIntentId, customerId } = JSON.parse(event.body);
    if (!appointmentId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing appointmentId' }) };
    }

    // Only flips the row if it is STILL pending — if the 10-minute hold
    // already expired and got swept to 'expired', this does nothing and
    // we return 410 so the client knows to re-book instead of assuming
    // it worked.
    //
    // Also stores the deposit's PaymentIntent id and Stripe customer id on
    // the row (when passed) so the admin Schedule tab can later look up the
    // client's saved card (via customerId) and refund the exact original
    // charge if needed (via paymentIntentId) — rather than guessing.
    const patchBody = { status: 'confirmed', expires_at: null };
    if (paymentIntentId) patchBody.stripe_payment_intent_id = paymentIntentId;
    if (customerId) patchBody.stripe_customer_id = customerId;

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
        body: JSON.stringify(patchBody)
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
