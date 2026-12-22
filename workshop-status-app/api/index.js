// Workshop Status — Shopify Dev Dashboard app backend
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const {
  SHOPIFY_SHOP_DOMAIN,
  SHOPIFY_ACCESS_TOKEN,
  SHOPIFY_API_KEY,
  SHOPIFY_API_SECRET,
  ADMIN_PASS,
  PORT = 3000,
} = process.env;

const API_VERSION = '2025-01';
const GRAPHQL_URL = `https://${SHOPIFY_SHOP_DOMAIN}/admin/api/${API_VERSION}/graphql.json`;
const OAUTH_SCOPES = 'read_content,write_content,read_metaobjects,write_metaobjects,read_orders,write_orders';

// DTF roll is 56 cm wide. Individual transfer SKUs get tiled onto it; the
// roll length consumed per unit is (length / units-per-row).
// Each entry: width is the side placed across the 56 cm roll, length is the
// side along the roll's length. Orientation chosen to minimise per-unit cost.
const ROLL_WIDTH_CM = 56;

const DTF_TILED = {
  '5x5-DTF':       { width: 5,    length: 5   },
  '7x7-DTF':       { width: 7,    length: 7   },
  '10x10-DTF':     { width: 10,   length: 10  },
  '12.5x12.5-DTF': { width: 12.5, length: 12.5 },
  '15x15-DTF':     { width: 15,   length: 15  },
  '17x17-DTF':     { width: 17,   length: 17  },
  '25x25-DTF':     { width: 25,   length: 25  },
  '25x55-DTF':     { width: 55,   length: 25  },  // 55 fits in 56, 25 along length
  '28x28-DTF':     { width: 28,   length: 28  },
};

// Fixed-size sheet products, in cm. Keyed by the paper size in the SKU
// (DTF_A4 / DTF_A3, and the legacy A4-DTF / A3-DTF names).
const DTF_SHEETS = {
  A4: { width: 21, length: 30 },   // 2 fit across the 56 cm roll
  A3: { width: 42, length: 30 },   // 1 fits across
};

// Gang sheet SKUs are full-width: each unit consumes its full length of roll.
// Kept only as documentation — DTF_GANG_<n> is now parsed straight from the
// SKU, so new sizes work without a code change.
const DTF_GANG_CM = {
  'DTF_GANG_100': 100,
  'DTF_GANG_125': 125,
  'DTF_GANG_150': 150,
  'DTF_GANG_175': 175,
  'DTF_GANG_200': 200,
};

// Case-insensitive lookup for the tiled table above.
const DTF_TILED_UPPER = Object.fromEntries(
  Object.entries(DTF_TILED).map(([k, v]) => [k.toUpperCase(), v])
);

// ─── UV-DTF ───────────────────────────────────────────────────────────────
// UV-DTF prints on its own printer, on 59 cm wide film, and is tracked
// completely separately from the DTF rolls above (own metafield namespace,
// own capacity, own status pill).
const UV_FILM_WIDTH_CM = 59;

// One UV printer today. Everything downstream is derived from this list, so
// adding 'UV2' here and to M_PER_HOUR is all a second machine needs —
// never hardcode the machine keys again (that is what froze the DTF queues
// when Machine D was added).
const UV_MACHINES = ['UV'];

const HTML_TEMPLATE = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'app.html'),
  'utf8'
);

async function shopifyGraphQL(query, variables = {}) {
  if (!SHOPIFY_SHOP_DOMAIN || !SHOPIFY_ACCESS_TOKEN) {
    throw new Error('Server not configured — missing SHOPIFY_SHOP_DOMAIN or SHOPIFY_ACCESS_TOKEN. Run /install to obtain a token.');
  }
  const resp = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': SHOPIFY_ACCESS_TOKEN,
    },
    body: JSON.stringify({ query, variables }),
  });
  const bodyText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Shopify API ${resp.status}: ${bodyText.slice(0, 300)}`);
  }
  try {
    return JSON.parse(bodyText);
  } catch {
    throw new Error(`Shopify returned non-JSON: ${bodyText.slice(0, 200)}`);
  }
}

async function getShopGid() {
  const data = await shopifyGraphQL(`{ shop { id } }`);
  return data.data?.shop?.id;
}

const app = express();
// Capture the raw body so /api/webhooks/orders can verify Shopify's HMAC.
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

app.use((_req, res, next) => {
  if (SHOPIFY_SHOP_DOMAIN) {
    res.setHeader(
      'Content-Security-Policy',
      `frame-ancestors https://${SHOPIFY_SHOP_DOMAIN} https://admin.shopify.com;`
    );
  }
  next();
});

function requireAuth(req, res, next) {
  if (!ADMIN_PASS) {
    return res.status(500).json({ error: 'Server not configured — missing ADMIN_PASS env var on Vercel' });
  }
  const pass = req.headers['x-admin-pass'];
  if (!pass) return res.status(401).json({ error: 'Missing X-Admin-Pass header' });
  const a = Buffer.from(String(pass));
  const b = Buffer.from(ADMIN_PASS);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid password' });
  }
  next();
}

// ─── OAuth: step 1 — kick off install ─────────────────────────────────────
app.get('/install', (req, res) => {
  if (!SHOPIFY_API_KEY || !SHOPIFY_API_SECRET || !SHOPIFY_SHOP_DOMAIN) {
    return res.status(500).send('Missing env vars: SHOPIFY_API_KEY, SHOPIFY_API_SECRET, and SHOPIFY_SHOP_DOMAIN must all be set on Vercel.');
  }
  const host = req.get('host');
  const redirectUri = `https://${host}/auth/callback`;
  const state = crypto.randomBytes(16).toString('hex');
  const url =
    `https://${SHOPIFY_SHOP_DOMAIN}/admin/oauth/authorize` +
    `?client_id=${encodeURIComponent(SHOPIFY_API_KEY)}` +
    `&scope=${encodeURIComponent(OAUTH_SCOPES)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${state}`;
  res.redirect(url);
});

// ─── OAuth: step 2 — exchange code for token, then auto-register webhooks ─
async function registerOrderWebhooks(shop, accessToken, ourHost) {
  const url = `https://${shop}/admin/api/${API_VERSION}/graphql.json`;
  const callbackUrl = `https://${ourHost}/api/webhooks/orders`;
  const topics = ['ORDERS_PAID', 'ORDERS_FULFILLED', 'ORDERS_CANCELLED', 'ORDERS_UPDATED'];
  const results = [];

  const call = async (query, variables) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': accessToken },
      body: JSON.stringify({ query, variables }),
    });
    return r.json();
  };

  // Fetch existing subscriptions so we don't create duplicates
  const existingData = await call(`
    {
      webhookSubscriptions(first: 100) {
        edges {
          node {
            id
            topic
            endpoint { ... on WebhookHttpEndpoint { callbackUrl } }
          }
        }
      }
    }
  `);
  const existing = existingData.data?.webhookSubscriptions?.edges || [];

  for (const topic of topics) {
    const already = existing.some(e =>
      e.node.topic === topic && e.node.endpoint?.callbackUrl === callbackUrl
    );
    if (already) {
      results.push({ topic, status: 'already subscribed' });
      continue;
    }
    const created = await call(`
      mutation Sub($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
        webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
          webhookSubscription { id }
          userErrors { field message }
        }
      }
    `, {
      topic,
      sub: { callbackUrl, format: 'JSON' },
    });
    const errs = created.data?.webhookSubscriptionCreate?.userErrors || [];
    if (errs.length) {
      results.push({ topic, status: 'error', errors: errs });
    } else {
      results.push({ topic, status: 'created', id: created.data?.webhookSubscriptionCreate?.webhookSubscription?.id });
    }
  }
  return results;
}

app.get('/auth/callback', async (req, res) => {
  const { shop, code } = req.query;
  if (!shop || !code) {
    return res.status(400).send('Missing shop or code parameters in callback URL.');
  }
  try {
    const tokenResp = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: SHOPIFY_API_KEY,
        client_secret: SHOPIFY_API_SECRET,
        code,
      }),
    });
    const json = await tokenResp.json();
    if (!json.access_token) {
      return res.status(500).send(`<pre>Token exchange failed:\n${JSON.stringify(json, null, 2)}</pre>`);
    }

    // Register order webhooks using the fresh access token (works even before
    // the user has saved the new token to Vercel env vars).
    let webhookResults = [];
    try {
      webhookResults = await registerOrderWebhooks(shop, json.access_token, req.get('host'));
    } catch (e) {
      webhookResults = [{ topic: 'all', status: 'error', error: e.message }];
    }
    const webhookRows = webhookResults.map(r => {
      const colour = r.status === 'created' ? '#15803d' : r.status === 'already subscribed' ? '#6b7280' : '#b91c1c';
      const detail = r.errors ? ' — ' + JSON.stringify(r.errors) : r.error ? ' — ' + r.error : '';
      return `<li style="color:${colour}"><code>${r.topic}</code>: ${r.status}${detail}</li>`;
    }).join('');

    res.send(`<!doctype html>
      <html><head><meta charset="utf-8"><title>OAuth complete</title>
      <style>body{font-family:-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6}
      .token{background:#fef3c7;border:2px solid #d97706;padding:20px;border-radius:8px;font-family:monospace;font-size:16px;word-break:break-all;user-select:all;margin:20px 0}
      .webhooks{background:#f3f4f6;padding:16px 20px;border-radius:8px;margin:20px 0}
      ol,ul{padding-left:20px} li{margin:8px 0}</style></head><body>
      <h1>Success! Your Admin API access token</h1>
      <div class="token">${json.access_token}</div>
      <h2>Webhook subscriptions</h2>
      <div class="webhooks"><ul>${webhookRows}</ul></div>
      <h2>Next steps</h2>
      <ol>
        <li>Click the yellow box above, copy the token.</li>
        <li>Vercel → Settings → Environment Variables → SHOPIFY_ACCESS_TOKEN → paste → save (Production scope!).</li>
        <li>Deployments → ⋯ on latest → Redeploy (untick build cache).</li>
        <li>Refresh the app inside Shopify admin.</li>
      </ol>
      </body></html>`);
  } catch (e) {
    res.status(500).send(`<pre>OAuth error: ${e.message}</pre>`);
  }
});

// ─── Embedded dashboard ────────────────────────────────────────────────────
app.get('/', (_req, res) => {
  if (!ADMIN_PASS) {
    return res.status(500).send('Server not configured — missing ADMIN_PASS env var on Vercel.');
  }
  if (!SHOPIFY_ACCESS_TOKEN) {
    return res.send(`<!doctype html><html><body style="font-family:sans-serif;padding:40px;max-width:600px;margin:auto">
      <h1>Setup needed</h1>
      <p>This app needs an Admin API access token before it can read or write metafields.</p>
      <p>
        <a href="/install" target="_top"
           style="display:inline-block;padding:12px 24px;background:#202223;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">
          Run OAuth install (opens at top level)
        </a>
      </p>
      <p style="margin-top:14px;font-size:13px;color:#6b7280">If clicking the button inside Shopify admin doesn't work, open this URL in a new browser tab instead:<br>
        <code style="background:#f3f4f6;padding:4px 6px;border-radius:4px;user-select:all">https://workshop-status-app.vercel.app/install</code>
      </p>
      </body></html>`);
  }
  res.send(HTML_TEMPLATE.replace(/\{\{ADMIN_PASS\}\}/g, ADMIN_PASS));
});

// ─── API: read statuses + capacity ────────────────────────────────────────
app.get('/api/statuses', requireAuth, async (_req, res) => {
  try {
    const query = `
      query ShopMetafields {
        shop {
          overall: metafield(namespace: "workshop_status", key: "overall") { value }
          dtf: metafield(namespace: "workshop_status", key: "dtf") { value }
          uv_dtf: metafield(namespace: "workshop_status", key: "uv_dtf") { value }
          artwork_setup: metafield(namespace: "workshop_status", key: "artwork_setup") { value }
          overall_updated: metafield(namespace: "workshop_status", key: "overall_updated") { value }
          dtf_updated: metafield(namespace: "workshop_status", key: "dtf_updated") { value }
          uv_dtf_updated: metafield(namespace: "workshop_status", key: "uv_dtf_updated") { value }
          artwork_setup_updated: metafield(namespace: "workshop_status", key: "artwork_setup_updated") { value }
          dtf_capacity_total: metafield(namespace: "dtfcapacity", key: "total") { value }
          dtf_capacity_used: metafield(namespace: "dtfcapacity", key: "used") { value }
          machine_a_online: metafield(namespace: "dtfcapacity", key: "machine_a_online") { value }
          machine_b_online: metafield(namespace: "dtfcapacity", key: "machine_b_online") { value }
          machine_c_online: metafield(namespace: "dtfcapacity", key: "machine_c_online") { value }
          machine_d_online: metafield(namespace: "dtfcapacity", key: "machine_d_online") { value }
          machine_a_queue: metafield(namespace: "dtfcapacity", key: "machine_a_queue") { value }
          machine_b_queue: metafield(namespace: "dtfcapacity", key: "machine_b_queue") { value }
          machine_c_queue: metafield(namespace: "dtfcapacity", key: "machine_c_queue") { value }
          machine_d_queue: metafield(namespace: "dtfcapacity", key: "machine_d_queue") { value }
          uv_capacity_total: metafield(namespace: "uvcapacity", key: "total") { value }
          uv_capacity_used: metafield(namespace: "uvcapacity", key: "used") { value }
          machine_uv_online: metafield(namespace: "uvcapacity", key: "machine_uv_online") { value }
          machine_uv_queue: metafield(namespace: "uvcapacity", key: "machine_uv_queue") { value }
        }
      }
    `;
    const data = await shopifyGraphQL(query);
    res.json(data.data?.shop || {});
  } catch (e) {
    console.error('GET /api/statuses error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── API: update a department status ───────────────────────────────────────
const VALID_DEPARTMENTS = ['overall', 'dtf', 'uv_dtf', 'artwork_setup'];
const VALID_STATUSES = ['not_busy', 'moderate', 'busy', 'full_capacity'];

app.post('/api/update', requireAuth, async (req, res) => {
  try {
    const { department, status } = req.body;
    if (!VALID_DEPARTMENTS.includes(department)) {
      return res.status(400).json({ error: 'Invalid department: ' + department });
    }
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status: ' + status });
    }
    const shopGid = await getShopGid();
    if (!shopGid) return res.status(500).json({ error: 'Could not load shop ID' });
    const nowIso = new Date().toISOString();
    const mutation = `
      mutation SetStatus($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields { key namespace value }
          userErrors { field message }
        }
      }
    `;
    const variables = {
      metafields: [
        { ownerId: shopGid, namespace: 'workshop_status', key: department, type: 'single_line_text_field', value: status },
        { ownerId: shopGid, namespace: 'workshop_status', key: `${department}_updated`, type: 'date_time', value: nowIso },
      ],
    };
    const data = await shopifyGraphQL(mutation, variables);
    const errors = data.data?.metafieldsSet?.userErrors || [];
    if (errors.length) {
      return res.status(400).json({ error: 'Shopify rejected the update', details: errors });
    }
    res.json({ ok: true, department, status, updatedAt: nowIso });
  } catch (e) {
    console.error('POST /api/update error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── API: update a department's capacity (total or used, in metres) ──────
// dept defaults to 'dtf' so older clients keep working unchanged.
const CAPACITY_DEPTS = {
  dtf:    { namespace: 'dtfcapacity', statusKey: 'dtf' },
  uv_dtf: { namespace: 'uvcapacity',  statusKey: 'uv_dtf' },
};

app.post('/api/capacity', requireAuth, async (req, res) => {
  try {
    const { total, used } = req.body;
    const deptKey = req.body?.dept || 'dtf';
    const dept = CAPACITY_DEPTS[deptKey];
    if (!dept) {
      return res.status(400).json({ error: 'dept must be one of: ' + Object.keys(CAPACITY_DEPTS).join(', ') });
    }
    const metafields = [];
    const shopGid = await getShopGid();
    if (!shopGid) return res.status(500).json({ error: 'Could not load shop ID' });

    if (!Number.isFinite(total) && !Number.isFinite(used)) {
      return res.status(400).json({ error: 'Provide at least one of: total, used' });
    }
    if (Number.isFinite(total) && (total < 0 || total > 100000)) {
      return res.status(400).json({ error: 'Invalid total (must be 0–100000)' });
    }
    if (Number.isFinite(used) && (used < 0 || used > 100000)) {
      return res.status(400).json({ error: 'Invalid used (must be 0–100000)' });
    }

    const safeTotal = Number.isFinite(total) ? Math.max(0, Number(total.toFixed(2))) : null;
    const safeUsed = Number.isFinite(used) ? Math.max(0, Number(used.toFixed(2))) : null;

    // The status pill is a percentage of the daily capacity total, so work out
    // the values that will be in effect AFTER this save — the ones being sent
    // where present, otherwise the ones already stored.
    let effectiveTotal = safeTotal;
    let effectiveUsed = safeUsed;
    if (effectiveTotal === null || effectiveUsed === null) {
      const stored = await shopifyGraphQL(`
        query Stored($ns: String!) {
          shop {
            total: metafield(namespace: $ns, key: "total") { value }
            used: metafield(namespace: $ns, key: "used") { value }
          }
        }
      `, { ns: dept.namespace });
      const shop = stored.data?.shop || {};
      if (effectiveTotal === null) effectiveTotal = Number(shop.total?.value || 0);
      if (effectiveUsed === null) effectiveUsed = Number(shop.used?.value || 0);
    }

    if (safeTotal !== null) {
      metafields.push({
        ownerId: shopGid,
        namespace: dept.namespace,
        key: 'total',
        type: 'number_decimal',
        value: String(safeTotal),
      });
    }
    if (safeUsed !== null) {
      metafields.push({
        ownerId: shopGid,
        namespace: dept.namespace,
        key: 'used',
        type: 'number_decimal',
        value: String(safeUsed),
      });
    }

    // Auto-update the status pill to match the new queue percentage.
    // Skipped entirely when no capacity total is set, so a manual status is
    // never overwritten with a guess.
    const autoStatus = queueToStatus(effectiveUsed, effectiveTotal);
    if (autoStatus) {
      metafields.push({
        ownerId: shopGid,
        namespace: 'workshop_status',
        key: dept.statusKey,
        type: 'single_line_text_field',
        value: autoStatus,
      });
    } else {
      console.warn(`POST /api/capacity: ${dept.namespace}.total is 0/unset — leaving workshop_status.${dept.statusKey} unchanged`);
    }
    // Also stamp the department timestamp so the storefront reflects the change
    metafields.push({
      ownerId: shopGid,
      namespace: 'workshop_status',
      key: `${dept.statusKey}_updated`,
      type: 'date_time',
      value: new Date().toISOString(),
    });
    const mutation = `
      mutation SetCapacity($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields { key namespace value }
          userErrors { field message }
        }
      }
    `;
    const data = await shopifyGraphQL(mutation, { metafields });
    const errors = data.data?.metafieldsSet?.userErrors || [];
    if (errors.length) {
      return res.status(400).json({ error: 'Shopify rejected the update', details: errors });
    }
    res.json({ ok: true, dept: deptKey });
  } catch (e) {
    console.error('POST /api/capacity error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── API: toggle a machine's online state ─────────────────────────────────
// DTF machines live in the dtfcapacity namespace, UV machines in uvcapacity.
const VALID_MACHINES = ['A', 'B', 'C', 'D'];
const M_PER_HOUR = { A: 25, B: 25, C: 30, D: 30, UV: 9 };

// Metres the online machines can still print this shift (09:00-17:00 London,
// Mon-Fri, except closedDays). Outside the shift new work waits for the next one,
// so it's a full day. closedDays: "2026-12-25,2026-12-28", shared with the theme.
function capacityLeft(onlineMachines, closedDays = '', now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  const hour = Number(p.hour) + Number(p.minute) / 60;
  const closed = ['Sat', 'Sun'].includes(p.weekday) || closedDays.includes(`${p.year}-${p.month}-${p.day}`);
  const midShift = !closed && hour >= 9 && hour < 17;
  const perHour = onlineMachines.reduce((sum, m) => sum + M_PER_HOUR[m], 0);
  return Math.ceil(perHour * (midShift ? 17 - hour : 8));
}

// Which namespace a machine key belongs to, or null if it isn't a machine.
function machineNamespace(machine) {
  const m = String(machine || '').toUpperCase();
  if (VALID_MACHINES.includes(m)) return 'dtfcapacity';
  if (UV_MACHINES.includes(m)) return 'uvcapacity';
  return null;
}

app.post('/api/machine', requireAuth, async (req, res) => {
  try {
    const { machine, online } = req.body || {};
    const M = String(machine || '').toUpperCase();
    const namespace = machineNamespace(M);
    if (!namespace) {
      return res.status(400).json({
        error: 'machine must be one of: ' + VALID_MACHINES.concat(UV_MACHINES).join(', '),
      });
    }
    if (typeof online !== 'boolean') {
      return res.status(400).json({ error: 'online must be a boolean' });
    }
    const shopGid = await getShopGid();
    const key = `machine_${M.toLowerCase()}_online`;
    const mutation = `
      mutation SetOnline($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }
    `;
    const variables = {
      metafields: [{
        ownerId: shopGid,
        namespace,
        key,
        type: 'boolean',
        value: online ? 'true' : 'false',
      }],
    };
    const data = await shopifyGraphQL(mutation, variables);
    const errors = data.data?.metafieldsSet?.userErrors || [];
    if (errors.length) return res.status(400).json({ error: 'Shopify rejected', details: errors });
    // An offline machine takes its metres out of the day's capacity.
    try { await recomputeAll(); } catch (e) { console.error('recompute after machine toggle failed:', e.message); }
    res.json({ ok: true, machine: M, online });
  } catch (e) {
    console.error('POST /api/machine error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── API: customer-facing order tracker ───────────────────────────────────
// GET /api/track?order=1234 → returns { found, name, machine, setupAt, fulfillmentStatus, displayFinancialStatus }
// No auth — designed for the storefront tracker form. Only exposes setup info.
// ─── API: bulk-assign machine + setup time from a CSV upload ──────────────
// Body: { orders: ["DTFN26807", ...], machine: "A"|"B"|"C", setupAt: ISO string }
// For each order, skip if setup_at is already stamped, else set
// custom.machine + custom.setup_at + custom.last_commented_machine and
// post a Timeline comment. Returns per-order status.
app.post('/api/bulk-assign', requireAuth, async (req, res) => {
  try {
    const { orders, machine, setupAt } = req.body || {};
    if (!Array.isArray(orders) || orders.length === 0) {
      return res.status(400).json({ error: 'orders must be a non-empty array' });
    }
    const M = String(machine || '').toUpperCase();
    if (!VALID_MACHINES.includes(M)) {
      return res.status(400).json({ error: 'machine must be one of: ' + VALID_MACHINES.join(', ') });
    }
    const setupIso = setupAt && !isNaN(new Date(setupAt))
      ? new Date(setupAt).toISOString()
      : new Date().toISOString();

    // Look up each order, sequentially to be gentle on the API.
    const results = [];
    for (const raw of orders) {
      const cleaned = String(raw || '').replace(/^#/, '').trim();
      if (!/^[A-Za-z0-9_\-]+$/.test(cleaned)) {
        results.push({ order: raw, status: 'invalid' });
        continue;
      }
      try {
        // Try `name:#cleaned` and `name:cleaned` (Shopify is finicky)
        let found = null;
        for (const q of [`name:#${cleaned}`, `name:${cleaned}`]) {
          const data = await shopifyGraphQL(`
            query($q: String!) {
              orders(first: 1, query: $q) {
                edges {
                  node {
                    id
                    name
                    setupAt: metafield(namespace: "custom", key: "setup_at") { value }
                    machineMf: metafield(namespace: "custom", key: "machine") { value }
                  }
                }
              }
            }
          `, { q });
          const node = data.data?.orders?.edges?.[0]?.node;
          if (node) { found = node; break; }
        }
        if (!found) {
          results.push({ order: cleaned, status: 'not_found' });
          continue;
        }

        // Skip if already stamped (overwrite policy = skip)
        if (found.setupAt?.value) {
          results.push({ order: cleaned, name: found.name, status: 'skipped', reason: 'already stamped' });
          continue;
        }

        // Set metafields
        const setRes = await shopifyGraphQL(`
          mutation($mf: [MetafieldsSetInput!]!) {
            metafieldsSet(metafields: $mf) {
              userErrors { field message }
            }
          }
        `, {
          mf: [
            { ownerId: found.id, namespace: 'custom', key: 'machine',
              type: 'single_line_text_field', value: M },
            { ownerId: found.id, namespace: 'custom', key: 'setup_at',
              type: 'date_time', value: setupIso },
            { ownerId: found.id, namespace: 'custom', key: 'last_commented_machine',
              type: 'single_line_text_field', value: M },
          ],
        });
        const errs = setRes.data?.metafieldsSet?.userErrors || [];
        if (errs.length) {
          results.push({ order: cleaned, name: found.name, status: 'error', message: JSON.stringify(errs) });
          continue;
        }

        // Post timeline comment (best-effort)
        const stamp = new Date(setupIso).toLocaleString('en-GB', {
          timeZone: 'Europe/London',
          day: '2-digit', month: 'short', year: 'numeric',
          hour: '2-digit', minute: '2-digit',
        });
        try {
          await postTimelineComment(found.id, `Setup on Machine ${M} at ${stamp} (bulk CSV)`);
        } catch (e) {
          console.error('bulk-assign postTimelineComment failed for', cleaned, e.message);
        }

        results.push({ order: cleaned, name: found.name, status: 'updated' });
      } catch (e) {
        console.error('bulk-assign error for', cleaned, e);
        results.push({ order: cleaned, status: 'error', message: e.message });
      }
    }

    // Re-sync machine queues at the end
    try { await recalculateMachineQueues(); } catch (_) {}

    const summary = {
      total: results.length,
      updated:   results.filter(r => r.status === 'updated').length,
      skipped:   results.filter(r => r.status === 'skipped').length,
      not_found: results.filter(r => r.status === 'not_found').length,
      errors:    results.filter(r => r.status === 'error' || r.status === 'invalid').length,
    };
    res.json({ summary, results });
  } catch (e) {
    console.error('POST /api/bulk-assign error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/track', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  try {
    let raw = (req.query.order || '').toString().trim();
    if (!raw) return res.status(400).json({ error: 'Provide ?order=N' });
    // Normalise: strip leading '#' if present. Allow letters + digits
    // (Shopify order prefixes like DTFN25398) plus dashes/underscores.
    const cleaned = raw.replace(/^#/, '').trim();
    if (!/^[A-Za-z0-9_\-]+$/.test(cleaned)) {
      return res.status(400).json({ error: 'Invalid order number format' });
    }
    const query = `
      query LookupOrder($q: String!) {
        orders(first: 1, query: $q) {
          edges {
            node {
              id
              name
              displayFulfillmentStatus
              displayFinancialStatus
              machine: metafield(namespace: "custom", key: "machine") { value }
              setupAt: metafield(namespace: "custom", key: "setup_at") { value }
            }
          }
        }
      }
    `;
    // Try the order name verbatim (e.g. DTFN25398). If no match, retry with
    // a '#' prefix (the default Shopify name format like #1234).
    let data = await shopifyGraphQL(query, { q: `name:${cleaned}` });
    if (!(data.data?.orders?.edges || []).length) {
      data = await shopifyGraphQL(query, { q: `name:#${cleaned}` });
    }
    const edge = data.data?.orders?.edges?.[0];
    if (!edge) return res.json({ found: false });
    const node = edge.node;
    res.json({
      found: true,
      name: node.name,
      machine: node.machine?.value || null,
      setupAt: node.setupAt?.value || null,
      fulfillmentStatus: node.displayFulfillmentStatus,
      financialStatus: node.displayFinancialStatus,
    });
  } catch (e) {
    console.error('GET /api/track error:', e);
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// ─── Helper: refresh the per-machine queue metafields ────────────────────
// Everything is derived in one place now (recomputeAll), so DTF metres, UV
// metres and every machine queue always come from the same read of the open
// order list. Kept as a named helper because /api/bulk-assign calls it.
async function recalculateMachineQueues() {
  const scan = await recomputeAll();
  return scan.dtfByMachine;
}

// ─── Helper: stamp custom.setup_at when machine assigned but setup_at empty ─
// ─── Helper: post a comment to the order's Timeline ───────────────────────
// Tries Shopify Admin GraphQL's commentEventCreate mutation. If that's
// not available, falls back to appending to the order's Notes field.
async function postTimelineComment(orderGid, body) {
  const result = await shopifyGraphQL(`
    mutation PostComment($subjectId: ID!, $body: String!) {
      commentEventCreate(input: { subjectId: $subjectId, body: $body }) {
        commentEvent { id }
        userErrors { field message }
      }
    }
  `, { subjectId: orderGid, body });

  // Surface top-level GraphQL errors (e.g. mutation doesn't exist on this API version)
  if (result.errors?.length) {
    console.error('commentEventCreate GraphQL errors:', JSON.stringify(result.errors));
    // Fall back to Notes append so the comment isn't lost
    return appendOrderNoteFallback(orderGid, body);
  }
  const errs = result.data?.commentEventCreate?.userErrors || [];
  if (errs.length) {
    console.error('commentEventCreate userErrors:', JSON.stringify(errs));
    return appendOrderNoteFallback(orderGid, body);
  }
  console.log('Timeline comment posted on', orderGid);
}

// Fallback: append to Order.note field if commentEventCreate isn't available.
async function appendOrderNoteFallback(orderGid, line) {
  const data = await shopifyGraphQL(`
    query GetNote($id: ID!) { order(id: $id) { note } }
  `, { id: orderGid });
  const current = (data.data?.order?.note || '').trim();
  const newNote = current ? current + '\n' + line : line;
  const result = await shopifyGraphQL(`
    mutation UpdateNote($input: OrderInput!) {
      orderUpdate(input: $input) {
        order { id }
        userErrors { field message }
      }
    }
  `, { input: { id: orderGid, note: newNote } });
  const errs = result.data?.orderUpdate?.userErrors || [];
  if (errs.length) console.error('appendOrderNoteFallback errors:', JSON.stringify(errs));
  else console.log('Note fallback used on', orderGid);
}

async function maybeStampSetupAt(orderGid) {
  const data = await shopifyGraphQL(`
    query Check($id: ID!) {
      order(id: $id) {
        machine: metafield(namespace: "custom", key: "machine") { value }
        setupAt: metafield(namespace: "custom", key: "setup_at") { value }
        lastCommented: metafield(namespace: "custom", key: "last_commented_machine") { value }
      }
    }
  `, { id: orderGid });
  const machine = (data.data?.order?.machine?.value || '').toUpperCase();
  const setupAt = data.data?.order?.setupAt?.value;
  const lastCommented = (data.data?.order?.lastCommented?.value || '').toUpperCase();
  console.log(`maybeStampSetupAt ${orderGid} machine=${machine || '(none)'} setupAt=${setupAt ? 'set' : 'empty'} lastCommented=${lastCommented || '(none)'}`);

  // Post a comment whenever machine assignment changes (or is set the first time).
  if (VALID_MACHINES.includes(machine) && machine !== lastCommented) {
    const nowIso = new Date().toISOString();
    const metafields = [];
    // Stamp setup_at only the first time
    if (!setupAt) {
      metafields.push({
        ownerId: orderGid,
        namespace: 'custom',
        key: 'setup_at',
        type: 'date_time',
        value: nowIso,
      });
    }
    // Record which machine we've commented about so we don't double-post
    metafields.push({
      ownerId: orderGid,
      namespace: 'custom',
      key: 'last_commented_machine',
      type: 'single_line_text_field',
      value: machine,
    });
    await shopifyGraphQL(`
      mutation Stamp($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }
    `, { metafields });

    // Post timeline comment
    const stamp = new Date().toLocaleString('en-GB', {
      timeZone: 'Europe/London',
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
    const verb = lastCommented ? 'Reassigned to' : 'Setup on';
    try {
      await postTimelineComment(orderGid, `${verb} Machine ${machine} at ${stamp}`);
    } catch (e) {
      console.error('postTimelineComment failed for', orderGid, e.message);
    }
  }
}

// ─── Debug endpoint ────────────────────────────────────────────────────────
app.get('/api/debug', requireAuth, async (_req, res) => {
  const mask = (s) => {
    if (!s) return null;
    if (s.length < 12) return '***SHORT***';
    return `${s.slice(0, 6)}_${s.slice(-4)} (length ${s.length})`;
  };
  const info = {
    SHOPIFY_SHOP_DOMAIN: SHOPIFY_SHOP_DOMAIN || '(missing)',
    SHOPIFY_ACCESS_TOKEN: mask(SHOPIFY_ACCESS_TOKEN),
    SHOPIFY_API_KEY: mask(SHOPIFY_API_KEY),
    SHOPIFY_API_SECRET: mask(SHOPIFY_API_SECRET),
    ADMIN_PASS: mask(ADMIN_PASS),
    GRAPHQL_URL,
    apiVersion: API_VERSION,
    oauthScopes: OAUTH_SCOPES,
    deploymentRegion: process.env.VERCEL_REGION || 'local',
  };
  try {
    const test = await shopifyGraphQL('{ shop { name id myshopifyDomain } }');
    info.shopifyTest = { ok: true, shop: test.data?.shop };
  } catch (e) {
    info.shopifyTest = { ok: false, error: e.message };
  }
  res.json(info);
});

// ─── Webhook: orders/paid + orders/fulfilled + orders/cancelled ───────────
// Auto-updates dtfcapacity.used based on DTF SKUs in the order.
// Uses an order-level metafield workshop_status.dtf_queued_cm as an
// idempotency marker — each order can only add once and only subtract once.
function verifyShopifyHmac(req) {
  const hmac = req.headers['x-shopify-hmac-sha256'];
  if (!hmac || !req.rawBody || !SHOPIFY_API_SECRET) return false;
  const expected = crypto.createHmac('sha256', SHOPIFY_API_SECRET)
    .update(req.rawBody)
    .digest('base64');
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(hmac)
    );
  } catch {
    return false;
  }
}

// Roll length (cm) consumed by one unit of a piece measuring a x b cm.
// The piece can be laid either way round on the 56 cm roll; take whichever
// orientation wastes less roll. Reproduces the hand-tuned DTF_TILED numbers.
function bestFitCmPerUnit(a, b, rollWidthCm = ROLL_WIDTH_CM) {
  const options = [];
  if (a > 0 && a <= rollWidthCm) options.push(b / Math.floor(rollWidthCm / a));
  if (b > 0 && b <= rollWidthCm) options.push(a / Math.floor(rollWidthCm / b));
  if (!options.length) return 0;   // neither side fits across the roll
  return Math.min(...options);
}

// Film length (cm) consumed by ONE unit of a UV-DTF SKU, or 0 if the SKU is
// not UV-DTF production work.
//
// Recognised shapes (case-insensitive):
//   59x100-UVDTF       gang sheet, full 59 cm film width -> 100 cm of film
//   59x100-UVDTF-LT    low-tack film, same print
//   59x100-UVDTF-RO    rush order, same print
//   UVDTF_GANG_150     alternative gang naming, 150 cm of film
// Samples and colour swatches are offcuts, not scheduled production, so they
// are excluded — exactly as DTF-SMPL is on the DTF side.
function uvSkuToCm(rawSku) {
  let sku = String(rawSku || '').trim().toUpperCase();
  if (!sku) return 0;
  if (!(sku.includes('UVDTF') || sku.includes('UV-DTF') || sku.includes('UV_DTF'))) return 0;
  if (sku.includes('SMPL') || sku.includes('SAMPLE') || sku.includes('SWTCH') || sku.includes('SWATCH')) return 0;

  // Service / film-variant suffixes that don't change the printed length.
  let stripped;
  do {
    stripped = sku;
    sku = sku.replace(/[_-](RO|LT|CUT)$/, '');
  } while (sku !== stripped);

  // Gang sheets named UVDTF_GANG_<n> / UV-DTF_GANG_<n>.
  const gang = sku.match(/^UV[_-]?DTF[_-]GANG[_-](\d+(?:\.\d+)?)$/);
  if (gang) return Number(gang[1]);

  // Sized sheets, e.g. 59x100-UVDTF. A 59-wide sheet is full film width and
  // consumes its whole length; anything narrower gets tiled across the film.
  const sized = sku.match(/^(\d+(?:\.\d+)?)X(\d+(?:\.\d+)?)[_-]UVDTF$/);
  if (sized) return bestFitCmPerUnit(Number(sized[1]), Number(sized[2]), UV_FILM_WIDTH_CM);

  console.warn(`uvSkuToCm: unrecognised UV-DTF SKU "${rawSku}" — counted as 0 m`);
  return 0;
}

// Roll length (cm) consumed by ONE unit of the given SKU, or 0 if the SKU
// doesn't consume DTF roll at all (services, UV-DTF, sublimation, samples).
//
// Parsed from the SKU rather than looked up in a fixed list, so renaming or
// adding a size in Shopify no longer silently stops the queue from updating.
// Recognised shapes (case-insensitive; "_RO" rush-order and "_CUT" cut-service
// suffixes are stripped first, in any order — they don't change the print):
//   DTF_GANG_150      full-width gang sheet, 150 cm of roll
//   ECO_GANG_150      same, any <PREFIX>_GANG_<n> film (ECO paper-base, etc.)
//   DTF_A4 / DTF_A3   fixed sheet sizes (legacy A4-DTF / A3-DTF also work)
//   25x55-DTF         individual transfer, tiled across the roll
function skuToCm(rawSku) {
  let sku = String(rawSku || '').trim().toUpperCase();
  if (!sku) return 0;

  // UV-DTF is a different printer and a different department — never counts
  // toward the DTF roll queue. Checked first so nothing below can match it.
  if (sku.includes('UVDTF') || sku.includes('UV-DTF') || sku.includes('UV_DTF')) return 0;

  // Service suffixes that don't change what gets printed:
  //   _RO  = rush order (quicker turnaround)
  //   _CUT = we cut the sheet for them
  // Stripped repeatedly so combinations like DTF_GANG_100_CUT_RO also resolve.
  let stripped;
  do {
    stripped = sku;
    sku = sku.replace(/[_-](RO|CUT)$/, '');
  } while (sku !== stripped);

  // Gang sheets: full roll width, length in cm given in the SKU. The prefix is
  // the film type (DTF, ECO, ...) — any of them consumes the same roll length,
  // so match on the _GANG_<n> shape rather than on one hardcoded prefix.
  const gang = sku.match(/^[A-Z0-9]+[_-]GANG[_-](\d+(?:\.\d+)?)$/);
  if (gang) return Number(gang[1]);

  // Fixed sheet sizes: DTF_A4 / DTF_A3, or the legacy A4-DTF / A3-DTF.
  const sheet = sku.match(/^DTF[_-](A\d)$/) || sku.match(/^(A\d)[_-]DTF$/);
  if (sheet) {
    const dims = DTF_SHEETS[sheet[1]];
    if (dims) return bestFitCmPerUnit(dims.width, dims.length);
    console.warn(`skuToCm: unknown sheet size in SKU "${rawSku}" — not counted`);
    return 0;
  }

  // Individual transfers, e.g. 25x55-DTF. Use the explicit table when present,
  // otherwise read the two dimensions straight out of the SKU.
  const known = DTF_TILED_UPPER[sku];
  if (known) return bestFitCmPerUnit(known.width, known.length);

  const parsed = sku.match(/^(\d+(?:\.\d+)?)X(\d+(?:\.\d+)?)[_-]DTF$/);
  if (parsed) return bestFitCmPerUnit(Number(parsed[1]), Number(parsed[2]));

  // Anything else consumes no roll. Log SKUs that look like they should have
  // matched, so a future rename or new line shows up in the Vercel logs
  // instead of silently reading as zero.
  const looksPrintable = sku.includes('DTF') || sku.includes('GANG');
  if (looksPrintable && !sku.includes('SMPL') && !sku.includes('SAMPLE')) {
    console.warn(`skuToCm: unrecognised printable SKU "${rawSku}" — counted as 0 m`);
  }
  return 0;
}

// Returns the total metres of DTF roll consumed by these line items.
// IMPORTANT: dtfcapacity.total and dtfcapacity.used metafields are in METRES,
// so this must return metres for the webhook adds/subtracts to be correct.
function lineItemsToMeters(lineItems = []) {
  let totalCm = 0;
  for (const item of lineItems) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    totalCm += skuToCm(item.sku) * qty;
  }
  return Math.round(totalCm) / 100;
}

// Same, for UV-DTF film. Returns METRES, to match uvcapacity.used.
function uvLineItemsToMeters(lineItems = []) {
  let totalCm = 0;
  for (const item of lineItems) {
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    totalCm += uvSkuToCm(item.sku) * qty;
  }
  return Math.round(totalCm) / 100;
}

// NOTE: the metafield is named `dtf_queued_cm` for back-compat with the
// existing Order metafield definition (custom.dtf_queued_cm), but the value
// is actually stored in METRES to match the dtfcapacity.used unit.
async function getOrderQueuedMeters(orderGid) {
  const data = await shopifyGraphQL(`
    query OrderQueued($id: ID!) {
      order(id: $id) {
        metafield(namespace: "custom", key: "custom_dtf_queued_cm") { value }
      }
    }
  `, { id: orderGid });
  const v = data.data?.order?.metafield?.value;
  return v ? Number(v) : 0;
}

async function setOrderQueuedMeters(orderGid, meters) {
  const mutation = `
    mutation SetOrderQueued($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        userErrors { field message }
      }
    }
  `;
  const variables = {
    metafields: [{
      ownerId: orderGid,
      namespace: 'custom',
      key: 'custom_dtf_queued_cm',
      type: 'number_decimal',
      value: String(meters),
    }],
  };
  const data = await shopifyGraphQL(mutation, variables);
  const errors = data.data?.metafieldsSet?.userErrors || [];
  if (errors.length) throw new Error('setOrderQueuedMeters errors: ' + JSON.stringify(errors));
}

// ─── Per-order UV film total ──────────────────────────────────────────────
// custom.uvdtf_queued_cm is the UV sibling of custom.custom_dtf_queued_cm, so
// a mixed DTF + UV-DTF order shows both halves on its order page: how many
// metres of DTF roll and how many metres of UV film it still needs.
//
// The key ends in "_cm" to match its DTF sibling, but the value is in METRES,
// like every other figure in this app.
//
// This field is for VISIBILITY ONLY. The UV queue is always re-derived from
// line items in scanOpenOrders(), so a wrong or missing value here can never
// corrupt the capacity bar — it just corrects itself on the next webhook.
async function syncOrderUvMeters(orderGid, meters) {
  const target = Math.max(0, round2(meters));
  const data = await shopifyGraphQL(`
    query OrderUvQueued($id: ID!) {
      order(id: $id) {
        metafield(namespace: "custom", key: "uvdtf_queued_cm") { value }
      }
    }
  `, { id: orderGid });
  const raw = data.data?.order?.metafield?.value;
  const current = raw == null ? null : Number(raw);

  // Writing an unchanged value fires another orders/updated webhook, which
  // comes straight back here — so only write when the figure actually moves.
  if (current !== null && Number.isFinite(current) && Math.abs(current - target) < 0.005) return target;
  // Nothing stored and nothing to store: don't create an empty 0 on every
  // DTF-only order.
  if (current === null && target === 0) return 0;

  const res = await shopifyGraphQL(`
    mutation SetOrderUvQueued($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        userErrors { field message }
      }
    }
  `, {
    metafields: [{
      ownerId: orderGid,
      namespace: 'custom',
      key: 'uvdtf_queued_cm',
      type: 'number_decimal',
      value: String(target),
    }],
  });
  const errs = res.data?.metafieldsSet?.userErrors || [];
  if (errs.length) console.error('syncOrderUvMeters errors:', JSON.stringify(errs), 'order:', orderGid);
  return target;
}

// ─── Source of truth: recompute the queue from the orders still outstanding ─
// dtfcapacity.used used to be a running total (+= on paid, -= on fulfilled).
// Any missed webhook, hand-typed value or order archived without being
// fulfilled left a permanent error that could never correct itself — it drifted
// 140 m out by Sept 2026. We now MEASURE instead of counting: every webhook
// re-derives the figures from the orders that are genuinely open, so a bad
// reading fixes itself on the very next order.
//
// NOTE the `status:open` half of the filter: a plain fulfillment_status search
// also returns CANCELLED orders, which would inflate every total.
const OPEN_ORDERS_QUERY = 'fulfillment_status:unfulfilled AND status:open';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// One pass over every open, unfulfilled, non-cancelled order, returning both
// departments' figures. Deliberately a single scan: DTF metres, UV metres and
// the per-machine queues can then never disagree because they were read at
// slightly different moments.
async function scanOpenOrders() {
  let after = null;
  let dtfMeters = 0;
  let uvMeters = 0;
  let orders = 0;
  // Derived from the machine lists so adding a machine can never leave a gap
  // here (a missing key made totals[m] undefined -> NaN -> Shopify rejected the
  // whole mutation, silently freezing EVERY machine's queue).
  const dtfByMachine = Object.fromEntries(VALID_MACHINES.map(m => [m, 0]));
  const uvByMachine = Object.fromEntries(UV_MACHINES.map(m => [m, 0]));

  for (let page = 0; page < 40; page++) {   // hard cap: 40 x 50 = 2000 orders
    const data = await shopifyGraphQL(`
      query OpenOrders($q: String!, $after: String) {
        orders(first: 50, after: $after, query: $q) {
          pageInfo { hasNextPage endCursor }
          edges {
            node {
              id
              machine: metafield(namespace: "custom", key: "machine") { value }
              uvMachine: metafield(namespace: "custom", key: "uv_machine") { value }
              queued: metafield(namespace: "custom", key: "custom_dtf_queued_cm") { value }
              lineItems(first: 50) { edges { node { sku quantity } } }
            }
          }
        }
      }
    `, { q: OPEN_ORDERS_QUERY, after });
    const conn = data.data?.orders;
    if (!conn) break;
    for (const edge of conn.edges || []) {
      const node = edge.node;
      const items = (node.lineItems?.edges || []).map(e => e.node);
      dtfMeters += lineItemsToMeters(items);
      const uv = uvLineItemsToMeters(items);
      uvMeters += uv;
      orders++;

      // DTF per-machine totals come from the stamped order metafield, because
      // that is what the workshop actually committed to a given machine.
      const m = (node.machine?.value || '').trim().toUpperCase();
      if (Object.prototype.hasOwnProperty.call(dtfByMachine, m)) {
        dtfByMachine[m] += Number(node.queued?.value) || 0;
      }

      // UV work splits by custom.uv_machine once there is more than one UV
      // printer. With a single printer everything lands on it. UV_MACHINES[0]
      // is always a real key, so an unexpected value can't create an
      // undefined -> NaN total.
      if (uv > 0) {
        const raw = (node.uvMachine?.value || '').trim().toUpperCase();
        const target = UV_MACHINES.includes(raw) ? raw : UV_MACHINES[0];
        uvByMachine[target] += uv;
      }
    }
    if (!conn.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }

  const roundAll = (obj) =>
    Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, round2(v)]));
  return {
    orders,
    dtfMeters: round2(dtfMeters),
    uvMeters: round2(uvMeters),
    dtfByMachine: roundAll(dtfByMachine),
    uvByMachine: roundAll(uvByMachine),
  };
}

// Everything recomputeAll needs, in one round trip (shop id included).
async function readCapacitySnapshot() {
  const data = await shopifyGraphQL(`
    {
      shop {
        id
        ${[...VALID_MACHINES, ...UV_MACHINES].map(m => `online${m}: metafield(namespace: "${machineNamespace(m)}", key: "machine_${m.toLowerCase()}_online") { value }`).join('\n        ')}
        dtfUsed:  metafield(namespace: "dtfcapacity", key: "used")  { value }
        uvUsed:   metafield(namespace: "uvcapacity",  key: "used")  { value }
        uvStatus: metafield(namespace: "workshop_status", key: "uv_dtf") { value }
        closedDays: metafield(namespace: "workshop_status", key: "closed_days") { value }
      }
    }
  `);
  const shop = data.data?.shop || {};
  const isOnline = m => shop[`online${m}`]?.value === 'true';
  return {
    shopGid: shop.id,
    dtfTotal: capacityLeft(VALID_MACHINES.filter(isOnline), shop.closedDays?.value),
    dtfUsed: Number(shop.dtfUsed?.value || 0),
    uvTotal: capacityLeft(UV_MACHINES.filter(isOnline), shop.closedDays?.value),
    uvUsed: Number(shop.uvUsed?.value || 0),
    uvStatus: (shop.uvStatus?.value || '').toLowerCase(),
  };
}

// Derives a status pill from how full a department is as a PERCENTAGE of its
// configured daily capacity, NOT from absolute metres. Thresholds match the
// capacity bar colours used in the admin app and theme:
//   <40% not_busy · 40–74% moderate · 75–99% busy · >=100% full_capacity
// Returns null when no usable total is configured — callers must then leave the
// existing status untouched rather than guessing.
function queueToStatus(usedMeters, totalMeters) {
  const total = Number(totalMeters);
  const used = Number(usedMeters);
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(used) || used < 0) return null;
  const pct = (used / total) * 100;
  if (pct < 40) return 'not_busy';
  if (pct < 75) return 'moderate';
  if (pct < 100) return 'busy';
  return 'full_capacity';
}

// Recomputes and stores every derived figure: DTF used + machine queues + DTF
// status pill, and UV used + machine queues + UV status pill. One mutation, so
// a rejection can never leave half the dashboard stale.
async function recomputeAll() {
  const scan = await scanOpenOrders();
  const snap = await readCapacitySnapshot();
  if (!snap.shopGid) throw new Error('recomputeAll: could not load shop ID');

  const nowIso = new Date().toISOString();
  // Never let a NaN reach Shopify: one bad value rejects the WHOLE mutation.
  const safe = (v) => String(Number.isFinite(Number(v)) ? Math.max(0, round2(v)) : 0);

  const metafields = [
    // shortcut: only refreshed by order webhooks, add a cron if quiet spells leave it stale
    { ownerId: snap.shopGid, namespace: 'dtfcapacity', key: 'total',
      type: 'number_decimal', value: safe(snap.dtfTotal) },
    { ownerId: snap.shopGid, namespace: 'uvcapacity', key: 'total',
      type: 'number_decimal', value: safe(snap.uvTotal) },
    { ownerId: snap.shopGid, namespace: 'dtfcapacity', key: 'used',
      type: 'number_decimal', value: safe(scan.dtfMeters) },
    { ownerId: snap.shopGid, namespace: 'workshop_status', key: 'dtf_updated',
      type: 'date_time', value: nowIso },
    ...VALID_MACHINES.map(m => ({
      ownerId: snap.shopGid, namespace: 'dtfcapacity',
      key: `machine_${m.toLowerCase()}_queue`,
      type: 'number_decimal', value: safe(scan.dtfByMachine[m]),
    })),
    { ownerId: snap.shopGid, namespace: 'uvcapacity', key: 'used',
      type: 'number_decimal', value: safe(scan.uvMeters) },
    ...UV_MACHINES.map(m => ({
      ownerId: snap.shopGid, namespace: 'uvcapacity',
      key: `machine_${m.toLowerCase()}_queue`,
      type: 'number_decimal', value: safe(scan.uvByMachine[m]),
    })),
  ];

  const dtfStatus = queueToStatus(scan.dtfMeters, snap.dtfTotal);
  if (dtfStatus) {
    metafields.push({
      ownerId: snap.shopGid, namespace: 'workshop_status', key: 'dtf',
      type: 'single_line_text_field', value: dtfStatus,
    });
  } else {
    console.warn('recomputeAll: no DTF machine is online — leaving workshop_status.dtf unchanged');
  }

  const uvStatus = queueToStatus(scan.uvMeters, snap.uvTotal);
  const uvChanged = Math.abs(snap.uvUsed - scan.uvMeters) >= 0.01;
  if (uvStatus) {
    metafields.push({
      ownerId: snap.shopGid, namespace: 'workshop_status', key: 'uv_dtf',
      type: 'single_line_text_field', value: uvStatus,
    });
  } else {
    console.warn('recomputeAll: UV printer is offline — leaving workshop_status.uv_dtf unchanged');
  }
  // Only move the UV timestamp when UV actually moved, so a DTF-only order
  // doesn't make the storefront claim the UV department just updated.
  if (uvChanged || (uvStatus && uvStatus !== snap.uvStatus)) {
    metafields.push({
      ownerId: snap.shopGid, namespace: 'workshop_status', key: 'uv_dtf_updated',
      type: 'date_time', value: nowIso,
    });
  }

  const data = await shopifyGraphQL(`
    mutation Write($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        userErrors { field message }
      }
    }
  `, { metafields });
  const errors = data.data?.metafieldsSet?.userErrors || [];
  if (errors.length) {
    // Loud, because a silently swallowed rejection here once froze every
    // machine queue for two hours without anything looking wrong.
    console.error('recomputeAll rejected by Shopify:', JSON.stringify(errors),
      'payload:', JSON.stringify({ dtf: scan.dtfByMachine, uv: scan.uvByMachine }));
    throw new Error('recomputeAll errors: ' + JSON.stringify(errors));
  }

  const dtfDrift = round2(snap.dtfUsed - scan.dtfMeters);
  const uvDrift = round2(snap.uvUsed - scan.uvMeters);
  if (Math.abs(dtfDrift) >= 0.01 || Math.abs(uvDrift) >= 0.01) {
    console.log(`recomputeAll across ${scan.orders} open orders — DTF ${snap.dtfUsed}m → ${scan.dtfMeters}m (drift ${dtfDrift}m), UV ${snap.uvUsed}m → ${scan.uvMeters}m (drift ${uvDrift}m)`);
  }
  return scan;
}

app.post('/api/webhooks/orders', async (req, res) => {
  // Always 200 quickly so Shopify doesn't retry — handle errors silently.
  if (!verifyShopifyHmac(req)) {
    console.error('Webhook HMAC verification failed');
    return res.status(401).send('Invalid HMAC');
  }
  const topic = req.headers['x-shopify-topic']; // e.g. "orders/paid"
  const order = req.body;
  const orderId = order?.id;
  if (!orderId) return res.status(200).send('no order id');

  const orderGid = `gid://shopify/Order/${orderId}`;
  try {
    if (topic === 'orders/paid') {
      const meters = lineItemsToMeters(order.line_items);
      const uvMeters = uvLineItemsToMeters(order.line_items);
      // UV-only orders have no DTF metres but still need the UV queue redone,
      // so both departments are checked before bailing out.
      if (meters <= 0 && uvMeters <= 0) return res.status(200).send('nothing to print');

      // custom.custom_dtf_queued_cm is both the per-machine queue source and
      // the idempotency marker, so it is only ever stamped once.
      if (meters > 0) {
        const alreadyQueued = await getOrderQueuedMeters(orderGid);
        if (alreadyQueued > 0) {
          console.log(`Order ${orderId} already queued at ${alreadyQueued}m — not re-stamping`);
        } else {
          // Stamp the order first so the recompute below and the machine
          // queues both see it.
          await setOrderQueuedMeters(orderGid, meters);
        }
      }
      // UV is recomputed from line items every time, so this stamp is purely
      // so the UV half of a mixed order is visible on the order page.
      await syncOrderUvMeters(orderGid, uvMeters);
      const scan = await recomputeAll();
      console.log(`Order ${orderId} paid → +${meters}m DTF / +${uvMeters}m UV (queues now DTF ${scan.dtfMeters}m, UV ${scan.uvMeters}m)`);
    } else if (topic === 'orders/fulfilled' || topic === 'orders/cancelled') {
      // The order has left the queue. Clear its stamp, then recompute — no
      // subtraction to get wrong, and orders that never had a stamp (paid
      // before a fix, or bulk-imported) now drop out correctly too.
      const queuedMeters = await getOrderQueuedMeters(orderGid);
      if (queuedMeters > 0) await setOrderQueuedMeters(orderGid, 0);
      await syncOrderUvMeters(orderGid, 0);
      const scan = await recomputeAll();
      console.log(`Order ${orderId} ${topic} → released ${queuedMeters}m (DTF queue now ${scan.dtfMeters}m, UV ${scan.uvMeters}m)`);
    } else if (topic === 'orders/updated') {
      // Line items can change after payment (edits, partial refunds), so the
      // queue is re-derived here too.
      //
      // Mirror the same open/closed test the queue uses, so an order that has
      // shipped or been cancelled or archived drops its UV stamp rather than
      // having it resurrected from line items that are no longer outstanding.
      const stillOpen = !order.cancelled_at
        && !order.closed_at
        && order.fulfillment_status !== 'fulfilled';
      await syncOrderUvMeters(orderGid, stillOpen ? uvLineItemsToMeters(order.line_items) : 0);
      const scan = await recomputeAll();
      try {
        await maybeStampSetupAt(orderGid);
      } catch (e) {
        console.error('maybeStampSetupAt failed for', orderGid, e.message);
      }
      console.log(`Order ${orderId} updated → DTF queue now ${scan.dtfMeters}m, UV ${scan.uvMeters}m`);
    } else {
      console.log(`Webhook topic ${topic} not handled`);
    }
    res.status(200).send('ok');
  } catch (e) {
    console.error('Webhook handler error:', e && (e.stack || e.message || e));
    res.status(200).send('handled with errors');
  }
});

app.get('/healthz', (_req, res) => res.send('ok'));

export default app;
