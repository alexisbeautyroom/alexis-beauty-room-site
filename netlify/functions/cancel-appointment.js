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

const { sendEmail, cancelNoticeCopy, emailWrapper } = require('./notify-helpers');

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

    // Claim this appointment BEFORE touching Stripe or logging anything —
    // same reasoning as complete-payment.js. The status flip only succeeds
    // if it's still 'confirmed', so two near-simultaneous Cancel/No-show
    // requests for the same appointment can't both process a refund; only
    // one wins the race on the database row.
    const claimRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&status=eq.confirmed`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify({ status: reason })
    });
    const claimedRows = await claimRes.json().catch(() => []);
    if (!claimRes.ok || !Array.isArray(claimedRows) || claimedRows.length === 0) {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This appointment was already cancelled, marked no-show, or changed — please refresh the Schedule and try again.' }) };
    }

    // What's actually been collected so far (normally just the deposit,
    // but computed the same robust way as everywhere else).
    const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?appointment_id=eq.${appointmentId}&select=amount`, { headers: sbHeaders });
    const payRows = await payRes.json();
    const loggedSum = (payRes.ok && Array.isArray(payRows)) ? payRows.reduce((s, r) => s + Number(r.amount || 0), 0) : 0;
    const collected = Math.round((Number(appt.deposit_amount || 0) + loggedSum) * 100) / 100;

    let moneyMoved = false; // once true, a failure must NOT revert the claim above
    let actualRefunded = collected;
    let shortfall = 0;

    try {

    if (outcome === 'refund' && collected > 0) {
      if (refundMethod === 'refund_card') {
        if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
        if (!appt.stripe_payment_intent_id) throw new Error("This appointment has no stored deposit charge to refund — refund it directly in Stripe, then mark this cancelled/no-show manually.");

        // appt.stripe_payment_intent_id is always the ORIGINAL deposit
        // charge. If "collected" includes money from a SEPARATE charge too
        // (a real card charge via Complete Payment, or an earlier Edit
        // correction), that extra amount isn't sitting on this charge at
        // all — asking Stripe to refund more than this one charge actually
        // holds gets rejected outright. Check what it can actually give
        // back first, so a shortfall refunds as far as it can go with a
        // clear message, instead of failing the whole cancellation.
        const piCheckRes = await fetch(`https://api.stripe.com/v1/payment_intents/${appt.stripe_payment_intent_id}?expand[]=latest_charge`, {
          headers: { Authorization: stripeAuth }
        });
        const piCheckData = await piCheckRes.json();
        if (!piCheckRes.ok) throw new Error((piCheckData.error && piCheckData.error.message) || "Couldn't verify the original charge before refunding.");
        const latestCharge = piCheckData.latest_charge;
        const refundableCents = latestCharge ? Math.max(0, (latestCharge.amount || 0) - (latestCharge.amount_refunded || 0)) : 0;
        const desiredCents = Math.round(collected * 100);

        if (refundableCents <= 0) {
          throw new Error(`This client's original deposit charge has already been fully refunded — the $${collected.toFixed(2)} needs to be settled manually (it was collected through a separate charge).`);
        }

        const actualRefundCents = Math.min(desiredCents, refundableCents);
        const refundParams = new URLSearchParams({
          payment_intent: appt.stripe_payment_intent_id,
          amount: String(actualRefundCents),
          'metadata[source]': 'admin_action',
          'metadata[appointment_id]': appointmentId
        });
        const refundRes = await fetch('https://api.stripe.com/v1/refunds', {
          method: 'POST',
          headers: {
            Authorization: stripeAuth,
            'Content-Type': 'application/x-www-form-urlencoded',
            // Tied to this appointment's one-time Cancel/No-show action —
            // safe as a fixed key since the claim above guarantees this
            // only ever runs once per appointment.
            'Idempotency-Key': `cancel-refund-${appointmentId}`
          },
          body: refundParams.toString()
        });
        const refundData = await refundRes.json();
        if (!refundRes.ok) throw new Error((refundData.error && refundData.error.message) || 'Refund failed');
        actualRefunded = actualRefundCents / 100;
        shortfall = Math.round(desiredCents - actualRefundCents) / 100;
      }
      moneyMoved = true; // real card refund, or a cash/Zelle refund already handed over in person

      const loggedMethod = refundMethod === 'refund_cash' ? 'cash' : refundMethod === 'refund_zelle' ? 'zelle' : 'card';
      const payLogRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
        method: 'POST',
        headers: sbHeaders,
        body: JSON.stringify({
          date: toChicagoDateStr(new Date(appt.start_time)),
          first_name: appt.client_first_name,
          last_name: appt.client_last_name,
          services: [appt.service_name],
          amount: -actualRefunded,
          method: loggedMethod,
          appointment_id: appointmentId
        })
      });
      if (!payLogRes.ok) throw new Error('The refund went through, but logging it failed — record it manually.');
    }
    // outcome === 'apply_fee': nothing to log — the deposit charge already
    // shows up on its own via stripe-transactions.js's live Stripe pull.

    // Best-effort cancellation/no-show notice — everything above already
    // succeeded (status flipped, any refund processed/logged), so a down
    // email provider must never turn this into an error for her.
    const noticeText = cancelNoticeCopy(appt, reason, outcome, actualRefunded);
    await sendEmail(
      appt.client_email,
      reason === 'cancelled' ? 'Your appointment has been cancelled — Alexis Beauty Room' : 'No-show recorded — Alexis Beauty Room',
      emailWrapper(`<p>Hi ${appt.client_first_name || 'there'},</p><p>${noticeText}</p>`)
    );

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunded: actualRefunded, shortfall }) };

    } catch (innerErr) {
      if (!moneyMoved) {
        // Nothing actually happened yet — safe to put the appointment back
        // to 'confirmed' so she can try again, rather than leaving it stuck
        // as cancelled/no-show with no refund actually processed.
        await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&status=eq.${reason}`, {
          method: 'PATCH', headers: sbHeaders,
          body: JSON.stringify({ status: 'confirmed' })
        }).catch(() => {});
        throw innerErr;
      }
      // Money already moved — do NOT revert the status, that would hide a
      // real refund. Just surface the error so she knows to log it by hand.
      throw innerErr;
    }
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
