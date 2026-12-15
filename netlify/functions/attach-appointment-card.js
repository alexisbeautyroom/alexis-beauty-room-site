// Admin-only: finishes saving a card onto a manually-created appointment,
// after the browser has confirmed the SetupIntent with Stripe (card entered
// into a Stripe Elements field — never touches our server). Called right
// after admin-create-appointment.js when the admin used the optional
// "Save a card on file" step in the Add Appointment modal.
//
// Never trusts the browser's word that the card was actually saved —
// verifies the SetupIntent directly with Stripe first (same pattern as
// confirm-appointment.js verifying a deposit PaymentIntent), so a stale or
// forged id can't attach a card that was never really confirmed.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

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
  const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }
  if (!STRIPE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing STRIPE_SECRET_KEY environment variable' }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }
  const { appointmentId, setupIntentId, customerId } = body;
  if (!appointmentId || !setupIntentId || !customerId) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing appointmentId, setupIntentId, or customerId' }) };
  }

  try {
    const siRes = await fetch(`https://api.stripe.com/v1/setup_intents/${setupIntentId}`, {
      headers: { Authorization: 'Basic ' + Buffer.from(STRIPE_SECRET_KEY + ':').toString('base64') }
    });
    const siData = await siRes.json();
    if (!siRes.ok) {
      return { statusCode: 402, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not verify that card with Stripe.' }) };
    }
    if (siData.status !== 'succeeded' || siData.customer !== customerId) {
      return { statusCode: 402, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That card was not actually saved yet — please try again.' }) };
    }

    const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}`, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({ stripe_customer_id: customerId })
    });
    const updated = await patchRes.json().catch(() => []);
    if (!patchRes.ok || !Array.isArray(updated) || updated.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Appointment not found.' }) };
    }

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
