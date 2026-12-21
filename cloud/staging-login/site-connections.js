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
export function attachSiteConnections(auth, relayEnabled = false) {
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

  const relay = attachPrivateBrowserView(token);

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
    if (!relayEnabled) {
      status.textContent = 'Cloud site sign-in is unavailable. Try again later.';
      return;
    }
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
      relay.open(result.handoffPath.slice('/site-connect/'.length), choice.value);
      status.textContent = '';
    } catch {
      status.textContent = 'Cloud site sign-in is unavailable. Try again later.';
      connect.disabled = false;
    } finally { busy = false; }
  });
  refresh.addEventListener('click', () => void load());
  void load();
}

export async function attachSiteBrowserSandbox(auth) {
  const section = document.querySelector('#site-browser-sandbox');
  const status = document.querySelector('#site-browser-sandbox-status');
  const button = document.querySelector('#site-browser-sandbox-open');
  const route = '/api/site-browser-sandbox';
  function token() {
    const value = auth.getIdToken();
    if (!value) throw new Error('Sign in again to continue.');
    return value;
  }
  try {
    const response = await fetch(route, { cache: 'no-store', signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${token()}` } });
    if (response.status !== 204) return;
  } catch { return; }
  section.append(document.querySelector('#site-browser'));
  const relay = attachPrivateBrowserView(token);
  section.hidden = false;
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = 'Starting the sandbox…';
    try {
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const response = await fetch(route, { method: 'POST', cache: 'no-store',
          signal: AbortSignal.timeout(12000), headers: { Authorization: `Bearer ${token()}`,
            'Content-Type': 'application/json' }, body: '{}' });
        if (response.status !== 202) throw new Error();
        const result = await response.json();
        if (uuid.test(result.handoffId) && typeof result.restored === 'boolean') {
          relay.open(result.handoffId, 'site-browser-fixture.example.test', result.restored);
          status.textContent = '';
          button.textContent = 'Reopen sandbox';
          return;
        }
        if (result.state !== 'stopping') throw new Error();
        status.textContent = 'Waiting for the browser to restart…';
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      throw new Error();
    } catch {
      status.textContent = 'The sandbox could not open. Sign in again or try reopening it.';
    } finally { button.disabled = false; }
  });
}

function attachPrivateBrowserView(token) {
  const view = document.querySelector('#site-browser');
  const screen = document.querySelector('#site-browser-screen');
  const status = document.querySelector('#site-browser-status');
  const save = document.querySelector('#site-browser-save');
  const context = screen.getContext('2d');
  let active;
  let timer;
  let polling = false;
  let sending = false;

  function clearView() {
    active?.abort.abort();
    active = undefined;
    clearTimeout(timer);
    screen.hidden = true;
    screen.width = 0;
    screen.height = 0;
    save.disabled = true;
    view.hidden = true;
  }

  function request(session, method, body, path = session.path) {
    return fetch(path, { method, cache: 'no-store', signal: session.abort.signal,
      headers: { Authorization: `Bearer ${token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
  }

  async function refresh(session) {
    if (active !== session || session.saving) return;
    if (polling || sending) {
      timer = setTimeout(() => void refresh(session), 650);
      return;
    }
    polling = true;
    try {
      session.frameRequest = request(session, 'GET');
      const response = await session.frameRequest;
      if (!response.ok || response.headers.get('content-type') !== 'image/jpeg') throw new Error();
      const blob = await response.blob();
      if (blob.size > 1024 * 1024) throw new Error();
      const frame = await createImageBitmap(blob);
      try {
        if (active !== session || session.saving) return;
        if (frame.width > 4096 || frame.height > 4096) throw new Error();
        screen.width = frame.width;
        screen.height = frame.height;
        context.drawImage(frame, 0, 0);
        screen.hidden = false;
        save.disabled = session.restored;
        if (!sending) status.textContent = session.restored ? 'Saved draft restored in a new cloud browser.'
          : session.ready ? '' : `Private browser ready for ${session.host}.`;
        session.ready = true;
      } finally { frame.close(); }
    } catch {
      if (active !== session || session.saving) return;
      screen.hidden = true;
      save.disabled = true;
      status.textContent = session.ready ? 'Waiting for the private browser…' : `Opening ${session.host}…`;
    } finally {
      session.frameRequest = undefined;
      polling = false;
      if (active === session && !session.saving) timer = setTimeout(() => void refresh(session), 650);
    }
  }

  async function send(command) {
    const session = active;
    if (!session || session.saving || screen.hidden || !session.ready) return;
    try {
      // Preserve keyboard order and avoid sending input alongside a frame request.
      if (session.queued >= 24) return;
      session.queued++;
      session.input = session.input.then(async () => {
        if (active !== session) return;
        sending = true;
        try {
          if (session.frameRequest) await session.frameRequest;
          const response = await request(session, 'POST', command);
          if (response.status !== 204) throw new Error();
        } finally { sending = false; }
      }).catch(() => {
        if (active === session) status.textContent = 'Browser input was interrupted. Check the page before retrying.';
      }).finally(() => { session.queued--; });
      await session.input;
    } catch { /* No browser input or credentials are logged. */ }
  }

  screen.addEventListener('click', event => {
    const bounds = screen.getBoundingClientRect();
    screen.focus();
    const x = Math.min(screen.width - 1, Math.max(0, Math.floor((event.clientX - bounds.left) * screen.width / bounds.width)));
    const y = Math.min(screen.height - 1, Math.max(0, Math.floor((event.clientY - bounds.top) * screen.height / bounds.height)));
    void send({ kind: 'click', x, y });
  });
  screen.addEventListener('keydown', event => {
    if (event.key === 'Escape') { document.querySelector('#site-browser-close').focus(); return; }
    const key = event.key === 'Tab' && event.shiftKey ? 'Shift+Tab' : event.key;
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    const remoteKeys = ['Backspace', 'Delete', 'Enter', 'Tab', 'Shift+Tab', 'ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'];
    const command = key.length === 1 ? { kind: 'text', text: key }
      : remoteKeys.includes(key) ? { kind: 'key', key } : undefined;
    if (!command) return;
    event.preventDefault();
    void send(command);
  });
  screen.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text || text.length > 1024 || /[\u0000-\u001f\u007f]/u.test(text)) return;
    event.preventDefault();
    void send({ kind: 'text', text });
  });
  document.querySelector('#site-browser-close').addEventListener('click', clearView);
  save.addEventListener('click', async () => {
    const session = active;
    if (!session || session.saving || session.restored || screen.hidden) return;
    session.saving = true;
    save.disabled = true;
    screen.hidden = true;
    screen.width = 0;
    screen.height = 0;
    clearTimeout(timer);
    status.textContent = 'Requesting a session save…';
    try {
      await session.input;
      if (session.host === 'site-browser-fixture.example.test') {
        const deadline = Date.now() + 180_000;
        while (active === session && Date.now() < deadline) {
          const response = await request(session, 'POST', { acknowledgement: 'Save fictional draft' },
            session.path + '/save');
          if (response.status !== 202) throw new Error();
          const result = await response.json();
          if (result.state === 'restarting' && uuid.test(result.handoffId)) {
            open(result.handoffId, session.host, true);
            return;
          }
          if (result.state !== 'stopping') throw new Error();
          status.textContent = 'Draft saved. Waiting for the browser to restart…';
          await new Promise(resolve => setTimeout(resolve, 2000));
        }
        if (active === session) throw new Error();
        return;
      }
      const response = await request(session, 'POST', { handoffId: session.id, siteHost: session.host,
        acknowledgement: 'Save this site session' }, '/api/candidates/site-connections/save');
      if (response.status !== 202 || (await response.json()).state !== 'consented') throw new Error();
      if (active === session) status.textContent = 'Save approved. Refresh Connected job sites to check when the session is saved.';
    } catch {
      if (active === session) {
        session.saving = false;
        status.textContent = 'Save could not be confirmed.';
        void refresh(session);
      }
    }
  });
  window.addEventListener('pagehide', clearView);
  function open(id, host, restored = false) {
    clearView();
    const session = { id, host, path: `/api/site-browser/${id}`, abort: new AbortController(),
      input: Promise.resolve(), queued: 0, saving: false, ready: false, restored };
    active = session;
    save.textContent = host === 'site-browser-fixture.example.test' ? 'Save and restart' : 'Save site session';
    view.hidden = false;
    status.textContent = `Opening ${host}…`;
    void refresh(session);
  }
  return { open };
}
