const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

const SLOT_INTERVAL_MINUTES = 30;

// Works out America/Chicago's UTC offset (in minutes) at a given instant,
// so this stays correct across the CDT/CST daylight-saving switch.
function getChicagoOffsetMinutes(utcDate) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    timeZoneName: 'shortOffset'
  });
  const parts = dtf.formatToParts(utcDate);
  const tzPart = parts.find(p => p.type === 'timeZoneName').value; // e.g. "GMT-6"
  const match = tzPart.match(/GMT([+-]\d+)/);
  const hours = match ? parseInt(match[1], 10) : -6;
  return hours * 60;
}

// Converts a wall-clock date+time in America/Chicago into a real UTC Date.
function chicagoWallTimeToUtc(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guessUtc = new Date(Date.UTC(y, m - 1, d, hh + 6, mm));
  const offsetMinutes = getChicagoOffsetMinutes(guessUtc);
  const utc = new Date(Date.UTC(y, m - 1, d, 0, 0));
  utc.setUTCMinutes(hh * 60 + mm - offsetMinutes);
  return utc;
}

// Online booking only opens 4 weeks out at a time, and that window rolls
// forward once a day at 7am Central (not at midnight) — matches the same
// rule enforced client-side in index.html's calendar. Booking further out
// still works by phone/text, or through the admin's own Add Appointment,
// which has no such limit.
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

exports.handler = async (event) => {
  try {
    const { date, durationMinutes } = event.queryStringParameters || {};
    if (!date || !durationMinutes) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing date or durationMinutes' }) };
    }

    // Strict format + real-calendar-date check. Without this, a malformed
    // date either (a) silently rolls over to a DIFFERENT date than was
    // asked for (JS's Date normalizes "2026-02-30" to "2026-03-02" instead
    // of rejecting it) and returns that day's slots with no indication, or
    // (b) in the worst case (extra punctuation in the string) crashes this
    // function with a raw 500 further down in the Chicago-timezone math.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Invalid date' }) };
    }
    const [checkY, checkM, checkD] = date.split('-').map(Number);
    const roundTrip = new Date(Date.UTC(checkY, checkM - 1, checkD));
    if (isNaN(roundTrip.getTime()) || roundTrip.toISOString().slice(0, 10) !== date) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Invalid date' }) };
    }

    const duration = parseInt(durationMinutes, 10);
    // Sanity-bound the duration too — a non-positive or absurd value would
    // otherwise still "succeed" and return a misleading slot list (e.g.
    // duration=0 or negative matches every time of day).
    if (!Number.isInteger(duration) || duration <= 0 || duration > 480) {
      return { statusCode: 200, body: JSON.stringify({ slots: [] }) };
    }

    // Emergency "pause all new bookings" switch — checked first, before
    // doing anything else, so a paused site doesn't leak slots.
    const settingsRes = await fetch(`${SUPABASE_URL}/rest/v1/site_settings?id=eq.1&select=booking_paused&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const settingsRows = await settingsRes.json().catch(() => []);
    const isPaused = settingsRes.ok && Array.isArray(settingsRows) && settingsRows[0] && settingsRows[0].booking_paused;
    if (isPaused) {
      return { statusCode: 200, body: JSON.stringify({ slots: [], paused: true }) };
    }

    // Self-clean stale pending holds before computing availability, so an
    // abandoned 10-minute hold doesn't block anyone from seeing that slot.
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

    // Beyond the rolling 4-week online window — same rule enforced
    // client-side in index.html's calendar, checked again here so a direct
    // API call can't bypass it.
    if (date > getBookingWindowMaxDateStr()) {
      return { statusCode: 200, body: JSON.stringify({ slots: [] }) };
    }

    const [y, m, d] = date.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d, 12, 0)).getUTCDay(); // noon UTC avoids edge-of-day shift

    // Studio hours now live in the weekly_hours table (editable from the
    // admin Availability tab) rather than hardcoded here, and a day can
    // have MULTIPLE open blocks (e.g. 8am-12pm AND 2pm-6pm). If this fetch
    // fails for any reason, fail SAFE/closed — treat the day as not open
    // rather than risk exposing booking on a day she meant to close.
    const hoursRes = await fetch(`${SUPABASE_URL}/rest/v1/weekly_hours?dow=eq.${dow}&select=blocks&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const hoursRows = await hoursRes.json().catch(() => []);
    const dayRow = hoursRes.ok && Array.isArray(hoursRows) ? hoursRows[0] : null;
    const openBlocks = dayRow && Array.isArray(dayRow.blocks) ? dayRow.blocks : [];
    if (openBlocks.length === 0) {
      return { statusCode: 200, body: JSON.stringify({ slots: [] }) };
    }

    // A day the admin has blocked — either the whole day (vacation, etc.,
    // no slots either way) or specific hours carved out of an otherwise
    // open day (e.g. a doctor's appointment for a few hours).
    const blockedRes = await fetch(`${SUPABASE_URL}/rest/v1/blocked_dates?date=eq.${date}&select=full_day,blocks&limit=1`, {
      headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` }
    });
    const blockedRows = await blockedRes.json().catch(() => []);
    const blockedRow = blockedRes.ok && Array.isArray(blockedRows) ? blockedRows[0] : null;
    if (blockedRow && blockedRow.full_day !== false) {
      return { statusCode: 200, body: JSON.stringify({ slots: [] }) };
    }
    const closedRanges = (blockedRow && Array.isArray(blockedRow.blocks)) ? blockedRow.blocks : [];

    function rangesOverlap(aStartMin, aEndMin, bStart, bEnd) {
      const [bsH, bsM] = bStart.split(':').map(Number);
      const [beH, beM] = bEnd.split(':').map(Number);
      const bStartMin = bsH * 60 + bsM;
      const bEndMin = beH * 60 + beM;
      return aStartMin < bEndMin && aEndMin > bStartMin;
    }

    const candidates = [];
    for (const block of openBlocks) {
      if (!block || typeof block.start !== 'string' || typeof block.end !== 'string') continue;
      const [startH, startM] = block.start.split(':').map(Number);
      const [endH, endM] = block.end.split(':').map(Number);
      const startMinutes = startH * 60 + startM;
      const endMinutes = endH * 60 + endM;
      for (let t = startMinutes; t + duration <= endMinutes; t += SLOT_INTERVAL_MINUTES) {
        // Skip any candidate that overlaps a partial-day blocked range.
        if (closedRanges.some(r => r && rangesOverlap(t, t + duration, r.start, r.end))) continue;
        const hh = String(Math.floor(t / 60)).padStart(2, '0');
        const mm = String(t % 60).padStart(2, '0');
        candidates.push(chicagoWallTimeToUtc(date, `${hh}:${mm}`));
      }
    }
    candidates.sort((a, b) => a.getTime() - b.getTime());

    const dayStartUtc = chicagoWallTimeToUtc(date, '00:00');
    const dayEndUtc = chicagoWallTimeToUtc(date, '23:59');

    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?select=start_time,end_time,status&status=in.(confirmed,pending)&start_time=gte.${dayStartUtc.toISOString()}&start_time=lte.${dayEndUtc.toISOString()}`,
      {
        headers: {
          apikey: SUPABASE_SECRET_KEY,
          Authorization: `Bearer ${SUPABASE_SECRET_KEY}`
        }
      }
    );
    const existing = await res.json();

    const freeSlots = candidates.filter(slotStart => {
      const slotEnd = new Date(slotStart.getTime() + duration * 60000);
      return !existing.some(appt => {
        const apptStart = new Date(appt.start_time);
        const apptEnd = new Date(appt.end_time);
        return slotStart < apptEnd && slotEnd > apptStart;
      });
    });

    return {
      statusCode: 200,
      body: JSON.stringify({ slots: freeSlots.map(s => s.toISOString()) })
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
