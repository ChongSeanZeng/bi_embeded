# Power BI Embedded (App Owns Data) on Cloudflare Workers

A minimal Cloudflare Worker that embeds a Power BI report for anonymous visitors. No sign-in is required. The Worker authenticates with an Entra ID service principal and hands the browser a short-lived embed token.

## How it works

```
Browser ──GET /api/embed-token──► Cloudflare Worker
                                   │ 1. Service principal gets an AAD token (client credentials)
                                   │ 2. Calls Power BI REST API GenerateToken for the report
Browser ◄── embedUrl + embed token ┘
Browser: powerbi.embed(tokenType = Embed)
```

Static files in `public/` are served from Cloudflare's edge by the assets binding; only `/api/embed-token` runs Worker code. The client secret never leaves the Worker. The browser only receives an embed token that expires in about an hour; the front end refreshes it automatically before expiry.

## Project structure

| File | Runs on | Purpose |
|---|---|---|
| `src/index.js` | Worker | Holds secrets, requests tokens from Entra ID and Power BI, serves `/api/embed-token` |
| `wrangler.jsonc` | Build/deploy | Worker name, static assets directory, rate limit |
| `public/index.html` | Browser | Page that loads the Power BI client library and `embed.js` |
| `public/embed.js` | Browser | Fetches the token, embeds the report, refreshes the token |

Everything in `public/` is sent to the browser, so never put secrets there.

## Prerequisites

- [Bun](https://bun.sh) (package manager and script runner; Wrangler is installed as a dev dependency)
- A Cloudflare account
- A Power BI report in a workspace on a Fabric / Power BI Embedded capacity (F, A or P SKU). Pro or PPU licenses alone are not enough for production embed tokens.

## Power BI and Entra ID setup (one time)

1. **Register an app** in Entra ID and create a client secret. Note the tenant ID, client ID and secret value.
2. **Create a security group** and add the app (service principal) to it.
3. In the **Power BI Admin portal → Tenant settings**, enable *Service principals can call Fabric public APIs* (also labelled *Allow service principals to use Power BI APIs*). Limit it to the security group from step 2.
4. **Add the service principal to the report's workspace** as Member or Admin. Add it directly, not through a group.
5. Make sure the workspace is assigned to a capacity.
6. Get the **workspace ID** and **report ID** from the report URL:
   `https://app.powerbi.com/groups/<WORKSPACE_ID>/reports/<REPORT_ID>/...`
7. If your tenant uses **Conditional Access for workload identities** with IP restrictions, allow Cloudflare's egress IPs or the token request will be rejected.

## Configuration

| Variable | Description |
|---|---|
| `TENANT_ID` | Entra ID tenant ID |
| `CLIENT_ID` | App registration (service principal) client ID |
| `CLIENT_SECRET` | App registration client secret |
| `WORKSPACE_ID` | Power BI workspace (group) ID |
| `REPORT_ID` | Power BI report ID |

## Run locally

```powershell
bun install
# create .env with the five variables above (KEY=value per line)
bun run dev
```

`wrangler dev` reads `.env` automatically and serves the app at <http://localhost:8787>. `.env` is listed in `.gitignore`; never commit it.

## Deploy

```powershell
bun x wrangler login

# Store all five values as encrypted secrets (one time, or when they change)
bun x wrangler secret put TENANT_ID
bun x wrangler secret put CLIENT_ID
bun x wrangler secret put CLIENT_SECRET
bun x wrangler secret put WORKSPACE_ID
bun x wrangler secret put REPORT_ID

bun run deploy
```

The app is then available at `https://pbi-embed.<your-subdomain>.workers.dev`. To use your own domain, add a custom domain under Workers & Pages → pbi-embed → Settings → Domains & Routes.

Secrets are kept across deploys. View live logs with `bun x wrangler tail`, or in the dashboard under Workers & Pages → pbi-embed → Logs.

## Token caching

One embed token is shared by all visitors. When less than 15 minutes remain, the cached token is still returned and a new one is generated in the background (stale-while-revalidate), so visitors only wait for Power BI on a cold cache. A token with less than 7 minutes left is never handed out. The report metadata (`embedUrl`, `datasetId`) is fetched once per isolate. The token is cached at two levels:

1. **Isolate memory**: fastest, but each Worker isolate is short-lived and has its own copy.
2. **Cache API** (per Cloudflare data centre): shared by isolates in the same location. This layer only works on a custom domain; on `*.workers.dev` it is a no-op and only the memory cache applies.

## Before going public

- **Rate limit.** `/api/embed-token` is limited to 30 requests per IP per minute through the `LIMITER` binding in `wrangler.jsonc`. For stronger protection, add a WAF rate-limiting rule on a custom domain.
- **Row-level security.** All visitors share one identity and see everything the report exposes. If data must differ per viewer, add an `identities` array to the `GenerateToken` request body in `src/index.js`.
- **Permissions.** The embed token is created with `accessLevel: 'View'` and the client uses `Permissions.Read`. Keep it that way for public use.
- **Cost.** Workers' free plan covers 100,000 requests per day. The Power BI capacity is billed while running; F SKUs can be paused when not needed.
- **Rotate the client secret** regularly with `wrangler secret put CLIENT_SECRET`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `/api/embed-token` returns 500; logs show `Power BI 401` or `403` | Service principal not in the workspace, or the tenant setting is not enabled for it |
| Logs show `AAD 401` with `AADSTS7000215` | Wrong or expired `CLIENT_SECRET`, or it was copied as the secret ID instead of the value |
| Logs show `AAD` error mentioning Conditional Access / location | Tenant blocks the service principal from Cloudflare IPs |
| `/api/embed-token` returns 429 | Rate limit hit; raise `limit` in `wrangler.jsonc` if legitimate |
| Report area stays blank, console shows a capacity error | Workspace not assigned to a running capacity |
| Report stops working after about an hour | Token refresh failing; check the browser console and the `/api/embed-token` response |
