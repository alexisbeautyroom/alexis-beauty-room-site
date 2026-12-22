const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const { sendEmail, fmtApptDateTime, money, manageLink, emailWrapper, emailButton, calendarButtonsHtml } = require('./notify-helpers');

function confirmationEmailHtml(appt) {
  const balance = Math.max(0, Number(appt.total_price) - Number(appt.deposit_amount));
  const link = manageLink(appt.manage_token);
  return emailWrapper(`
    <p>Hi ${appt.client_first_name || 'there'},</p>
    <p>Your appointment is confirmed:</p>
    <p>
      <b>${appt.service_name}</b><br>
      ${fmtApptDateTime(appt.start_time)}
    </p>
    <p>Deposit paid: <b>${money(appt.deposit_amount)}</b><br>
    Remaining balance due at your appointment: <b>${money(balance)}</b></p>
    ${calendarButtonsHtml(appt)}
    ${link ? `<p style="margin-top:18px;">${emailButton(link, 'View or Cancel Appointment')}<br><span style="font-size:12.5px; color:#5B5044;">If you'd rather book a different time, please check the site for openings before cancelling this one.</span></p>` : `<p>Need to reschedule or cancel? Please give at least 36 hours' notice.</p>`}
    <p>See you then!</p>
  `);
}

exports.handler = async (event) => {
  try {
    const { appointmentId, paymentIntentId, customerId } = JSON.parse(event.body);
    if (!appointmentId || !paymentIntentId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing appointmentId or paymentIntentId' }) };
    }
    if (!STRIPE_SECRET_KEY) {
      return { statusCode: 500, body: JSON.stringify({ error: 'Server is missing STRIPE_SECRET_KEY environment variable' }) };
    }

    // Never trust the browser's word that payment succeeded — verify the
    // PaymentIntent directly with Stripe first. Without this, anyone could
    // skip paying and call this endpoint with a made-up id to confirm a
    // booking for free. We also check the amount and that this PaymentIntent
    // was actually created for THIS appointment (via the metadata we set in
    // create-deposit-intent.js), so a valid-but-unrelated PaymentIntent from
    // a different, cheaper booking can't be reused here either.
    const apptLookup = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&select=deposit_amount,status&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const apptLookupRows = await apptLookup.json();
    if (!apptLookup.ok || !Array.isArray(apptLookupRows) || apptLookupRows.length === 0) {
      return { statusCode: 404, body: JSON.stringify({ error: 'Appointment not found.' }) };
    }
    const apptForCheck = apptLookupRows[0];

    const piCheckRes = await fetch(`https://api.stripe.com/v1/payment_intents/${paymentIntentId}`, {
      headers: { Authorization: 'Basic ' + Buffer.from(STRIPE_SECRET_KEY + ':').toString('base64') }
    });
    const piCheckData = await piCheckRes.json();
    if (!piCheckRes.ok) {
      return { statusCode: 402, body: JSON.stringify({ error: 'Could not verify that payment with Stripe.' }) };
    }
    const expectedCents = Math.round(Number(apptForCheck.deposit_amount) * 100);
    const belongsToThisAppt = piCheckData.metadata && piCheckData.metadata.appointment_id === appointmentId;
    if (piCheckData.status !== 'succeeded' || piCheckData.amount !== expectedCents || !belongsToThisAppt) {
      return { statusCode: 402, body: JSON.stringify({ error: 'Payment has not actually succeeded yet — please try again.' }) };
    }

    // Only flips the row if it is STILL pending — if the 10-minute hold
    // already expired and got swept to 'expired', this does nothing and
    // we return 410 so the client knows to re-book instead of assuming
    // it worked.
    //
    // Also stores the deposit's PaymentIntent id and Stripe customer id on
    // the row so the admin Schedule tab can later look up the client's
    // saved card (via customerId) and refund the exact original charge if
    // needed (via paymentIntentId) — rather than guessing.
    const patchBody = { status: 'confirmed', expires_at: null, stripe_payment_intent_id: paymentIntentId };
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

    // Best-effort booking-confirmed email. The booking is already confirmed
    // in the database above either way, so a down/misconfigured email
    // provider must never look like a failed payment to the client — await
    // but never throw past this point.
    const confirmedAppt = updated[0];
    await sendEmail(confirmedAppt.client_email, 'Your appointment is confirmed — Alexis Beauty Room', confirmationEmailHtml(confirmedAppt));

    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
