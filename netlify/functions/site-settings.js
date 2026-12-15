// Manages the single site-wide "pause all new online bookings" switch:
//   GET  -> public, no password. Returns { bookingPaused, message }. Used
//           by index.html to show a notice and stop the booking wizard
//           when paused, and by the admin Availability tab to show the
//           switch's current state.
//   POST -> admin-only. Body: { bookingPaused, message }. Updates the one
//           settings row.
//
// This only affects the PUBLIC booking flow (get-availability.js and
// create-appointment.js both check it). admin-create-appointment.js does
// NOT check it — the owner can still manually add appointments herself
// while online booking is paused (e.g. while a payment issue is being
// fixed).

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }
  const sbHeaders = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json'
  };

  try {
    if (event.httpMethod === 'GET') {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?id=eq.1&select=booking_paused,booking_paused_message&limit=1`, {
        headers: sbHeaders
      });
      const rows = await res.json().catch(() => []);
      const row = Array.isArray(rows) ? rows[0] : null;
      // If the table/row somehow isn't there yet, default to NOT paused
      // rather than accidentally locking the whole site out of booking.
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          bookingPaused: row ? !!row.booking_paused : false,
          message: row ? (row.booking_paused_message || '') : ''
        })
      };
    }

    if (event.httpMethod === 'POST') {
      const suppliedPassword = event.headers['x-admin-password'];
      const realPassword = process.env.ADMIN_PASSWORD;
      if (!realPassword) {
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' }) };
      }
      if (!suppliedPassword || suppliedPassword !== realPassword) {
        return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
      }

      const body = JSON.parse(event.body || '{}');
      // Strict check on purpose: `!!body.bookingPaused` would treat the
      // STRING "false" (or any non-empty string/array) as true, which is
      // exactly backwards for a switch this consequential. Only an actual
      // boolean true (or the literal string "true", in case some future
      // caller serializes it that way) turns pausing on — anything else,
      // including garbage input, safely defaults to "not paused".
      const bookingPaused = body.bookingPaused === true || body.bookingPaused === 'true';
      const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : null;

      const upsertRes = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?on_conflict=id`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify([{ id: 1, booking_paused: bookingPaused, booking_paused_message: message || null }])
      });
      if (!upsertRes.ok) {
        const errBody = await upsertRes.json().catch(() => ({}));
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not save this setting.' }) };
      }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
    }

    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
