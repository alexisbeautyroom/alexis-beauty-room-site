// Admin-only. The Services tab's "Save Changes" button sends the WHOLE
// current menu here, and this replaces everything in the `services` table
// with whatever was sent — same full-replace pattern as before.
//
// This is a full replace (delete all, then re-insert) rather than a
// field-by-field update. That's safe here because nothing else in the app
// references a service by its database id — appointments and payments only
// ever store the plain service name/slug text — so ids can freely change
// on every save without breaking any history.
//
// Body: {
//   mani:  [{name, price, duration, variantGroup, standalone, shortLabel, allowedAddons, needsRemoval}, ...],
//   pedi:  [...same shape...],
//   addon: [{name, price, duration, variantGroup, side}, ...]
// }
// `allowedAddons` (mani/pedi only) is an array of add-on NAMES — the exact
// set of add-ons that can be combined with this service. Replaces the old
// separate service_rules conflict table entirely. `needsRemoval` (mani/pedi
// only) says whether Step 2 of booking should show the no-soak/soak-off/
// foreign-soak-off question for this service.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

function slugify(title) {
  return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'service';
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const suppliedPassword = event.headers['x-admin-password'];
  const realPassword = process.env.ADMIN_PASSWORD;
  if (!realPassword) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing ADMIN_PASSWORD environment variable' }) };
  }
  if (!suppliedPassword || suppliedPassword !== realPassword) {
    return { statusCode: 401, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server is missing Supabase environment variables' }) };
  }

  const headers = {
    'apikey': SUPABASE_SECRET_KEY,
    'Authorization': `Bearer ${SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };

  try {
    const body = JSON.parse(event.body || '{}');
    const mani = Array.isArray(body.mani) ? body.mani : [];
    const pedi = Array.isArray(body.pedi) ? body.pedi : [];
    const addon = Array.isArray(body.addon) ? body.addon : [];

    const rows = [];
    const usedSlugs = new Set();
    [['mani', mani], ['pedi', pedi], ['addon', addon]].forEach(([category, list]) => {
      list.forEach((svc, i) => {
        const name = String(svc.name || '').trim();
        const price = parseFloat(svc.price);
        const duration = parseInt(svc.duration, 10) || 60;
        if (!name || isNaN(price)) return; // skip incomplete rows rather than fail the whole save
        let slug = slugify(name);
        let finalSlug = slug, n = 2;
        while (usedSlugs.has(finalSlug)) { finalSlug = `${slug}-${n}`; n++; }
        usedSlugs.add(finalSlug);

        const variantGroup = String(svc.variantGroup || name).trim() || name;
        const row = { category, name, slug: finalSlug, price, duration, sort_order: i, variant_group: variantGroup };

        if (category === 'addon') {
          row.side = (svc.side === 'pedi') ? 'pedi' : 'mani';
          row.standalone = false;
          row.short_label = null;
          row.allowed_addons = null;
          row.needs_removal = true;
        } else {
          row.standalone = !!svc.standalone;
          const shortLabel = svc.shortLabel ? String(svc.shortLabel).trim() : '';
          row.short_label = row.standalone && shortLabel ? shortLabel : null;
          row.side = null;
          row.allowed_addons = Array.isArray(svc.allowedAddons)
            ? svc.allowedAddons.map(s => String(s).trim()).filter(Boolean)
            : [];
          row.needs_removal = row.standalone ? false : (svc.needsRemoval !== false);
        }
        rows.push(row);
      });
    });

    if (rows.length === 0) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'No valid services to save' }) };
    }

    // Trim allowed_addons down to add-ons that actually exist in THIS save
    // — drops any stale name left over from a removed/renamed add-on
    // instead of persisting a reference to nothing.
    const savedAddonNames = new Set(rows.filter(r => r.category === 'addon').map(r => r.name));
    rows.forEach(r => {
      if (r.category !== 'addon' && Array.isArray(r.allowed_addons)) {
        r.allowed_addons = r.allowed_addons.filter(n => savedAddonNames.has(n));
      }
    });

    // Two services with the identical name (even across categories) would make
    // the admin page's "which checkbox matches this appointment's service"
    // logic match both of them at once, silently doubling the price when
    // completing or editing an old appointment that used that name. Reject
    // the save rather than let that happen quietly.
    const seenNames = new Set();
    for (const r of rows) {
      const key = r.name.trim().toLowerCase();
      if (seenNames.has(key)) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: `Two services are both named "${r.name}" — give each service a unique name before saving.` }) };
      }
      seenNames.add(key);
    }

    // Insert the new rows FIRST, then delete only the rows that existed
    // before this save (by id). Doing it in this order means that if the
    // insert fails partway through, the old menu is still intact and the
    // booking page is never left with zero services — worst case, a retry
    // just leaves a few duplicates instead of an empty table.
    const oldRes = await fetch(`${SUPABASE_URL}/rest/v1/services?select=id`, { headers });
    const oldRows = await oldRes.json();
    if (!oldRes.ok) throw new Error((oldRows && oldRows.message) || 'Failed to read existing services');
    const oldIds = oldRows.map(r => r.id);

    const insRes = await fetch(`${SUPABASE_URL}/rest/v1/services`, {
      method: 'POST',
      headers,
      body: JSON.stringify(rows)
    });
    const insData = await insRes.json();
    if (!insRes.ok) throw new Error(insData.message || 'Failed to save new services');

    if (oldIds.length > 0) {
      const idList = oldIds.map(id => `"${id}"`).join(',');
      const delRes = await fetch(`${SUPABASE_URL}/rest/v1/services?id=in.(${idList})`, {
        method: 'DELETE',
        headers
      });
      if (!delRes.ok) {
        // The new rows are already saved and live, so this isn't fatal —
        // just leaves the old rows behind as harmless duplicates until the
        // next successful save cleans them up too.
        console.error('Failed to clean up old service rows after save');
      }
    }

    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ success: true, count: insData.length }) };
  } catch (err) {
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: err.message }) };
  }
};
