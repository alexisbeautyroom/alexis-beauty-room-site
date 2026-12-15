// Computes, live, which upcoming appointments no longer fit the CURRENT
// weekly_hours/blocked_dates configuration. Whenever the admin changes the
// weekly schedule or adds a temporary block, this is what powers the
// "appointments that need to be edited" list in the Availability tab —
// it's re-queried fresh (not generated once at save-time) so it's always
// accurate even if something else changes later (e.g. an appointment gets
// cancelled, which would resolve a conflict without any new save).
//
//   GET -> admin-only. Returns:
//     [{ id, startTime, endTime, serviceName, clientFirstName,
//        clientLastName, clientEmail, clientPhone, status, reason }, ...]
//     `reason` is a short human string explaining why it no longer fits
//     (outside business hours / falls on a blocked day / hits a blocked
//     time range), for display next to each row.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }

  const suppliedPassword = event.headers['x-admin-password'];
  const realPassword = process.env.ADMIN_PASSWORD;
  if (!realPassword) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' }) };
  }
  if (!suppliedPassword || suppliedPassword !== realPassword) {
    return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  const sbHeaders = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json'
  };

  const wallTimeFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  });
  function wallParts(d) {
    const parts = wallTimeFmt.formatToParts(d);
    const get = t => parts.find(p => p.type === t).value;
    const hh = parseInt(get('hour'), 10) % 24;
    const mm = parseInt(get('minute'), 10);
    return { dateStr: `${get('year')}-${get('month')}-${get('day')}`, minutesOfDay: hh * 60 + mm };
  }

  try {
    // Only look at appointments that still matter: confirmed/pending, and
    // from now forward (a past appointment "conflicting" with today's
    // hours isn't actionable).
    const nowIso = new Date().toISOString();
    // Chicago-local "today" for the blocked-dates cutoff, not a raw UTC
    // slice — UTC rolls over to the next calendar date a few hours before
    // midnight actually arrives in Chicago, which would prematurely drop
    // today's own still-active block from this check during the evening.
    const todayChicagoStr = wallParts(new Date()).dateStr;
    const [apptRes, hoursRes, blockedRes] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/appointments?select=id,start_time,end_time,service_name,client_first_name,client_last_name,client_email,client_phone,status&status=in.(confirmed,pending)&start_time=gte.${nowIso}&order=start_time.asc`, { headers: sbHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/weekly_hours?select=dow,blocks`, { headers: sbHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?select=date,full_day,blocks&date=gte.${todayChicagoStr}`, { headers: sbHeaders })
    ]);

    const appts = await apptRes.json().catch(() => []);
    const hoursRows = await hoursRes.json().catch(() => []);
    const blockedRows = await blockedRes.json().catch(() => []);

    if (!apptRes.ok || !hoursRes.ok || !blockedRes.ok || !Array.isArray(appts) || !Array.isArray(hoursRows) || !Array.isArray(blockedRows)) {
      return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not load data needed to check for conflicts.' }) };
    }

    const hoursByDow = {};
    for (const row of hoursRows) {
      hoursByDow[row.dow] = Array.isArray(row.blocks) ? row.blocks : [];
    }
    const blockedByDate = {};
    for (const row of blockedRows) {
      blockedByDate[row.date] = row;
    }

    const conflicts = [];
    for (const appt of appts) {
      const start = new Date(appt.start_time);
      const end = new Date(appt.end_time);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;

      const { dateStr, minutesOfDay: startMin } = wallParts(start);
      const durationMin = Math.round((end.getTime() - start.getTime()) / 60000);
      const endMin = startMin + durationMin;
      const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay();

      let reason = null;

      const blockedRow = blockedByDate[dateStr];
      if (blockedRow && blockedRow.full_day !== false) {
        reason = 'Falls on a day that\'s now fully blocked.';
      } else {
        const openBlocks = hoursByDow[dow] || [];
        const fitsAnOpenBlock = openBlocks.some(b => {
          if (!b || typeof b.start !== 'string' || typeof b.end !== 'string') return false;
          const [bsH, bsM] = b.start.split(':').map(Number);
          const [beH, beM] = b.end.split(':').map(Number);
          return startMin >= (bsH * 60 + bsM) && endMin <= (beH * 60 + beM);
        });
        if (!fitsAnOpenBlock) {
          reason = openBlocks.length === 0
            ? 'Falls on a day that\'s now closed.'
            : 'Falls outside the current business hours for that day.';
        } else if (blockedRow && Array.isArray(blockedRow.blocks)) {
          const hitsClosedRange = blockedRow.blocks.some(r => {
            if (!r || typeof r.start !== 'string' || typeof r.end !== 'string') return false;
            const [rsH, rsM] = r.start.split(':').map(Number);
            const [reH, reM] = r.end.split(':').map(Number);
            return startMin < (reH * 60 + reM) && endMin > (rsH * 60 + rsM);
          });
          if (hitsClosedRange) reason = 'Overlaps a time range that\'s now blocked on that date.';
        }
      }

      if (reason) {
        conflicts.push({
          id: appt.id,
          startTime: appt.start_time,
          endTime: appt.end_time,
          serviceName: appt.service_name,
          clientFirstName: appt.client_first_name,
          clientLastName: appt.client_last_name,
          clientEmail: appt.client_email,
          clientPhone: appt.client_phone,
          status: appt.status,
          reason
        });
      }
    }

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ conflicts }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
