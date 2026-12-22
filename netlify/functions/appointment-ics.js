// Public (no admin password) .ics download for the "Apple / Other" add-to-
// calendar button in confirmation/reminder emails — given the appointment's
// manage_token, returns a standard calendar file any calendar app (Apple
// Calendar, Outlook desktop, etc.) can open and import directly.

const { STUDIO_ADDRESS } = require('./notify-helpers');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS'
};

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

function toIcsUtc(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

// RFC 5545 text fields need backslash, comma, semicolon and newlines escaped.
function icsEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/,/g, '\\,').replace(/;/g, '\\;').replace(/\n/g, '\\n');
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: 'Server is missing Supabase environment variables' };
  }

  const token = event.queryStringParameters && event.queryStringParameters.token;
  if (!token) {
    return { statusCode: 400, headers: CORS_HEADERS, body: 'Missing token' };
  }

  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?manage_token=eq.${encodeURIComponent(token)}&select=id,service_name,start_time,end_time&limit=1`,
      { headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` } }
    );
    const rows = await res.json();
    if (!res.ok || !Array.isArray(rows) || rows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: 'Appointment not found' };
    }
    const appt = rows[0];

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Alexis Beauty Room//Booking//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${appt.id}@alexisbeautyroom`,
      `DTSTAMP:${toIcsUtc(new Date().toISOString())}`,
      `DTSTART:${toIcsUtc(appt.start_time)}`,
      `DTEND:${toIcsUtc(appt.end_time)}`,
      `SUMMARY:${icsEscape(appt.service_name + ' — Alexis Beauty Room')}`,
      `LOCATION:${icsEscape(STUDIO_ADDRESS)}`,
      'DESCRIPTION:Booked with Alexis Beauty Room.',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');

    return {
      statusCode: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="appointment.ics"'
      },
      body: ics
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: err.message };
  }
};
