// Handles the Schedule tab's combined "Cancel / No-show" action.
//
// Body: {
//   appointmentId,
//   reason,        // 'cancelled' | 'no_show'
//   outcome,       // 'apply_fee' | 'refund'
//   refundMethod   // only when outcome === 'refund':
//                  // 'refund_card' | 'refund_cash' | 'refund_zelle' | 'refund_other'
// }
//
// Site policy: the 50% deposit IS the cancellation/no-show fee — keeping
// it needs no new charge, since it was already collected at booking. The
// admin can still choose to refund it instead (her call, case by case).
//
// 'refund_card' actually refunds the original deposit charge in Stripe
// (so it drops off stripe-transactions.js's live pull on its own, since
// that only shows paid-and-not-refunded charges) and logs a matching
// negative entry so Earnings reflects the refund. The other refund
// options are log-only (money already handed back some other way) — the
// original deposit charge keeps showing via the live pull, and this
// negative manual entry nets it out to zero, which is the correct picture.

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
    const { appointmentId, reason, outcome, refundMethod } = body;
    if (!appointmentId || !['cancelled', 'no_show'].includes(reason) || !['apply_fee', 'refund'].includes(outcome)) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing or invalid fields' }) };
    }

    const apptRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&select=*`, { headers: sbHeaders });
    const apptRows = await apptRes.json();
    if (!apptRes.ok || !Array.isArray(apptRows) || apptRows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Appointment not found' }) };
    }
    const appt = apptRows[0];

    // What's actually been collected so far (normally just the deposit,
    // but computed the same robust way as everywhere else).
    const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?appointment_id=eq.${appointmentId}&select=amount`, { headers: sbHeaders });
    const payRows = await payRes.json();
    const loggedSum = (payRes.ok && Array.isArray(payRows)) ? payRows.reduce((s, r) => s + Number(r.amount || 0), 0) : 0;
    const collected = Math.round((Number(appt.deposit_amount || 0) + loggedSum) * 100) / 100;

    if (outcome === 'refund' && collected > 0) {
      if (refundMethod === 'refund_card') {
        if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
        if (!appt.stripe_payment_intent_id) throw new Error("This appointment has no stored deposit charge to refund — refund it directly in Stripe, then mark this cancelled/no-show manually.");

        const refundParams = new URLSearchParams({
          payment_intent: appt.stripe_payment_intent_id,
          amount: String(Math.round(collected * 100)),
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
      }

      const loggedMethod = refundMethod === 'refund_cash' ? 'cash' : refundMethod === 'refund_zelle' ? 'zelle' : 'card';
      const payLogRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
        method: 'POST',
        headers: sbHeaders,
        body: JSON.stringify({
          date: appt.start_time.slice(0, 10),
          first_name: appt.client_first_name,
          last_name: appt.client_last_name,
          services: [appt.service_name],
          amount: -collected,
          method: loggedMethod,
          appointment_id: appointmentId
        })
      });
      if (!payLogRes.ok) throw new Error('The refund went through, but logging it failed — record it manually.');
    }
    // outcome === 'apply_fee': nothing to log — the deposit charge already
    // shows up on its own via stripe-transactions.js's live Stripe pull.

    const updateRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify({ status: reason })
    });
    if (!updateRes.ok) throw new Error('The outcome was recorded, but updating the appointment status failed.');

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
