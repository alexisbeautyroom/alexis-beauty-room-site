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

// The studio's physical address, as shown on the site's own Address
// section — used for the email footer and for calendar invites/links.
const STUDIO_ADDRESS = 'Salon Boutique, 1307 Ridge Rd., Room 136, Rockwall, TX 75087';

// Wraps an email's inner content in simple, on-brand styling matching the
// site's own colors (ink/gold/blush) and serif/sans pairing. Email clients
// don't reliably load external fonts or <style> blocks, so everything here
// is inline styles with web-safe font fallbacks (Georgia for the serif
// headings, Arial for body text) rather than trying to pull in Fraunces/
// Work Sans from Google Fonts.
function emailWrapper(innerHtml) {
  return `
  <div style="background:#FFFDF9; padding:32px 16px;">
    <div style="max-width:480px; margin:0 auto; background:#FFFFFF; border:1px solid #E2D3B8;">
      <div style="background:#2B241C; padding:26px 28px; text-align:center;">
        <div style="color:#E7C9BC; font-size:11px; letter-spacing:2px; text-transform:uppercase; font-family:Arial, Helvetica, sans-serif;">Rockwall, Texas</div>
        <div style="color:#FFFDF9; font-size:23px; margin-top:6px; font-family:Georgia, 'Times New Roman', serif;">Alexis Beauty Room</div>
      </div>
      <div style="padding:28px 28px 8px; font-family:Arial, Helvetica, sans-serif; font-size:15px; line-height:1.6; color:#2B241C;">
        ${innerHtml}
      </div>
      <div style="height:4px; background:#AD8752; margin-top:20px;"></div>
      <div style="padding:16px 28px; font-family:Arial, Helvetica, sans-serif; font-size:11px; color:#5B5044; text-align:center;">
        ${STUDIO_ADDRESS}
      </div>
    </div>
  </div>`;
}

// A button-styled link for email (plain <a> with inline styles — email
// clients won't run CSS classes or JS, so every visual has to be inline).
function emailButton(href, label, variant) {
  const bg = variant === 'danger' ? '#B3433F' : variant === 'line' ? '#FFFFFF' : '#2B241C';
  const color = variant === 'line' ? '#2B241C' : '#FFFDF9';
  const border = variant === 'line' ? 'border:1px solid #2B241C;' : '';
  return `<a href="${href}" style="display:inline-block; padding:10px 16px; margin:4px 8px 4px 0; background:${bg}; color:${color}; ${border} text-decoration:none; font-family:Arial, Helvetica, sans-serif; font-size:13px; font-weight:bold;">${label}</a>`;
}

// YYYYMMDDTHHMMSSZ, the UTC timestamp form both Google Calendar's and the
// .ics format's date fields want.
function toIcsUtc(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

function googleCalendarLink(appt) {
  if (!appt.start_time || !appt.end_time) return null;
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${appt.service_name} — Alexis Beauty Room`,
    dates: `${toIcsUtc(appt.start_time)}/${toIcsUtc(appt.end_time)}`,
    location: STUDIO_ADDRESS,
    details: 'Booked with Alexis Beauty Room.'
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function outlookWebLink(appt) {
  if (!appt.start_time || !appt.end_time) return null;
  const params = new URLSearchParams({
    path: '/calendar/action/compose',
    rru: 'addevent',
    subject: `${appt.service_name} — Alexis Beauty Room`,
    startdt: new Date(appt.start_time).toISOString(),
    enddt: new Date(appt.end_time).toISOString(),
    location: STUDIO_ADDRESS,
    body: 'Booked with Alexis Beauty Room.'
  });
  return `https://outlook.live.com/calendar/0/deeplink/compose?${params.toString()}`;
}

// Apple Calendar (and anything else without a nice web template URL) opens
// a downloaded .ics directly — served on demand by appointment-ics.js from
// the same manage_token, so there's nothing to precompute here.
function icsDownloadLink(token) {
  if (!SITE_BASE_URL || !token) return null;
  return `${SITE_BASE_URL.replace(/\/$/, '')}/.netlify/functions/appointment-ics?token=${encodeURIComponent(token)}`;
}

// The full "add to calendar" button row used in confirmation/reminder
// emails. Returns '' (skips the row entirely) if SITE_BASE_URL isn't set
// yet, since the Google/Outlook links still work without it but the .ics
// link needs it — simplest to just wait for all three to be available.
function calendarButtonsHtml(appt) {
  const g = googleCalendarLink(appt);
  const o = outlookWebLink(appt);
  const ics = icsDownloadLink(appt.manage_token);
  if (!g || !o || !ics) return '';
  return `<div style="margin:16px 0 4px;">${emailButton(g, 'Google Calendar', 'line')}${emailButton(o, 'Outlook', 'line')}${emailButton(ics, 'Apple / Other (.ics)', 'line')}</div>`;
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

module.exports = {
  sendEmail, sendText, toE164, fmtApptDateTime, money, manageLink, cancelNoticeCopy,
  emailWrapper, emailButton, calendarButtonsHtml, icsDownloadLink, STUDIO_ADDRESS
};
