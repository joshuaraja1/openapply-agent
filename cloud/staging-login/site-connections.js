const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const siteHost = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

function validSites(payload) {
  if (!payload || !Array.isArray(payload.supportedSites) || !Array.isArray(payload.connections)
    || payload.supportedSites.length > 20 || payload.connections.length > 20) throw new Error('Invalid response');
  const supported = new Set();
  for (const site of payload.supportedSites) {
    if (!site || typeof site.name !== 'string' || site.name.length < 1 || site.name.length > 80
      || typeof site.host !== 'string' || !siteHost.test(site.host) || supported.has(site.host)) {
      throw new Error('Invalid response');
    }
    supported.add(site.host);
  }
  const connected = new Set();
  for (const site of payload.connections) {
    if (!site || typeof site.host !== 'string' || !supported.has(site.host)
      || connected.has(site.host) || !['active', 'expired', 'revoking'].includes(site.status)
      || (site.expiresAt !== undefined && (typeof site.expiresAt !== 'string'
        || !Number.isFinite(Date.parse(site.expiresAt))))) throw new Error('Invalid response');
    connected.add(site.host);
  }
  return payload;
}

/** Only safe account metadata reaches this page; no cookies or storage state. */
export function attachSiteConnections(auth) {
  const section = document.querySelector('#site-connections');
  const list = document.querySelector('#site-connections-list');
  const status = document.querySelector('#site-connections-status');
  const choice = document.querySelector('#site-connections-choice');
  const connect = document.querySelector('#site-connections-connect');
  const refresh = document.querySelector('#site-connections-refresh');
  section.hidden = false;
  let busy = false;
  let current = null;

  function token() {
    const value = auth.getIdToken();
    if (!value) throw new Error('Your session expired. Sign in again.');
    return value;
  }

  async function load() {
    if (busy) return;
    busy = true; refresh.disabled = true; connect.disabled = true;
    status.textContent = 'Checking connected sites…';
    try {
      const response = await fetch('/api/candidates/site-connections', {
        method: 'GET', cache: 'no-store', headers: { Authorization: `Bearer ${token()}` },
      });
      if (!response.ok) throw new Error('Unavailable');
      const payload = validSites(await response.json());
      current = payload;
      list.replaceChildren();
      choice.replaceChildren();
      const prompt = document.createElement('option'); prompt.value = '';
      prompt.textContent = 'Choose a supported site'; choice.append(prompt);
      for (const site of payload.supportedSites) {
        const option = document.createElement('option'); option.value = site.host;
        option.textContent = `${site.name} (${site.host})`; choice.append(option);
      }
      for (const site of payload.connections) {
        const row = document.createElement('div'); row.className = 'job-card';
        const heading = document.createElement('h3'); heading.textContent = site.host;
        const detail = document.createElement('p');
        detail.textContent = site.status === 'revoking' ? 'Disconnect in progress.'
          : site.status === 'expired' ? 'Session expired. Disconnect to remove its saved state.'
            : site.expiresAt ? `Connected until ${new Date(site.expiresAt).toLocaleDateString()}.` : 'Connected.';
        row.append(heading, detail);
        if (site.status === 'active' || site.status === 'expired') {
          const button = document.createElement('button'); button.type = 'button';
          button.className = 'secondary'; button.textContent = 'Disconnect';
          button.addEventListener('click', async () => {
            if (busy) return;
            if (button.dataset.confirm !== 'yes') {
              button.dataset.confirm = 'yes'; button.textContent = 'Confirm disconnect';
              status.textContent = `Confirm to disconnect ${site.host} and stop its active browser work.`;
              return;
            }
            busy = true; button.disabled = true; connect.disabled = true;
            status.textContent = `Disconnecting ${site.host}…`;
            let reload = false;
            try {
              const response = await fetch('/api/candidates/site-connections/disconnect', {
                method: 'POST', cache: 'no-store', headers: {
                  Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json',
                }, body: JSON.stringify({ siteHost: site.host }),
              });
              if (!response.ok && response.status !== 202) throw new Error('Unavailable');
              const result = await response.json();
              if (!['revoked', 'pending', 'absent'].includes(result.state)) throw new Error('Invalid response');
              status.textContent = result.state === 'pending'
                ? 'Disconnect is pending while the browser stops. Refresh to check again.'
                : `${site.host} is disconnected.`;
              current = null;
              reload = result.state !== 'pending';
            } catch {
              status.textContent = 'Disconnect could not finish. The site may still be connected. Retry.';
              button.disabled = false;
            } finally { busy = false; }
            if (reload) void load();
          });
          row.append(button);
        }
        list.append(row);
      }
      status.textContent = payload.connections.length
        ? `${payload.connections.length} site connection${payload.connections.length === 1 ? '' : 's'} listed.`
        : 'No sites connected.';
    } catch (error) {
      current = null;
      status.textContent = error.message === 'Your session expired. Sign in again.'
        ? error.message : 'Connected sites are temporarily unavailable. Try again.';
    } finally {
      busy = false; refresh.disabled = false;
      connect.disabled = !choice.value || !current
        || current.connections.some(site => site.host === choice.value);
    }
  }

  choice.addEventListener('change', () => { connect.disabled = busy || !choice.value || !current; });
  connect.addEventListener('click', async () => {
    if (busy || !current || !choice.value
      || !current.supportedSites.some(site => site.host === choice.value)
      || current.connections.some(site => site.host === choice.value)) return;
    busy = true; connect.disabled = true; status.textContent = `Starting ${choice.value} sign-in…`;
    try {
      const response = await fetch('/api/candidates/site-connections/connect', {
        method: 'POST', cache: 'no-store', headers: {
          Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json',
        }, body: JSON.stringify({ siteHost: choice.value }),
      });
      if (!response.ok) throw new Error('Unavailable');
      const result = await response.json();
      if (typeof result.handoffPath !== 'string'
        || !result.handoffPath.startsWith('/site-connect/')
        || !uuid.test(result.handoffPath.slice('/site-connect/'.length))) {
        throw new Error('Invalid response');
      }
      location.assign(result.handoffPath);
    } catch {
      status.textContent = 'Cloud site sign-in is unavailable. Try again later.';
      connect.disabled = false;
    } finally { busy = false; }
  });
  refresh.addEventListener('click', () => void load());
  void load();
}
