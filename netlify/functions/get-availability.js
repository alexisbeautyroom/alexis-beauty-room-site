const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

// Studio hours, America/Chicago wall-clock time. 0=Sun...6=Sat.
const WEEKLY_HOURS = {
  0: { start: '08:00', end: '12:00' }, // Sunday
  4: { start: '12:00', end: '16:30' }, // Thursday
  5: { start: '08:00', end: '16:30' }, // Friday
  6: { start: '08:00', end: '16:30' }, // Saturday
};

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

exports.handler = async (event) => {
  try {
    const { date, durationMinutes } = event.queryStringParameters || {};
    if (!date || !durationMinutes) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Missing date or durationMinutes' }) };
    }
    const duration = parseInt(durationMinutes, 10);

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

    const [y, m, d] = date.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d, 12, 0)).getUTCDay(); // noon UTC avoids edge-of-day shift
    const hours = WEEKLY_HOURS[dow];
    if (!hours) {
      return { statusCode: 200, body: JSON.stringify({ slots: [] }) };
    }

    const [startH, startM] = hours.start.split(':').map(Number);
    const [endH, endM] = hours.end.split(':').map(Number);
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;

    const candidates = [];
    for (let t = startMinutes; t + duration <= endMinutes; t += SLOT_INTERVAL_MINUTES) {
      const hh = String(Math.floor(t / 60)).padStart(2, '0');
      const mm = String(t % 60).padStart(2, '0');
      candidates.push(chicagoWallTimeToUtc(date, `${hh}:${mm}`));
    }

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
