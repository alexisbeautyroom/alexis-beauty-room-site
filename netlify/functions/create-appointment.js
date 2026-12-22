const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const HOLD_MINUTES = 10;

// Matches the CORS headers every other booking-page function (e.g.
// create-deposit-intent.js) already sends. This function was missing them
// entirely — same-origin calls from index.html work fine without them, but
// any other caller (a different origin, a future client) would get an
// opaque browser-level CORS failure instead of this function's own error
// messages, and there was no OPTIONS preflight response either.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

// Same rolling 4-week online-booking window as index.html's calendar and
// get-availability.js — enforced again here since this is the function
// that actually creates the booking, so it can't be bypassed by calling
// the API directly with a date the calendar UI would never have allowed.
const BOOKING_WINDOW_DAYS = 28;
const BOOKING_WINDOW_ROLLOVER_HOUR = 7;

function getBookingWindowMaxDateStr() {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false
  });
  const parts = dtf.formatToParts(new Date());
  const get = t => parseInt(parts.find(p => p.type === t).value, 10);
  const y = get('year'), m = get('month'), d = get('day');
  const hour = get('hour') === 24 ? 0 : get('hour');

  let effectiveDay = new Date(Date.UTC(y, m - 1, d));
  if (hour < BOOKING_WINDOW_ROLLOVER_HOUR) effectiveDay.setUTCDate(effectiveDay.getUTCDate() - 1);
  effectiveDay.setUTCDate(effectiveDay.getUTCDate() + BOOKING_WINDOW_DAYS);
  return effectiveDay.toISOString().slice(0, 10);
}

// The calendar date (in Chicago wall-clock time) that a given instant falls
// on — used to check the requested appointment's start time against the
// window cutoff and the blocked-dates list, both of which are Chicago-local
// calendar dates.
function toChicagoDateStr(utcDate) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit'
  });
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
  try {
    const body = JSON.parse(event.body);
    // serviceSlugs is every slug the customer picked across Steps 1-2 —
    // base mani/pedi service(s), any removal picked, and any add-ons — all
    // flattened into one list. kept serviceSlug (singular) working too, as
    // a one-item list, in case anything still calls this the old way.
    const { startTime, firstName, lastName, email, phone } = body;
    const serviceSlugs = Array.isArray(body.serviceSlugs) && body.serviceSlugs.length
      ? body.serviceSlugs
      : (body.serviceSlug ? [body.serviceSlug] : []);

    if (!startTime || serviceSlugs.length === 0 || !email) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing required fields' }) };
    }

    // Validate startTime parses to a real date up front. Without this, a
    // bad value (anything Date can't parse) would blow up later inside
    // toChicagoDateStr's Intl.DateTimeFormat call with a raw, confusing
    // 500 "Invalid time value" instead of a clean 400.
    const start = new Date(startTime);
    if (isNaN(start.getTime())) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid startTime' }) };
    }

    // Emergency "pause all new bookings" switch — if she's flipped this on
    // (e.g. something's wrong and needs fixing first), reject new bookings
    // here too, not just by hiding slots, so a direct API call can't
    // sneak past it.
    const settingsRes = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?id=eq.1&select=booking_paused,booking_paused_message&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const settingsRows = await settingsRes.json().catch(() => []);
    const settingsRow = settingsRes.ok && Array.isArray(settingsRows) ? settingsRows[0] : null;
    if (settingsRow && settingsRow.booking_paused) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: settingsRow.booking_paused_message || 'Online booking is temporarily paused — please call or text us to book.' })
      };
    }

    // Price, name and duration come from OUR OWN services table, never from
    // the browser — otherwise anyone could edit the request in dev tools and
    // book an expensive service for a penny deposit. The slugs are the only
    // thing we trust from the client, and even those just select rows;
    // they don't carry any price information themselves.
    const uniqueSlugs = [...new Set(serviceSlugs)];
    const slugList = uniqueSlugs.map(s => `"${encodeURIComponent(s)}"`).join(',');
    const svcRes = await fetch(`${SUPABASE_URL}/rest/v1/services?slug=in.(${slugList})&select=slug,name,price,duration,category,side,standalone,allowed_addons`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const svcRows = await svcRes.json();
    if (!svcRes.ok || !Array.isArray(svcRows)) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That service is no longer available — please refresh and pick again.' }) };
    }
    // Every requested slug has to actually exist — if one dropped out from
    // under the customer (removed/renamed mid-booking) this fails the whole
    // request rather than silently charging for less than they picked.
    if (svcRows.length !== uniqueSlugs.length) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'One of your selected services is no longer available — please refresh and pick again.' }) };
    }
    // Keep the services in the order the customer picked them (base, then
    // removal, then add-ons, per side) so the combined name reads sensibly.
    const svcBySlug = new Map(svcRows.map(r => [r.slug, r]));
    const orderedSvcs = serviceSlugs.filter((s, i) => serviceSlugs.indexOf(s) === i).map(s => svcBySlug.get(s));

    // Mirror the booking page's own add-on gating server-side — the UI only
    // ever offers add-ons that are on the selected mani/pedi service's
    // allow-list, but nothing stops a direct API call from requesting any
    // slug combination, so it's checked again here before charging for it.
    // A base service with allowed_addons === null never had the allow-list
    // set (pre-migration data) — treated as "everything on that side is
    // allowed", same as the booking page's own back-compat default.
    const maniBaseRow = orderedSvcs.find(s => s.category === 'mani');
    const pediBaseRow = orderedSvcs.find(s => s.category === 'pedi');
    for (const s of orderedSvcs) {
      if (s.category !== 'addon') continue;
      const base = s.side === 'pedi' ? pediBaseRow : maniBaseRow;
      if (!base) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: `"${s.name}" needs a ${s.side === 'pedi' ? 'pedi' : 'mani'} service in the same booking — please refresh and pick again.` }) };
      }
      if (Array.isArray(base.allowed_addons) && !base.allowed_addons.includes(s.name)) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: `"${s.name}" isn't available with "${base.name}" — please refresh and pick again.` }) };
      }
    }

    const serviceName = orderedSvcs.map(s => s.name).join(', ');
    const serviceSlugLabel = orderedSvcs.map(s => s.slug).join(',');
    const durationMinutes = orderedSvcs.reduce((sum, s) => sum + Number(s.duration), 0);
    const totalPrice = Math.round(orderedSvcs.reduce((sum, s) => sum + Number(s.price), 0) * 100) / 100;
    const depositAmount = Math.round(totalPrice * 0.5 * 100) / 100;

    // Enforce the same rolling 4-week public-booking window the calendar UI
    // enforces client-side and get-availability.js enforces when listing
    // open slots — repeated here so a direct API call can't sneak past it.
    const requestedDateStr = toChicagoDateStr(start);
    if (requestedDateStr > getBookingWindowMaxDateStr()) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'That date is too far out to book online — please call or text us.' })
      };
    }

    // Business-hours enforcement — previously ONLY get-availability.js (the
    // slot-listing endpoint) checked this; a direct API call could still
    // book outside business hours. Closed here too, now that a day can
    // have multiple open blocks.
    const [reqY, reqM, reqD] = requestedDateStr.split('-').map(Number);
    const reqDow = new Date(Date.UTC(reqY, reqM - 1, reqD, 12, 0)).getUTCDay();
    const hoursRes = await fetch(`${SUPABASE_URL}/rest/v1/weekly_hours?dow=eq.${reqDow}&select=blocks&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const hoursRows = await hoursRes.json().catch(() => []);
    const dayRow = hoursRes.ok && Array.isArray(hoursRows) ? hoursRows[0] : null;
    const openBlocks = dayRow && Array.isArray(dayRow.blocks) ? dayRow.blocks : [];

    // Compute requested start/end as Chicago wall-clock minutes-of-day so
    // they can be compared against the HH:MM blocks stored in weekly_hours.
    const wallTimeFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', hour: '2-digit', minute: '2-digit', hour12: false
    });
    function wallMinutesOfDay(d) {
      const parts = wallTimeFmt.formatToParts(d);
      const hh = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
      const mm = parseInt(parts.find(p => p.type === 'minute').value, 10);
      return hh * 60 + mm;
    }
    const reqStartMin = wallMinutesOfDay(start);
    const reqEndMin = reqStartMin + durationMinutes;

    const fitsAnOpenBlock = openBlocks.some(b => {
      if (!b || typeof b.start !== 'string' || typeof b.end !== 'string') return false;
      const [bsH, bsM] = b.start.split(':').map(Number);
      const [beH, beM] = b.end.split(':').map(Number);
      return reqStartMin >= (bsH * 60 + bsM) && reqEndMin <= (beH * 60 + beM);
    });
    if (!fitsAnOpenBlock) {
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: JSON.stringify({ error: 'That time is outside business hours — please pick a different time.' })
      };
    }

    // Block dates (or specific hours of a date) the owner has marked off
    // (vacation, a doctor's appointment, etc.) — defense in depth alongside
    // the same check in get-availability.js.
    const blockedRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?date=eq.${requestedDateStr}&select=full_day,blocks&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const blockedRows = await blockedRes.json().catch(() => []);
    const blockedRow = blockedRes.ok && Array.isArray(blockedRows) ? blockedRows[0] : null;
    if (blockedRow) {
      if (blockedRow.full_day !== false) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'That date is not available for booking — please pick another day.' })
        };
      }
      const closedRanges = Array.isArray(blockedRow.blocks) ? blockedRow.blocks : [];
      const hitsClosedRange = closedRanges.some(r => {
        if (!r || typeof r.start !== 'string' || typeof r.end !== 'string') return false;
        const [rsH, rsM] = r.start.split(':').map(Number);
        const [reH, reM] = r.end.split(':').map(Number);
        return reqStartMin < (reH * 60 + reM) && reqEndMin > (rsH * 60 + rsM);
      });
      if (hitsClosedRange) {
        return {
          statusCode: 400,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'That time is not available — please pick a different time.' })
        };
      }
    }

    // Self-clean stale pending holds first, so an abandoned hold on this
    // exact slot doesn't wrongly block this new booking.
    const nowIso = new Date().toISOString();
    await fetch(`${SUPABASE_URL}/rest/v1/appointments?status=eq.pending&expires_at=lt.${nowIso}`, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ status: 'expired' })
    });

    const end = new Date(start.getTime() + durationMinutes * 60000);
    const expiresAt = new Date(Date.now() + HOLD_MINUTES * 60000);

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/appointments`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        service_slug: serviceSlugLabel,
        service_name: serviceName,
        total_price: totalPrice,
        deposit_amount: depositAmount,
        client_first_name: firstName,
        client_last_name: lastName,
        client_email: email,
        client_phone: phone,
        status: 'pending',
        expires_at: expiresAt.toISOString(),
        // Lets the client view/cancel this booking later from an emailed
        // link, without an account — see manage.html / get-appointment-by-token.js.
        manage_token: require('crypto').randomUUID()
      })
    });

    if (!insertRes.ok) {
      const errBody = await insertRes.json().catch(() => ({}));
      // Postgres exclusion-constraint violation = a genuine, structural
      // double-booking caught by the database itself.
      if (errBody.code === '23P01') {
        return {
          statusCode: 409,
          headers: CORS_HEADERS,
          body: JSON.stringify({ error: 'That time was just booked by someone else. Please pick a different time.' })
        };
      }
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not create appointment.' }) };
    }

    const created = await insertRes.json();
    const row = Array.isArray(created) ? created[0] : created;

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({ appointmentId: row.id, expiresAt: expiresAt.toISOString() })
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
