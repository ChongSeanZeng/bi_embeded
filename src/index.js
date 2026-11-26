// Cloudflare Worker: serves public/ as static assets and issues Power BI embed tokens.
// Static files are served by the assets binding before this code runs; only requests
// that don't match a file (e.g. /api/embed-token) reach fetch() below.

const PBI = 'https://api.powerbi.com/v1.0/myorg';
const REFRESH_MARGIN_MS = 10 * 60 * 1000; // regenerate the embed token when < 10 min remain
const CACHE_KEY = 'https://embed-token.internal/v1'; // never a real URL; only used as a Cache API key

// Per-isolate memory caches. Isolates are short-lived and not shared between
// data centres, so the Cache API below backs this up within a data centre.
let aad = null; // { token, exp }
let cached = null; // embed info

const fresh = (info) =>
  info && new Date(info.expiration).getTime() - Date.now() > REFRESH_MARGIN_MS;

// Client-credentials flow against Entra ID (replaces @azure/msal-node)
async function getAadToken(env) {
  if (aad && aad.exp - Date.now() > 5 * 60 * 1000) return aad.token;
  const res = await fetch(`https://login.microsoftonline.com/${env.TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.CLIENT_ID,
      client_secret: env.CLIENT_SECRET,
      scope: 'https://analysis.windows.net/powerbi/api/.default',
    }),
  });
  if (!res.ok) throw new Error(`AAD ${res.status} ${await res.text()}`);
  const j = await res.json();
  aad = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return aad.token;
}

async function pbi(env, method, path, body) {
  const res = await fetch(`${PBI}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await getAadToken(env)}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Power BI ${res.status} ${await res.text()}`);
  return res.json();
}

async function buildEmbedInfo(env) {
  const base = `/groups/${env.WORKSPACE_ID}/reports/${env.REPORT_ID}`;
  const report = await pbi(env, 'GET', base);
  const token = await pbi(env, 'POST', `${base}/GenerateToken`, {
    accessLevel: 'View',
    datasetId: report.datasetId, // lets the token cover the dataset too
  });
  return {
    reportId: report.id,
    embedUrl: report.embedUrl,
    accessToken: token.token,
    expiration: token.expiration,
  };
}

// One embed token is shared by all visitors (same identity, no RLS).
// Lookup order: isolate memory -> data-centre Cache API -> Power BI.
// The Cache API is a no-op on *.workers.dev and works on a custom domain.
async function getEmbedInfo(env, ctx) {
  if (fresh(cached)) return cached;

  const cache = caches.default;
  const hit = await cache.match(CACHE_KEY);
  if (hit) {
    const info = await hit.json();
    if (fresh(info)) return (cached = info);
  }

  const info = await buildEmbedInfo(env);
  cached = info;
  const ttl = Math.floor((new Date(info.expiration).getTime() - Date.now() - REFRESH_MARGIN_MS) / 1000);
  if (ttl > 0) {
    ctx.waitUntil(
      cache.put(
        CACHE_KEY,
        new Response(JSON.stringify(info), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttl}` },
        }),
      ),
    );
  }
  return info;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/embed-token') {
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

      // Per-IP rate limit (binding configured in wrangler.jsonc)
      const ip = request.headers.get('CF-Connecting-IP') || 'local';
      const { success } = await env.LIMITER.limit({ key: ip });
      if (!success) return json({ error: 'Too many requests' }, 429);

      try {
        return json(await getEmbedInfo(env, ctx));
      } catch (e) {
        console.error(e);
        return json({ error: 'Failed to generate embed token' }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
