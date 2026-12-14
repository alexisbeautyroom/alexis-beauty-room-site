// Handles the Schedule tab's "Complete Payment" action.
//
// Body: {
//   appointmentId,
//   finalTotal,   // the locked-in total once the admin confirms services
//   amount,       // always a positive number
//   mode,         // 'charge' | 'refund'
//   method,       // charge: cash | zelle | charge_card | card_logged
//                 // refund: refund_card | refund_cash | refund_zelle | refund_other
//   services      // array of service-name strings, for the payments log
// }
//
// Rule locked in with the business owner: the deposit itself never
// changes. This only ever moves the running remainder (new total minus
// what's already been collected), and it's the only place (besides Edit
// Completed and Cancel/No-show) that's allowed to move real money.
//
// A real Stripe charge/refund (charge_card / refund_card) is tagged with
// metadata.source = 'admin_action' so stripe-transactions.js's live Stripe
// pull skips it — it's already being recorded below in the payments table,
// so showing it a second time via the live pull would double-count it.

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

  const sbHeaders = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation'
  };
  const stripeAuth = STRIPE_SECRET_KEY ? 'Basic ' + Buffer.from(STRIPE_SECRET_KEY + ':').toString('base64') : null;

  try {
    const body = JSON.parse(event.body || '{}');
    const { appointmentId, finalTotal, amount, mode, method, services } = body;
    if (!appointmentId || !amount || amount <= 0 || !mode || !method) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required fields' }) };
    }

    const apptRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&select=*`, { headers: sbHeaders });
    const apptRows = await apptRes.json();
    if (!apptRes.ok || !Array.isArray(apptRows) || apptRows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Appointment not found' }) };
    }
    const appt = apptRows[0];
    const serviceLabel = Array.isArray(services) && services.length ? services.join(', ') : appt.service_name;

    let loggedAmount = amount;   // positive = charge, negative = refund (payments table convention)
    let last4 = null;

    if (mode === 'charge' && method === 'charge_card') {
      if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
      if (!appt.stripe_customer_id) throw new Error('This client has no card on file to charge.');

      const pmRes = await fetch(`https://api.stripe.com/v1/payment_methods?customer=${appt.stripe_customer_id}&type=card&limit=1`, {
        headers: { Authorization: stripeAuth }
      });
      const pmData = await pmRes.json();
      const pm = pmRes.ok && pmData.data && pmData.data[0];
      if (!pm) throw new Error('No saved card found for this client.');
      last4 = pm.card.last4;

      const piParams = new URLSearchParams({
        amount: String(Math.round(amount * 100)),
        currency: 'usd',
        customer: appt.stripe_customer_id,
        payment_method: pm.id,
        off_session: 'true',
        confirm: 'true',
        description: `Charge — ${serviceLabel}`,
        'metadata[source]': 'admin_action',
        'metadata[appointment_id]': appointmentId
      });
      const piRes = await fetch('https://api.stripe.com/v1/payment_intents', {
        method: 'POST',
        headers: { Authorization: stripeAuth, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: piParams.toString()
      });
      const piData = await piRes.json();
      if (!piRes.ok) throw new Error((piData.error && piData.error.message) || 'Card charge failed');
      loggedAmount = amount;
    }

    if (mode === 'refund' && method === 'refund_card') {
      if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
      if (!appt.stripe_payment_intent_id) throw new Error("This appointment has no stored deposit charge to refund — it may predate this feature. Refund it directly in Stripe instead.");

      const refundParams = new URLSearchParams({
        payment_intent: appt.stripe_payment_intent_id,
        amount: String(Math.round(amount * 100)),
        'metadata[source]': 'admin_action',
        'metadata[appointment_id]': appointmentId
      });
      const refundRes = await fetch('https://api.stripe.com/v1/refunds', {
        method: 'POST',
        headers: { Authorization: stripeAuth, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: refundParams.toString()
      });
      const refundData = await refundRes.json();
      if (!refundRes.ok) throw new Error((refundData.error && refundData.error.message) || 'Refund failed');
      loggedAmount = -amount;
    }

    if (mode === 'refund' && method !== 'refund_card') {
      loggedAmount = -amount; // refunded cash/Zelle/elsewhere — log only, no real refund call
    }

    // Map the method down to what the payments table/admin UI already uses.
    const loggedMethod = (method === 'charge_card' || method === 'card_logged' || method === 'refund_card' || method === 'refund_other')
      ? 'card'
      : (method === 'refund_cash' ? 'cash' : method === 'refund_zelle' ? 'zelle' : method);

    const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify({
        date: appt.start_time.slice(0, 10),
        first_name: appt.client_first_name,
        last_name: appt.client_last_name,
        services: Array.isArray(services) && services.length ? services : [appt.service_name],
        amount: loggedAmount,
        method: loggedMethod,
        appointment_id: appointmentId
      })
    });
    if (!payRes.ok) {
      const payErr = await payRes.json().catch(() => ({}));
      throw new Error(payErr.message || 'Payment went through, but logging it failed — record it manually.');
    }

    // Lock in the final total (if the admin changed the checked services)
    // and mark this appointment as closed out.
    const updateFields = { status: 'logged' };
    if (finalTotal) updateFields.total_price = finalTotal;

    const updateRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify(updateFields)
    });
    if (!updateRes.ok) throw new Error('Payment was recorded, but updating the appointment status failed.');

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, last4 }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
