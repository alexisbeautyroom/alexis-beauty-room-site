// Admin-only: starts saving a card on file for a client the admin is
// booking manually (phone/walk-in), WITHOUT charging anything. Used by the
// "+ Add Appointment" modal's optional "Save a card on file" step.
//
// Mirrors create-deposit-intent.js's find-or-create-Stripe-Customer
// pattern, but creates a SetupIntent (save a card, no charge) instead of a
// PaymentIntent (charge + optionally save a card) — this is a $0 action.
// The actual card number is entered by the admin into a Stripe Elements
// card field in the browser and never touches our server, same as the
// public booking page's deposit flow.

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

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing STRIPE_SECRET_KEY environment variable' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const email = String(payload.email || '').trim();
  const name = String(payload.name || '').trim();
  const appointmentId = payload.appointmentId;
  if (!email) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required field: email' }) };
  }

  const authHeader = 'Basic ' + Buffer.from(secretKey + ':').toString('base64');

  try {
    // Reuse an existing Stripe Customer for this email if there is one
    // (e.g. they'd already booked online before) rather than creating a
    // duplicate — same lookup create-deposit-intent.js does.
    const searchRes = await fetch(`https://api.stripe.com/v1/customers?email=${encodeURIComponent(email)}&limit=1`, {
      headers: { Authorization: authHeader }
    });
    const searchData = await searchRes.json();
    let customerId = (searchData.data && searchData.data[0] && searchData.data[0].id) || null;

    if (!customerId) {
      const createParams = new URLSearchParams({ email });
      if (name) createParams.append('name', name);
      const custRes = await fetch('https://api.stripe.com/v1/customers', {
        method: 'POST',
        headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: createParams.toString()
      });
      const custData = await custRes.json();
      if (!custRes.ok) throw new Error((custData.error && custData.error.message) || 'Failed to create customer');
      customerId = custData.id;
    }

    const siParams = new URLSearchParams({
      customer: customerId,
      'payment_method_types[]': 'card',
      usage: 'off_session'
    });
    if (appointmentId) siParams.append('metadata[appointment_id]', appointmentId);
    siParams.append('metadata[source]', 'admin_manual_card');

    const siRes = await fetch('https://api.stripe.com/v1/setup_intents', {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: siParams.toString()
    });
    const siData = await siRes.json();
    if (!siRes.ok) throw new Error((siData.error && siData.error.message) || 'Failed to start saving this card');

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ clientSecret: siData.client_secret, setupIntentId: siData.id, customerId })
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
