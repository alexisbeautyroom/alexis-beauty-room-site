// Public (no admin password) self-service cancel — called from manage.html
// via the client's manage_token. Only ever does ONE thing: cancel a still-
// confirmed appointment that's more than 36 hours out, and refund the
// deposit to the saved card. Anything else (inside the window, already
// cancelled/completed, no saved card) is rejected with a message pointing
// the client to contact the studio directly — mirrors the "she can waive
// the fee from the admin side" option the owner wants to keep for those
// cases.
//
// Reuses the same money-safety pattern as cancel-appointment.js: claim the
// row (status flip only succeeds if still 'confirmed') before touching
// Stripe, so two near-simultaneous clicks (or a retry) can't double-refund.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

const { sendEmail, cancelNoticeCopy, emailWrapper } = require('./notify-helpers');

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

  try {
    const { token } = JSON.parse(event.body || '{}');
    if (!token) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing token' }) };
    }

    const apptRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?manage_token=eq.${encodeURIComponent(token)}&select=*&limit=1`, { headers: sbHeaders });
    const apptRows = await apptRes.json();
    if (!apptRes.ok || !Array.isArray(apptRows) || apptRows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'We couldn\u2019t find that appointment.' }) };
    }
    const appt = apptRows[0];

    const hoursUntil = (new Date(appt.start_time).getTime() - Date.now()) / 3600000;
    if (appt.status !== 'confirmed') {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This appointment can\u2019t be self-cancelled anymore — please contact us directly if you need help.' }) };
    }
    if (hoursUntil < 36) {
      return { statusCode: 403, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This is inside our 36-hour cancellation window, so it can\u2019t be cancelled online. Please contact us directly — we may be able to adjust it or waive the fee depending on the situation.' }) };
    }

    // Claim it before touching Stripe — only succeeds if still 'confirmed',
    // so a double-click or a retry can't both process a refund.
    const claimRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appt.id}&status=eq.confirmed`, {
      method: 'PATCH',
      headers: sbHeaders,
      body: JSON.stringify({ status: 'cancelled' })
    });
    const claimedRows = await claimRes.json().catch(() => []);
    if (!claimRes.ok || !Array.isArray(claimedRows) || claimedRows.length === 0) {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This appointment was already changed — please refresh and try again.' }) };
    }

    const collected = Math.round(Number(appt.deposit_amount || 0) * 100) / 100;
    let actualRefunded = collected;
    let moneyMoved = false;

    try {
      if (collected > 0) {
        if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
        if (!appt.stripe_payment_intent_id) throw new Error('No stored deposit charge to refund automatically — please contact us directly and we\u2019ll take care of it.');

        const stripeAuth = 'Basic ' + Buffer.from(STRIPE_SECRET_KEY + ':').toString('base64');
        const piCheckRes = await fetch(`https://api.stripe.com/v1/payment_intents/${appt.stripe_payment_intent_id}?expand[]=latest_charge`, {
          headers: { Authorization: stripeAuth }
        });
        const piCheckData = await piCheckRes.json();
        if (!piCheckRes.ok) throw new Error((piCheckData.error && piCheckData.error.message) || 'Couldn\u2019t verify the original charge before refunding.');
        const latestCharge = piCheckData.latest_charge;
        const refundableCents = latestCharge ? Math.max(0, (latestCharge.amount || 0) - (latestCharge.amount_refunded || 0)) : 0;
        const desiredCents = Math.round(collected * 100);

        if (refundableCents <= 0) {
          throw new Error('Your deposit has already been refunded — please contact us if that doesn\u2019t look right.');
        }

        const actualRefundCents = Math.min(desiredCents, refundableCents);
        const refundParams = new URLSearchParams({
          payment_intent: appt.stripe_payment_intent_id,
          amount: String(actualRefundCents),
          'metadata[source]': 'client_self_cancel',
          'metadata[appointment_id]': appt.id
        });
        const refundRes = await fetch('https://api.stripe.com/v1/refunds', {
          method: 'POST',
          headers: {
            Authorization: stripeAuth,
            'Content-Type': 'application/x-www-form-urlencoded',
            // Tied to this one-time self-cancel action — safe as a fixed
            // key since the claim above guarantees it only runs once.
            'Idempotency-Key': `self-cancel-refund-${appt.id}`
          },
          body: refundParams.toString()
        });
        const refundData = await refundRes.json();
        if (!refundRes.ok) throw new Error((refundData.error && refundData.error.message) || 'Refund failed');
        actualRefunded = actualRefundCents / 100;
        moneyMoved = true;

        const payLogRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
          method: 'POST',
          headers: sbHeaders,
          body: JSON.stringify({
            date: toChicagoDateStr(new Date(appt.start_time)),
            first_name: appt.client_first_name,
            last_name: appt.client_last_name,
            services: [appt.service_name],
            amount: -actualRefunded,
            method: 'card',
            appointment_id: appt.id
          })
        });
        if (!payLogRes.ok) throw new Error('The refund went through, but logging it failed — please contact us so it can be recorded.');
      }

      // Best-effort cancellation notice — the cancellation + refund above
      // already succeeded either way, so a down email provider must never
      // surface as an error here.
      const noticeText = cancelNoticeCopy(appt, 'cancelled', 'refund', actualRefunded);
      await sendEmail(appt.client_email, 'Your appointment has been cancelled — Alexis Beauty Room', emailWrapper(`<p>Hi ${appt.client_first_name || 'there'},</p><p>${noticeText}</p>`));

      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, refunded: actualRefunded }) };
    } catch (innerErr) {
      if (!moneyMoved) {
        // Nothing actually happened — put it back so the client (or the
        // studio) can try again instead of it being stuck cancelled with
        // no refund processed.
        await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appt.id}&status=eq.cancelled`, {
          method: 'PATCH', headers: sbHeaders,
          body: JSON.stringify({ status: 'confirmed' })
        }).catch(() => {});
      }
      throw innerErr;
    }
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
