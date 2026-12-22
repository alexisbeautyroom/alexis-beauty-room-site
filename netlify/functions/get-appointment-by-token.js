// Public (no admin password) read-only lookup for manage.html — given the
// random manage_token from a confirmation/reminder email link, returns just
// enough to show the client their appointment and whether they're still
// allowed to self-cancel it (more than 36 hours out, not already
// cancelled/no-show/completed).
//
// Deliberately returns no email/phone — only what the page needs to render.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json'
};

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }

  const token = event.queryStringParameters && event.queryStringParameters.token;
  if (!token) {
    return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Missing token' }) };
  }

  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/appointments?manage_token=eq.${encodeURIComponent(token)}&select=client_first_name,service_name,start_time,total_price,deposit_amount,status&limit=1`,
      { headers: { apikey: SUPABASE_SECRET_KEY, Authorization: `Bearer ${SUPABASE_SECRET_KEY}` } }
    );
    const rows = await res.json();
    if (!res.ok || !Array.isArray(rows) || rows.length === 0) {
      return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'We couldn\u2019t find that appointment — the link may be out of date.' }) };
    }
    const appt = rows[0];
    const hoursUntil = (new Date(appt.start_time).getTime() - Date.now()) / 3600000;
    const canSelfCancel = appt.status === 'confirmed' && hoursUntil >= 36;

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: JSON.stringify({
        firstName: appt.client_first_name,
        serviceName: appt.service_name,
        startTime: appt.start_time,
        totalPrice: appt.total_price,
        depositAmount: appt.deposit_amount,
        status: appt.status,
        hoursUntil,
        canSelfCancel
      })
    };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
