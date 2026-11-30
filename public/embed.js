const models = window['powerbi-client'].models;
const container = document.getElementById('embedContainer');

async function fetchEmbedInfo() {
  const r = await fetch('/api/embed-token', { cache: 'no-store' });
  if (!r.ok) throw new Error('token request failed');
  return r.json();
}

async function init() {
  // Start the token request and boot the Power BI iframe (download its JS/CSS)
  // at the same time, instead of one after the other.
  // The first request was already started in index.html; fall back if it failed.
  const infoPromise = (window.embedInfoPromise || Promise.reject()).catch(fetchEmbedInfo);
  powerbi.bootstrap(container, { type: 'report', hostname: 'https://app.powerbi.com' });

  const info = await infoPromise;

  const report = powerbi.embed(container, {
    type: 'report',
    tokenType: models.TokenType.Embed, // App-owns-data: embed token, not AAD
    accessToken: info.accessToken,
    embedUrl: info.embedUrl,
    id: info.reportId,
    permissions: models.Permissions.Read, // public viewers: read only
    settings: {
      // Show the page at actual size; Power BI scrolls inside the iframe
      layoutType: models.LayoutType.Custom,
      customLayout: { displayOption: models.DisplayOption.ActualSize },
      panes: {
        filters: { visible: false },
        pageNavigation: { visible: true },
      },
      bars: { statusBar: { visible: false } },
    },
  });

  report.on('loaded', () => console.log('loaded'));
  report.on('rendered', () => console.log('rendered'));
  report.on('error', (e) => console.log(e.detail));

  // Refresh the token before it expires so long-open pages keep working
  const schedule = (expiration) => {
    const ms = new Date(expiration).getTime() - Date.now() - 5 * 60 * 1000;
    setTimeout(async () => {
      try {
        const next = await fetchEmbedInfo();
        await report.setAccessToken(next.accessToken);
        schedule(next.expiration);
      } catch (e) {
        console.error('token refresh failed', e);
        setTimeout(() => schedule(new Date(Date.now() + 6 * 60 * 1000)), 0);
      }
    }, Math.max(ms, 10 * 1000));
  };
  schedule(info.expiration);
}

init().catch(console.error);
