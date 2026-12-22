// Creates a Stripe PaymentIntent for the deposit, collected directly by us
// (not through Cal.com's payment integration, which doesn't save the card).
// Explicitly sets setup_future_usage so the card can be charged again later
// for the remaining balance, without the client needing to be present.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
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

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing STRIPE_SECRET_KEY environment variable' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const { email, name, phone, firstName, lastName, appointmentId } = payload;
  if (!appointmentId || !email) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required fields: appointmentId, email' }) };
  }
  // Catch an obviously malformed email here too (defense in depth — the
  // booking page already checks this before letting the customer continue)
  // so a bad address fails with a clean message instead of Stripe's own
  // raw "Invalid email address: ..." error, which index.html uses to decide
  // whether to send the customer back to fix their contact info.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid email address.' }) };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }

  const authHeader = 'Basic ' + Buffer.from(secretKey + ':').toString('base64');

  try {
    // The deposit amount and service name come from the appointment row
    // itself — created a moment ago by create-appointment.js, which already
    // looked the real price up from the services table. We never trust an
    // "amount" sent directly in this request; doing so would let anyone
    // reopen dev tools and request a deposit PaymentIntent for whatever
    // amount they want, independent of what was actually booked.
    const apptRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}&select=deposit_amount,service_name,status&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const apptRows = await apptRes.json();
    if (!apptRes.ok || !Array.isArray(apptRows) || apptRows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Appointment not found.' }) };
    }
    const appt = apptRows[0];
    if (appt.status !== 'pending') {
      return { statusCode: 409, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This booking is no longer awaiting payment — please start over.' }) };
    }
    const amount = Number(appt.deposit_amount);
    const serviceName = appt.service_name;

    // Keep the appointment's own contact info in sync with whatever was
    // just submitted. Matters most when this is a RETRY after an earlier
    // attempt failed because of a bad email — create-appointment.js already
    // stored the original (possibly wrong) contact details, and if we don't
    // update them here, the admin's calendar keeps showing the typo'd email
    // forever even after the customer corrects it and successfully pays.
    // Best-effort: failing to sync this shouldn't block the deposit itself.
    const contactUpdate = {};
    if (email) contactUpdate.client_email = email;
    if (phone) contactUpdate.client_phone = phone;
    if (firstName) contactUpdate.client_first_name = firstName;
    if (lastName) contactUpdate.client_last_name = lastName;
    if (Object.keys(contactUpdate).length > 0) {
      // Awaited (not fire-and-forget) — a serverless function can get frozen
      // the moment its handler returns, which would cut this off mid-flight
      // and make it unreliable if it weren't waited on.
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appointmentId}`, {
          method: 'PATCH',
          headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(contactUpdate)
        });
      } catch (syncErr) {
        console.error('Could not sync contact info onto appointment:', syncErr.message);
      }
    }

    // Find an existing Stripe Customer by email, or create a new one.
    // Reusing the same Customer record is what lets us find "the saved card"
    // later when charging the remainder.
    const searchRes = await fetch(`https://api.stripe.com/v1/customers?email=${encodeURIComponent(email)}&limit=1`, {
      headers: { 'Authorization': authHeader }
    });
    const searchData = await searchRes.json();
    let customerId = (searchData.data && searchData.data[0] && searchData.data[0].id) || null;

    if (!customerId){
      const createParams = new URLSearchParams({ email });
      if (name) createParams.append('name', name);
      const custRes = await fetch('https://api.stripe.com/v1/customers', {
        method: 'POST',
        headers: { 'Authorization': authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: createParams.toString()
      });
      const custData = await custRes.json();
      if (!custRes.ok) throw new Error((custData.error && custData.error.message) || 'Failed to create customer');
      customerId = custData.id;
    }

    // Create the PaymentIntent for the deposit, saving the card for later.
    // The description shows up as the charge's label in Stripe and in our
    // own admin panel's payment log (via stripe-transactions.js), so give
    // it the actual service name rather than leaving it generic.
    //
    // metadata.source = 'deposit' is how stripe-transactions.js tells this
    // charge apart from a later admin-triggered charge/refund (those get
    // tagged 'admin_action' and are excluded from that live pull, since
    // they're logged in our own payments table instead). metadata.appointment_id
    // lets us look this PaymentIntent back up from the appointment if we
    // ever need to (we also store it directly on the appointment row once
    // payment succeeds, via confirm-appointment.js).
    const piParams = new URLSearchParams({
      amount: String(Math.round(amount * 100)),
      currency: 'usd',
      customer: customerId,
      'automatic_payment_methods[enabled]': 'true',
      setup_future_usage: 'off_session',
      description: serviceName ? `Deposit — ${serviceName}` : 'Deposit',
      'metadata[source]': 'deposit'
    });
    piParams.append('metadata[appointment_id]', appointmentId);
    // A stable key tied to this one appointment: if this request is ever
    // retried (slow network, browser retry) Stripe recognizes it as the
    // same attempt and returns the original PaymentIntent instead of
    // creating a second one for the same booking.
    const piRes = await fetch('https://api.stripe.com/v1/payment_intents', {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `deposit-${appointmentId}`
      },
      body: piParams.toString()
    });
    const piData = await piRes.json();
    if (!piRes.ok) throw new Error((piData.error && piData.error.message) || 'Failed to create payment intent');

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      // amount is returned so the booking page can show the customer the
      // real, authoritative deposit figure right before they pay — it's
      // looked up from the database above, not from anything the browser
      // sent, so it's always the true amount that's about to be charged.
      body: JSON.stringify({ clientSecret: piData.client_secret, customerId, paymentIntentId: piData.id, amount })
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
