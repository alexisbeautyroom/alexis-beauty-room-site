// Handles the Schedule tab's "Edit" and "Edit Completed" actions.
//
// Body: {
//   appointmentId,
//   firstName, lastName, email,
//   startTime,        // ISO string — the new date/time
//   serviceSlug, serviceName,
//   newPrice,
//   notes,
//   services          // array of service-name strings, for the payments log
//                     // (only used if this edit ends up moving money)
// }
//
// Rule locked in with the business owner:
//  - If the appointment is NOT yet completed (pending/confirmed), this
//    NEVER moves money — it only ever updates the stored total. The
//    remainder is settled later, once, at Complete Payment.
//  - If the appointment IS already completed (logged/cancelled/no_show),
//    there's no future Complete Payment step left to catch a correction,
//    so a price change here has to move money immediately: charge the
//    saved card for more owed, or refund it if the new total is less than
//    what's already been collected. Same admin_action metadata tagging as
//    complete-payment.js, for the same reason (avoid double-counting in
//    the live Stripe pull).

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

const { sendEmail, fmtApptDateTime, manageLink, emailWrapper, emailButton, calendarButtonsHtml } = require('./notify-helpers');

function rescheduleEmailHtml(oldStartTime, updatedAppt) {
  const link = manageLink(updatedAppt.manage_token);
  return emailWrapper(`
    <p>Hi ${updatedAppt.client_first_name || 'there'},</p>
    <p>Your appointment time has changed:</p>
    <p>
      <span style="text-decoration:line-through; color:#5B5044;">${fmtApptDateTime(oldStartTime)}</span><br>
      <b>${fmtApptDateTime(updatedAppt.start_time)}</b>
    </p>
    <p><b>${updatedAppt.service_name}</b></p>
    ${calendarButtonsHtml(updatedAppt)}
    ${link ? `<p style="margin-top:18px;">${emailButton(link, 'View or Cancel Appointment')}</p>` : ''}
    <p>See you then!</p>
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
    const { appointmentId, firstName, lastName, email, startTime, serviceSlug, serviceName, newPrice, notes, services, idempotencyKey } = body;
    if (!appointmentId) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing appointmentId' }) };
    }

    const apptRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&select=*`, { headers: sbHeaders });
    const apptRows = await apptRes.json();
    if (!apptRes.ok || !Array.isArray(apptRows) || apptRows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Appointment not found' }) };
    }
    const appt = apptRows[0];
    const isCompleted = ['logged', 'cancelled', 'no_show'].includes(appt.status);
    const timeActuallyChanged = startTime !== undefined && new Date(startTime).getTime() !== new Date(appt.start_time).getTime();

    const updateFields = {};
    if (firstName !== undefined) updateFields.client_first_name = firstName;
    if (lastName !== undefined) updateFields.client_last_name = lastName;
    if (email !== undefined) updateFields.client_email = email;
    if (startTime !== undefined) {
      updateFields.start_time = startTime;
      // Moving an appointment to a new date/time must carry its original
      // duration with it — leaving end_time untouched here would anchor it
      // to the OLD date, which ends up before the new start_time and trips
      // Postgres's range check ("range lower bound must be less than or
      // equal to range upper bound") the moment the date actually changes.
      const oldDurationMs = new Date(appt.end_time).getTime() - new Date(appt.start_time).getTime();
      const safeDurationMs = (Number.isFinite(oldDurationMs) && oldDurationMs > 0) ? oldDurationMs : 60 * 60000;
      updateFields.end_time = new Date(new Date(startTime).getTime() + safeDurationMs).toISOString();
    }
    if (timeActuallyChanged) {
      // Give the new time a fresh shot at a 48-hour reminder — otherwise
      // the flag from the OLD time (if it already fired) would block the
      // reminder from ever going out for the rescheduled time.
      updateFields.reminder_48h_sent_at = null;
    }
    if (serviceSlug !== undefined) updateFields.service_slug = serviceSlug;
    if (serviceName !== undefined) updateFields.service_name = serviceName;
    if (notes !== undefined) updateFields.notes = notes;

    let chargeResult = null; // { amount, direction, last4 } — only set if money actually moved

    if (newPrice !== undefined && Number(newPrice) !== Number(appt.total_price)) {
      if (!isCompleted) {
        // Not yet completed — total changes, nothing is charged or
        // refunded. The new remainder just gets settled once, later, at
        // Complete Payment.
        updateFields.total_price = newPrice;
      } else {
        // Already completed — figure out what's actually been collected
        // (deposit + anything logged against this appointment since), then
        // charge or refund the difference against the saved card right now.
        const payRes = await fetch(`${SUPABASE_URL}/rest/v1/payments?appointment_id=eq.${appointmentId}&select=amount`, { headers: sbHeaders });
        const payRows = await payRes.json();
        const loggedSum = (payRes.ok && Array.isArray(payRows)) ? payRows.reduce((s, r) => s + Number(r.amount || 0), 0) : 0;
        const collected = Number(appt.deposit_amount || 0) + loggedSum;
        const remainderAfter = Math.round((Number(newPrice) - collected) * 100) / 100;

        if (remainderAfter !== 0) {
          if (!STRIPE_SECRET_KEY) throw new Error('Server is missing STRIPE_SECRET_KEY');
          if (!appt.stripe_customer_id) throw new Error('This client has no card on file — settle this correction manually.');

          const serviceLabel = Array.isArray(services) && services.length ? services.join(', ') : (serviceName || appt.service_name);

          if (remainderAfter > 0) {
            const pmRes = await fetch(`https://api.stripe.com/v1/payment_methods?customer=${appt.stripe_customer_id}&type=card&limit=1`, {
              headers: { Authorization: stripeAuth }
            });
            const pmData = await pmRes.json();
            const pm = pmRes.ok && pmData.data && pmData.data[0];
            if (!pm) throw new Error('No saved card found for this client.');

            const piParams = new URLSearchParams({
              amount: String(Math.round(remainderAfter * 100)),
              currency: 'usd',
              customer: appt.stripe_customer_id,
              payment_method: pm.id,
              off_session: 'true',
              confirm: 'true',
              description: `Edit correction — ${serviceLabel}`,
              'metadata[source]': 'admin_action',
              'metadata[appointment_id]': appointmentId
            });
            // This correction can legitimately happen more than once on the
            // same appointment over time, so (unlike the other functions)
            // we can't use a key based on appointmentId alone — that would
            // wrongly block a real second correction. The admin page
            // generates a fresh key per button click and sends it through,
            // so only an actual retry of THIS specific click reuses it.
            const chargeIdemKey = idempotencyKey ? `edit-charge-${idempotencyKey}` : `edit-charge-${appointmentId}-${Date.now()}`;
            const piRes = await fetch('https://api.stripe.com/v1/payment_intents', {
              method: 'POST',
              headers: { Authorization: stripeAuth, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': chargeIdemKey },
              body: piParams.toString()
            });
            const piData = await piRes.json();
            if (!piRes.ok) throw new Error((piData.error && piData.error.message) || 'Card charge failed');
            chargeResult = { amount: remainderAfter, direction: 'charge', last4: pm.card.last4 };
          } else {
            const refundAmt = Math.abs(remainderAfter);
            if (!appt.stripe_payment_intent_id) throw new Error("This appointment has no stored deposit charge to refund — settle this correction manually in Stripe.");

            // appt.stripe_payment_intent_id is always the ORIGINAL deposit
            // charge. If "collected" above includes money from a SEPARATE
            // charge too (a real card charge via Complete Payment, or an
            // earlier Edit correction), that extra amount isn't sitting on
            // this charge at all — asking Stripe to refund more than this
            // one charge actually holds gets rejected outright. Check what
            // this charge can actually give back first, so a shortfall is
            // refunded as far as it can go with a clear message, instead of
            // the whole correction failing on a confusing Stripe error.
            const piCheckRes = await fetch(`https://api.stripe.com/v1/payment_intents/${appt.stripe_payment_intent_id}?expand[]=latest_charge`, {
              headers: { Authorization: stripeAuth }
            });
            const piCheckData = await piCheckRes.json();
            if (!piCheckRes.ok) throw new Error((piCheckData.error && piCheckData.error.message) || "Couldn't verify the original charge before refunding.");
            const latestCharge = piCheckData.latest_charge;
            const refundableCents = latestCharge ? Math.max(0, (latestCharge.amount || 0) - (latestCharge.amount_refunded || 0)) : 0;
            const desiredCents = Math.round(refundAmt * 100);

            if (refundableCents <= 0) {
              throw new Error(`This client's original deposit charge has already been fully refunded — the $${refundAmt.toFixed(2)} difference was collected through a separate charge and needs to be settled manually.`);
            }

            const actualRefundCents = Math.min(desiredCents, refundableCents);
            const refundParams = new URLSearchParams({
              payment_intent: appt.stripe_payment_intent_id,
              amount: String(actualRefundCents),
              'metadata[source]': 'admin_action',
              'metadata[appointment_id]': appointmentId
            });
            const refundIdemKey = idempotencyKey ? `edit-refund-${idempotencyKey}` : `edit-refund-${appointmentId}-${Date.now()}`;
            const refundRes = await fetch('https://api.stripe.com/v1/refunds', {
              method: 'POST',
              headers: { Authorization: stripeAuth, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': refundIdemKey },
              body: refundParams.toString()
            });
            const refundData = await refundRes.json();
            if (!refundRes.ok) throw new Error((refundData.error && refundData.error.message) || 'Refund failed');
            const actualRefundAmt = actualRefundCents / 100;
            chargeResult = {
              amount: actualRefundAmt,
              direction: 'refund',
              shortfall: actualRefundCents < desiredCents ? Math.round((desiredCents - actualRefundCents)) / 100 : 0
            };
          }

          const payLogRes = await fetch(`${SUPABASE_URL}/rest/v1/payments`, {
            method: 'POST',
            headers: sbHeaders,
            body: JSON.stringify({
              date: toChicagoDateStr(new Date(appt.start_time)),
              first_name: appt.client_first_name,
              last_name: appt.client_last_name,
              services: Array.isArray(services) && services.length ? services : [appt.service_name],
              amount: chargeResult.direction === 'charge' ? chargeResult.amount : -chargeResult.amount,
              method: 'card',
              appointment_id: appointmentId
            })
          });
          if (!payLogRes.ok) throw new Error('The card was charged/refunded, but logging it failed — record it manually.');
        }
        updateFields.total_price = newPrice;
      }
    }

    if (Object.keys(updateFields).length > 0) {
      const updateRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}`, {
        method: 'PATCH',
        headers: sbHeaders,
        body: JSON.stringify(updateFields)
      });
      if (!updateRes.ok) {
        const updateErr = await updateRes.json().catch(() => ({}));
        // A time-change can collide with another booking — surface the
        // exclusion-constraint violation cleanly, same as create-appointment.js.
        if (updateErr.code === '23P01') {
          return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That new time overlaps another appointment. Please pick a different time.' }) };
        }
        throw new Error(updateErr.message || 'Failed to update appointment');
      }

      // Best-effort "your appointment time changed" email — only when the
      // appointment is still upcoming (not already cancelled/no-show/logged,
      // where a reschedule notice wouldn't make sense) and the time
      // actually moved. The update above already succeeded either way, so
      // a down/misconfigured email provider must never surface as an error
      // here.
      if (!isCompleted && timeActuallyChanged) {
        const updatedApptForEmail = {
          ...appt,
          client_email: updateFields.client_email !== undefined ? updateFields.client_email : appt.client_email,
          client_first_name: updateFields.client_first_name !== undefined ? updateFields.client_first_name : appt.client_first_name,
          start_time: updateFields.start_time,
          end_time: updateFields.end_time,
          service_name: updateFields.service_name !== undefined ? updateFields.service_name : appt.service_name
        };
        await sendEmail(updatedApptForEmail.client_email, 'Your appointment time has changed — Alexis Beauty Room', rescheduleEmailHtml(appt.start_time, updatedApptForEmail));
      }
    }

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, chargeResult }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
