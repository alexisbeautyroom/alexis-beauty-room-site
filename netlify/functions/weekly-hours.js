// Manages the recurring Sunday–Saturday studio-hours schedule, where each
// day can now have MULTIPLE open time blocks (e.g. Sunday 8am-12pm AND
// 2pm-6pm), not just one:
//   GET  -> public, no password. Returns the 7 rows sorted by weekday:
//           [{dow, blocks: [{start, end}, ...]}, ...] (dow: 0=Sun...6=Sat).
//           An empty blocks array means that day is closed. Used by
//           index.html to render its live hours text AND by admin.html's
//           Availability tab to populate the weekly editor.
//   POST -> admin-only. Body: { hours: [{dow, blocks: [{start,end},...]}, x7] }.
//           Full replace of all 7 rows (upsert by dow) — this is the one
//           place that controls both the website's displayed hours and
//           the actual bookable slots (get-availability.js reads this
//           same table live, so a change here takes effect immediately).

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json'
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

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
      const res = await fetch(`${SUPABASE_URL}/rest/v1/weekly_hours?select=dow,blocks&order=dow.asc`, {
        headers: sbHeaders
      });
      const rows = await res.json().catch(() => []);
      if (!res.ok || !Array.isArray(rows)) {
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not load weekly hours.' }) };
      }
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify(rows.map(r => ({ dow: r.dow, blocks: Array.isArray(r.blocks) ? r.blocks : [] })))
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
      const hours = body.hours;
      if (!Array.isArray(hours) || hours.length !== 7) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Expected all 7 days of the week.' }) };
      }

      const seenDow = new Set();
      const rows = [];
      for (const h of hours) {
        if (!h || typeof h !== 'object') {
          return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid weekday entry.' }) };
        }
        const dow = parseInt(h.dow, 10);
        if (!Number.isInteger(dow) || dow < 0 || dow > 6 || seenDow.has(dow)) {
          return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid or duplicate weekday.' }) };
        }
        seenDow.add(dow);

        const rawBlocks = Array.isArray(h.blocks) ? h.blocks : [];
        const cleanBlocks = [];
        for (const b of rawBlocks) {
          if (!b || typeof b !== 'object') {
            return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid time block.' }) };
          }
          const start = String(b.start || '').trim();
          const end = String(b.end || '').trim();
          if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
            return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Each time block needs a valid start and end time.' }) };
          }
          if (end <= start) {
            return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'A block\'s end time has to be after its start time.' }) };
          }
          cleanBlocks.push({ start, end });
        }
        // Sort by start time, then reject if any two blocks overlap —
        // keeps the saved data unambiguous and the displayed hours in
        // a sane order ("8am-12pm, 2pm-6pm" not "2pm-6pm, 8am-12pm").
        cleanBlocks.sort((a, b) => a.start.localeCompare(b.start));
        for (let i = 1; i < cleanBlocks.length; i++) {
          if (cleanBlocks[i].start < cleanBlocks[i - 1].end) {
            return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'This day has two time blocks that overlap — adjust them so they don\'t cross.' }) };
          }
        }

        rows.push({ dow, blocks: cleanBlocks, is_open: cleanBlocks.length > 0, start_time: cleanBlocks[0] ? cleanBlocks[0].start : null, end_time: cleanBlocks.length ? cleanBlocks[cleanBlocks.length - 1].end : null });
      }

      const upsertRes = await fetch(`${SUPABASE_URL}/rest/v1/weekly_hours?on_conflict=dow`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(rows)
      });
      if (!upsertRes.ok) {
        const errBody = await upsertRes.json().catch(() => ({}));
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not save weekly hours.' }) };
      }

      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
    }

    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
