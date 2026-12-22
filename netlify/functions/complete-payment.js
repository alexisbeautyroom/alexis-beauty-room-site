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

const { sendEmail, fmtApptDateTime, money, emailWrapper } = require('./notify-helpers');

function receiptEmailHtml(appt, serviceLabel, finalTotal, depositPaid, justMoved) {
  const movedLine = justMoved > 0
    ? `<p>Charged today: <b>${money(justMoved)}</b></p>`
    : justMoved < 0
      ? `<p>Refunded today: <b>${money(Math.abs(justMoved))}</b></p>`
      : '';
  return emailWrapper(`
    <p>Hi ${appt.client_first_name || 'there'},</p>
    <p>Thanks for visiting! Here's your receipt:</p>
    <p><b>${serviceLabel}</b><br>${fmtApptDateTime(appt.start_time)}</p>
    <p>
      Total: <b>${money(finalTotal)}</b><br>
      Deposit paid at booking: ${money(depositPaid)}
    </p>
    ${movedLine}
    <p>We'd love to see you again soon!</p>
  `);
}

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

    // Don't just trust the admin page's own math for how much to move —
    // recompute "collected" and the expected charge/refund independently
    // from what's actually on file, and reject anything that doesn't line
    // up (a stale page, a browser bug, or a fat-fingered edit to the
    // amount field shouldn't be able to move the wrong amount of money).
    // A couple cents of tolerance covers ordinary floating-point rounding.
    const payCheckRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?appointment_id=eq.${appointmentId}&select=amount`, { headers: sbHeaders });
    const payCheckRows = await payCheckRes.json();
    const loggedSoFar = (payCheckRes.ok && Array.isArray(payCheckRows)) ? payCheckRows.reduce((s, r) => s + Number(r.amount || 0), 0) : 0;
    const collectedSoFar = Number(appt.deposit_amount || 0) + loggedSoFar;
    const finalTotalToUse = finalTotal !== undefined && finalTotal !== null ? Number(finalTotal) : Number(appt.total_price || 0);
    const expectedRemainder = Math.round((finalTotalToUse - collectedSoFar) * 100) / 100;
    const expectedMode = expectedRemainder > 0 ? 'charge' : expectedRemainder < 0 ? 'refund' : null;
    if (expectedMode && (mode !== expectedMode || Math.abs(Math.abs(expectedRemainder) - Number(amount)) > 0.01)) {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: `That doesn't match what's actually owed anymore ($${Math.abs(expectedRemainder).toFixed(2)} ${expectedMode}) — please refresh the Schedule and try again.` }) };
    }

    // Claim this appointment BEFORE touching Stripe: the status flip only
    // succeeds if it's still 'confirmed'. This is what actually prevents a
    // double-charge/double-refund — two near-simultaneous requests (a slow
    // retry, two admin tabs) can't both pass this, because only one PATCH
    // can win the race on the database row. The other gets 0 rows back and
    // stops here, before any money moves.
    const claimRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&status=eq.confirmed`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify({ status: 'logged', total_price: finalTotal || appt.total_price })
    });
    const claimedRows = await claimRes.json().catch(() => []);
    if (!claimRes.ok || !Array.isArray(claimedRows) || claimedRows.length === 0) {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This appointment was already completed or changed — please refresh the Schedule and try again.' }) };
    }

    let loggedAmount = amount;   // positive = charge, negative = refund (payments table convention)
    let last4 = null;
    let moneyMoved = false; // once true, a failure must NOT revert the claim above — the charge/refund already happened

    try {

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
        headers: {
          Authorization: stripeAuth,
          'Content-Type': 'application/x-www-form-urlencoded',
          // Tied to this specific appointment's one-time Complete Payment
          // action — safe as a fixed key since this action can only ever
          // run once per appointment (the claim above guarantees that).
          'Idempotency-Key': `complete-charge-${appointmentId}`
        },
        body: piParams.toString()
      });
      const piData = await piRes.json();
      if (!piRes.ok) throw new Error((piData.error && piData.error.message) || 'Card charge failed');
      moneyMoved = true;
      loggedAmount = amount;
    }

    let refundShortfall = 0;
    if (mode === 'refund' && method === 'refund_card') {
      if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
      if (!appt.stripe_payment_intent_id) throw new Error("This appointment has no stored deposit charge to refund — it may predate this feature. Refund it directly in Stripe instead.");

      // appt.stripe_payment_intent_id is always the ORIGINAL deposit
      // charge. If what's being refunded includes money from a SEPARATE
      // charge too (an earlier real card charge, or an Edit correction),
      // that extra amount isn't sitting on this charge at all — asking
      // Stripe to refund more than this one charge actually holds gets
      // rejected outright. Check what it can actually give back first, so
      // a shortfall refunds as far as it can go with a clear message,
      // instead of failing the whole request.
      const piCheckRes = await fetch(`https://api.stripe.com/v1/payment_intents/${appt.stripe_payment_intent_id}?expand[]=latest_charge`, {
        headers: { Authorization: stripeAuth }
      });
      const piCheckData = await piCheckRes.json();
      if (!piCheckRes.ok) throw new Error((piCheckData.error && piCheckData.error.message) || "Couldn't verify the original charge before refunding.");
      const latestCharge = piCheckData.latest_charge;
      const refundableCents = latestCharge ? Math.max(0, (latestCharge.amount || 0) - (latestCharge.amount_refunded || 0)) : 0;
      const desiredCents = Math.round(amount * 100);

      if (refundableCents <= 0) {
        throw new Error(`This client's original deposit charge has already been fully refunded — the $${amount.toFixed(2)} needs to be settled manually (it was collected through a separate charge).`);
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
          'Idempotency-Key': `complete-refund-${appointmentId}`
        },
        body: refundParams.toString()
      });
      const refundData = await refundRes.json();
      if (!refundRes.ok) throw new Error((refundData.error && refundData.error.message) || 'Refund failed');
      moneyMoved = true;
      loggedAmount = -(actualRefundCents / 100);
      refundShortfall = Math.round(desiredCents - actualRefundCents) / 100;
    }

    if (mode === 'refund' && method !== 'refund_card') {
      loggedAmount = -amount; // refunded cash/Zelle/elsewhere — log only, no real refund call
    }

    // Cash/Zelle/"already handled elsewhere" methods never call Stripe, but
    // by this point the admin has already physically handled that money in
    // person — it's just as irreversible from our system's point of view as
    // a real Stripe call, so treat it the same way for the revert logic below.
    moneyMoved = true;

    // Map the method down to what the payments table/admin UI already uses.
    const loggedMethod = (method === 'charge_card' || method === 'card_logged' || method === 'refund_card' || method === 'refund_other')
      ? 'card'
      : (method === 'refund_cash' ? 'cash' : method === 'refund_zelle' ? 'zelle' : method);

    const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
      method: 'POST',
      headers: sbHeaders,
      body: JSON.stringify({
        date: toChicagoDateStr(new Date(appt.start_time)),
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

    // Best-effort completed-service receipt email. Everything above already
    // succeeded (status flipped to 'logged', money moved and logged), so a
    // down/misconfigured email provider must never surface as an error here.
    await sendEmail(
      appt.client_email,
      'Your receipt — Alexis Beauty Room',
      receiptEmailHtml(appt, serviceLabel, finalTotalToUse, appt.deposit_amount, loggedAmount)
    );

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, last4, refundShortfall }) };

    } catch (innerErr) {
      if (!moneyMoved) {
        // Nothing actually happened (declined card, no saved card, etc.) —
        // safe to put the appointment back exactly as it was so she can
        // just try again, rather than leaving it stuck as "logged" with
        // nothing actually collected.
        await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&status=eq.logged`, {
          method: 'PATCH', headers: sbHeaders,
          body: JSON.stringify({ status: 'confirmed', total_price: appt.total_price })
        }).catch(() => {});
        throw innerErr;
      }
      // Money already moved (card charged/refunded, or cash/Zelle handled in
      // person) — do NOT revert the status, that would hide a real
      // transaction. Just surface the error so she knows to log it by hand.
      throw innerErr;
    }
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
