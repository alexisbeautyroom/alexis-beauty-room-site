// Public, read-only — the booking page (index.html) needs this with no
// password, since customers load it. The admin page's Services tab also
// uses this same endpoint to load the current menu before editing it.
//
// Returns:
// {
//   mani:  [{id,name,slug,price,duration,variantGroup,standalone,shortLabel,allowedAddons,needsRemoval}, ...],
//   pedi:  [...same shape...],
//   addon: [{id,name,slug,price,duration,variantGroup,side}, ...]
// }
// mani/pedi/addon lists are each already sorted by sort_order. `variantGroup`
// is how the booking page and the admin price list group rows into one
// "pick a variant" row (e.g. all of Acrylic's lengths share a group) —
// every row has one, even a service with no siblings (group === its own
// name in that case). `standalone` + `shortLabel` mark a mani/pedi service
// that's also offered as a removal option in Step 2 (e.g. Soak-Off Only).
// `side` on an addon row ('mani' | 'pedi') says which side's add-ons
// section it belongs in. On a mani/pedi row, `allowedAddons` is the exact
// list of add-on NAMES that can be combined with it (replaces the old
// separate service_rules conflict table — this is set directly on the
// service in the admin Services tab) and `needsRemoval` says whether
// Step 2 should ask the no-soak/soak-off/foreign-soak-off question for
// this service at all.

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

  const headers = {
    'apikey': SUPABASE_SECRET_KEY,
    'Authorization': `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json'
  };

  try {
    const svcRes = await fetch(`${SUPABASE_URL}/rest/v1/services?select=*&order=category.asc,sort_order.asc`, { headers });
    const rows = await svcRes.json();
    if (!svcRes.ok) throw new Error(rows.message || 'Failed to read services');

    const result = { mani: [], pedi: [], addon: [] };
    rows.forEach(r => {
      const bucket = result[r.category];
      if (!bucket) return;
      bucket.push({
        id: r.id,
        name: r.name,
        slug: r.slug,
        price: Number(r.price),
        duration: r.duration,
        variantGroup: r.variant_group || r.name,
        standalone: !!r.standalone,
        shortLabel: r.short_label || null,
        side: r.side || null,
        allowedAddons: Array.isArray(r.allowed_addons) ? r.allowed_addons : null,
        needsRemoval: r.needs_removal !== false
      });
    });

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify(result) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
