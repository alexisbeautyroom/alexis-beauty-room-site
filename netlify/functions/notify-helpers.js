// Shared helpers for sending booking emails, used by confirm-appointment.js,
// cancel-appointment.js, self-cancel-appointment.js, complete-payment.js,
// and reminder-48hr.js.
//
// Email goes through Resend (https://resend.com) via a plain REST call (no
// SDK needed). Needs these Netlify environment variables:
//   RESEND_API_KEY    - from the Resend dashboard
//   RESEND_FROM_EMAIL - a sender Resend will let you use, e.g.
//                       "Alexis Beauty Room <booking@yourdomain.com>"
//                       (or Resend's own onboarding@resend.dev while testing)
//   SITE_BASE_URL      - your live site's URL, e.g. "https://alexisbeautyroom.com"
//                       (no trailing slash) — used to build the manage-appointment
//                       link in emails. If unset, that link is left out.
//
// Text/SMS (Twilio) support is intentionally on hold — sendText below is
// unused for now but left in place so turning texting back on later is a
// one-line change in whichever function calls it, once TWILIO_ACCOUNT_SID,
// TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER are set.
//
// Every function here is "best effort": a failure or a missing env var is
// logged and swallowed rather than thrown, so a down/misconfigured provider
// can never block a real booking, cancellation, or reminder sweep — those
// already happened in the database by the time we try to notify anyone.

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL;
const SITE_BASE_URL = process.env.SITE_BASE_URL;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER;

async function sendEmail(to, subject, html) {
  if (!to) return { ok: false, skipped: true, reason: 'no address' };
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) {
    console.error('Email not sent (missing RESEND_API_KEY/RESEND_FROM_EMAIL):', subject, '->', to);
    return { ok: false, skipped: true, reason: 'not configured' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: RESEND_FROM_EMAIL, to, subject, html })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { console.error('Resend error sending to', to, data); return { ok: false, error: data }; }
    return { ok: true, data };
  } catch (err) {
    console.error('Resend request failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// Normalizes a US phone number to E.164 (+1XXXXXXXXXX). Not currently
// called anywhere (texting is on hold) but kept for when it's turned back on.
function toE164(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

// Not called anywhere right now — texting is on hold until Twilio is set
// up. Left in place so re-enabling it later is a one-line change wherever
// a reminder/notice is sent.
async function sendText(rawPhone, body) {
  const to = toE164(rawPhone);
  if (!to) return { ok: false, skipped: true, reason: 'no/invalid number' };
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    console.error('Text not sent (missing Twilio env vars):', body, '->', to);
    return { ok: false, skipped: true, reason: 'not configured' };
  }
  try {
    const params = new URLSearchParams({ To: to, From: TWILIO_FROM_NUMBER, Body: body });
    const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { console.error('Twilio error sending to', to, data); return { ok: false, error: data }; }
    return { ok: true, data };
  } catch (err) {
    console.error('Twilio request failed:', err.message);
    return { ok: false, error: err.message };
  }
}

// "Friday, December 26 at 2:30 PM" in the studio's own timezone, regardless
// of what timezone the server happens to run in.
function fmtApptDateTime(startIso) {
  const d = new Date(startIso);
  const dateStr = d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'long', month: 'long', day: 'numeric' });
  const timeStr = d.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' });
  return `${dateStr} at ${timeStr}`;
}

function money(n) {
  return `$${Number(n || 0).toFixed(2)}`;
}

// The client-facing "manage your appointment" link, built from the
// appointment's manage_token. Returns null (so callers can skip the
// sentence entirely) if SITE_BASE_URL isn't set yet.
function manageLink(token) {
  if (!SITE_BASE_URL || !token) return null;
  return `${SITE_BASE_URL.replace(/\/$/, '')}/manage.html?token=${encodeURIComponent(token)}`;
}

// Shared between cancel-appointment.js (admin-initiated) and
// self-cancel-appointment.js (client-initiated via the manage link) so the
// two can never say something different about the same outcome.
function cancelNoticeCopy(appt, reason, outcome, actualRefunded) {
  const when = fmtApptDateTime(appt.start_time);
  const feeKept = outcome === 'apply_fee';
  if (reason === 'cancelled') {
    return feeKept
      ? `Your appointment on ${when} has been cancelled. Since this was inside our 36-hour window, your ${money(actualRefunded)} deposit was kept as the cancellation fee.`
      : `Your appointment on ${when} has been cancelled and your ${money(actualRefunded)} deposit has been refunded.`;
  }
  // no_show
  return feeKept
    ? `You were marked as a no-show for your ${when} appointment. Your ${money(actualRefunded)} deposit was kept as the no-show fee.`
    : `You were marked as a no-show for your ${when} appointment. Your ${money(actualRefunded)} deposit has been refunded.`;
}

module.exports = { sendEmail, sendText, toE164, fmtApptDateTime, money, manageLink, cancelNoticeCopy };
