// Manages one-off date blocks on top of the recurring weekly schedule.
// A blocked date is either:
//   - a FULL-DAY block (vacation, closed shop) -> full_day: true, blocks: []
//   - a PARTIAL block (a few hours carved out of an otherwise-open day,
//     e.g. a doctor's appointment) -> full_day: false, blocks: [{start,end},...]
// Adding a new partial block to a date that's already partially blocked
// MERGES into that date's existing blocks array rather than overwriting it.
// Adding a full-day block to a date always wins over any partial blocks
// already there (the whole day is blocked, so the specific hours no
// longer matter).
//
//   GET    -> public, no password. Returns every row from today forward:
//             [{id, date, reason, fullDay, blocks:[{start,end},...]}, ...]
//   POST   -> admin-only. Body is one of:
//               { startDate, endDate, reason }                 -> full-day
//                 range block, one row per day (capped at 366 days).
//               { date, blocks: [{start,end},...], reason }    -> partial
//                 block for a single date (merges with any existing
//                 partial blocks already saved for that date).
//   DELETE -> admin-only. Body: { id } removes a row entirely, OR
//             { id, removeBlock: {start,end} } removes just one block
//             from a partially-blocked date's blocks array (and removes
//             the whole row if that was its last block).

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Content-Type': 'application/json'
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_RANGE_DAYS = 366;

function isValidDateStr(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (isNaN(d.getTime())) return false;
  // Round-trip check rejects rollovers like 2026-02-30 -> 2026-03-02.
  return d.toISOString().slice(0, 10) === s;
}

function cleanReason(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 500);
}

function cleanBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return { error: 'blocks must be a list.' };
  const out = [];
  for (const b of rawBlocks) {
    if (!b || typeof b !== 'object') return { error: 'Invalid time block.' };
    const start = String(b.start || '').trim();
    const end = String(b.end || '').trim();
    if (!TIME_RE.test(start) || !TIME_RE.test(end)) return { error: 'Each time block needs a valid start and end time.' };
    if (end <= start) return { error: 'A block\'s end time has to be after its start time.' };
    out.push({ start, end });
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].end) return { error: 'These time blocks overlap — adjust them so they don\'t cross.' };
  }
  return { blocks: out };
}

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

  function requireAdmin(evt) {
    const suppliedPassword = evt.headers['x-admin-password'];
    const realPassword = process.env.ADMIN_PASSWORD;
    if (!realPassword) return { ok: false, resp: { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' }) } };
    if (!suppliedPassword || suppliedPassword !== realPassword) return { ok: false, resp: { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) } };
    return { ok: true };
  }

  try {
    if (event.httpMethod === 'GET') {
      // Chicago-local "today", not raw UTC — UTC rolls over to the next
      // calendar date a few hours before midnight actually arrives in
      // Chicago, which would prematurely drop today's own still-active
      // block from this list during the evening.
      const todayParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
      const getPart = t => todayParts.find(p => p.type === t).value;
      const todayStr = `${getPart('year')}-${getPart('month')}-${getPart('day')}`;
      const res = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?select=id,date,reason,full_day,blocks&date=gte.${todayStr}&order=date.asc`, {
        headers: sbHeaders
      });
      const rows = await res.json().catch(() => []);
      if (!res.ok || !Array.isArray(rows)) {
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not load blocked dates.' }) };
      }
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify(rows.map(r => ({
          id: r.id,
          date: r.date,
          reason: r.reason || null,
          fullDay: r.full_day !== false,
          blocks: Array.isArray(r.blocks) ? r.blocks : []
        })))
      };
    }

    if (event.httpMethod === 'POST') {
      const auth = requireAdmin(event);
      if (!auth.ok) return auth.resp;

      const body = JSON.parse(event.body || '{}');
      const reason = cleanReason(body.reason);

      // Partial block for a single date.
      if (body.date !== undefined) {
        if (!isValidDateStr(body.date)) {
          return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid date.' }) };
        }
        const bc = cleanBlocks(body.blocks);
        if (bc.error) return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: bc.error }) };
        if (bc.blocks.length === 0) {
          return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Add at least one time block, or use a full-day block instead.' }) };
        }

        // Look up any existing row for this date to merge into.
        const existingRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?select=id,full_day,blocks,reason&date=eq.${body.date}`, { headers: sbHeaders });
        const existingRows = await existingRes.json().catch(() => []);
        const existing = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;

        if (existing && existing.full_day !== false) {
          // A full-day block already covers this date — adding partial
          // hours would be meaningless since the whole day is closed.
          return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That date is already blocked for the full day.' }) };
        }

        let mergedBlocks = bc.blocks;
        if (existing && Array.isArray(existing.blocks) && existing.blocks.length) {
          mergedBlocks = existing.blocks.concat(bc.blocks);
          mergedBlocks.sort((a, b) => a.start.localeCompare(b.start));
          for (let i = 1; i < mergedBlocks.length; i++) {
            if (mergedBlocks[i].start < mergedBlocks[i - 1].end) {
              return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'That overlaps a time block already blocked on this date.' }) };
            }
          }
        }

        const mergedReason = reason || (existing ? existing.reason : null);
        const row = { date: body.date, reason: mergedReason, full_day: false, blocks: mergedBlocks };
        const upsertRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?on_conflict=date`, {
          method: 'POST',
          headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify([row])
        });
        if (!upsertRes.ok) {
          const errBody = await upsertRes.json().catch(() => ({}));
          return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not save the block.' }) };
        }
        const saved = await upsertRes.json().catch(() => []);
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, row: saved[0] || row }) };
      }

      // Full-day range block (vacation-style) — original behavior.
      const { startDate, endDate } = body;
      if (!isValidDateStr(startDate) || !isValidDateStr(endDate)) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid start or end date.' }) };
      }
      if (endDate < startDate) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'End date must be on or after the start date.' }) };
      }

      const start = new Date(`${startDate}T00:00:00Z`);
      const end = new Date(`${endDate}T00:00:00Z`);
      const dayCount = Math.round((end - start) / 86400000) + 1;
      if (dayCount > MAX_RANGE_DAYS) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: `Range is too long (max ${MAX_RANGE_DAYS} days).` }) };
      }

      const rows = [];
      for (let i = 0; i < dayCount; i++) {
        const d = new Date(start.getTime() + i * 86400000);
        rows.push({ date: d.toISOString().slice(0, 10), reason, full_day: true, blocks: [] });
      }

      const upsertRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?on_conflict=date`, {
        method: 'POST',
        headers: { ...sbHeaders, Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify(rows)
      });
      if (!upsertRes.ok) {
        const errBody = await upsertRes.json().catch(() => ({}));
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: errBody.message || 'Could not save the blocked dates.' }) };
      }
      // Full-day block wins over partial: force any date in this range
      // that already had partial blocks down to a plain full-day block.
      await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?date=gte.${startDate}&date=lte.${endDate}`, {
        method: 'PATCH',
        headers: sbHeaders,
        body: JSON.stringify({ full_day: true, blocks: [] })
      }).catch(() => {});

      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, count: rows.length }) };
    }

    if (event.httpMethod === 'DELETE') {
      const auth = requireAdmin(event);
      if (!auth.ok) return auth.resp;

      const body = JSON.parse(event.body || '{}');
      const { id } = body;
      if (typeof id !== 'string' || !id) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing id.' }) };
      }

      if (body.removeBlock && typeof body.removeBlock === 'object') {
        const rb = body.removeBlock;
        const existingRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?select=id,blocks,full_day&id=eq.${id}`, { headers: sbHeaders });
        const existingRows = await existingRes.json().catch(() => []);
        const existing = Array.isArray(existingRows) && existingRows[0] ? existingRows[0] : null;
        if (!existing) {
          return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Not found.' }) };
        }
        const remaining = (Array.isArray(existing.blocks) ? existing.blocks : []).filter(
          b => !(b && b.start === rb.start && b.end === rb.end)
        );
        if (remaining.length === 0) {
          const delRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?id=eq.${id}`, { method: 'DELETE', headers: sbHeaders });
          if (!delRes.ok) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not remove the block.' }) };
          return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, removedRow: true }) };
        }
        const patchRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?id=eq.${id}`, {
          method: 'PATCH',
          headers: { ...sbHeaders, Prefer: 'return=representation' },
          body: JSON.stringify({ blocks: remaining })
        });
        if (!patchRes.ok) return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not update the block.' }) };
        return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true, removedRow: false }) };
      }

      const delRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?id=eq.${id}`, { method: 'DELETE', headers: sbHeaders });
      if (!delRes.ok) {
        return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Could not remove the blocked date.' }) };
      }
      return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ ok: true }) };
    }

    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
