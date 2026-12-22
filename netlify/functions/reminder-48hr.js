// Scheduled Netlify function — runs hourly (see netlify.toml) and emails
// anyone whose confirmed appointment starts in roughly 48 hours. Email-only
// for now (texting is on hold) — see notify-helpers.js's sendText if/when
// that gets turned back on.
//
// Window is 46h-50h out (a 4-hour margin either side of "48 hours") so a
// missed or delayed invocation still catches everyone — the
// reminder_48h_sent_at flag (set only once, scoped with is.null in the same
// PATCH) is what actually prevents a double-email, not the window's width.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const { sendEmail, fmtApptDateTime, manageLink, emailWrapper, emailButton, calendarButtonsHtml } = require('./notify-helpers');

function reminderEmailHtml(appt) {
  const link = manageLink(appt.manage_token);
  return emailWrapper(`
    <p>Hi ${appt.client_first_name || 'there'},</p>
    <p>Just a reminder — your appointment is coming up in about 2 days:</p>
    <p><b>${appt.service_name}</b><br>${fmtApptDateTime(appt.start_time)}</p>
    ${calendarButtonsHtml(appt)}
    ${link ? `<p style="margin-top:18px;">${emailButton(link, 'View or Cancel Appointment')}<br><span style="font-size:12.5px; color:#5B5044;">If you'd rather book a different time, please check the site for openings before cancelling this one.</span></p>` : ''}
    <p>See you then!</p>
  `);
}

exports.handler = async () => {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    console.error('reminder-48hr: missing Supabase env vars');
    return { statusCode: 500, body: 'Missing Supabase env vars' };
  }

  const sbHeaders = { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` };

  const now = Date.now();
  const windowStart = new Date(now + 46 * 3600000).toISOString();
  const windowEnd = new Date(now + 50 * 3600000).toISOString();

  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?status=eq.confirmed&reminder_48h_sent_at=is.null&start_time=gte.${windowStart}&start_time=lte.${windowEnd}&select=id,client_first_name,client_email,service_name,start_time,end_time,manage_token`,
      { headers: sbHeaders }
    );
    const rows = await res.json();
    if (!res.ok || !Array.isArray(rows)) {
      console.error('reminder-48hr: lookup failed', rows);
      return { statusCode: 500, body: 'Lookup failed' };
    }

    let sent = 0;
    for (const appt of rows) {
      const result = await sendEmail(appt.client_email, 'Reminder: your appointment is in 2 days — Alexis Beauty Room', reminderEmailHtml(appt));

      // Mark it sent regardless of whether the email actually went through
      // (e.g. no address on file) — the window already catches everyone in
      // range, so a one-time send attempt is correct even if it had
      // nothing to send to. This also stops retrying an address that will
      // never work.
      await fetch(`${SUPABASE_URL}/rest/v1/appointments?id=eq.${appt.id}&reminder_48h_sent_at=is.null`, {
        method: 'PATCH',
        headers: { ...sbHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reminder_48h_sent_at: new Date().toISOString() })
      }).catch(() => {});

      if (result.ok) sent++;
    }

    return { statusCode: 200, body: JSON.stringify({ checked: rows.length, sent }) };
  } catch (err) {
    console.error('reminder-48hr failed:', err.message);
    return { statusCode: 500, body: err.message };
  }
};
