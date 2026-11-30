const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const labels = {
  created: 'Run created; not queued',
  pending_queue: 'Waiting to enter the queue',
  queued: 'Queued for browser work',
  launched: 'Browser task launched; no submission confirmed',
  preview_complete: 'Form preview complete; not submitted',
  needs_human: 'Needs your help; not submitted',
  completed: 'Run finished; no employer submission confirmed',
  blocked: 'Blocked; not submitted',
  needs_reconciliation: 'Submission outcome uncertain; checking employer receipt',
  confirmed: 'Submitted; employer receipt verified',
  permission_unavailable: 'Application permission unavailable; no new submission will start',
};

/** Online-only application history. The server derives candidate identity from
 * the verified sign-in token and returns only safe status metadata. */
export function attachApplicationBoard(auth, runVoiceEnabled = false) {
  const section = document.querySelector('#application-board');
  const list = document.querySelector('#application-board-list');
  const status = document.querySelector('#application-board-status');
  const refresh = document.querySelector('#application-board-refresh');
  const more = document.querySelector('#application-board-more');
  section.hidden = false;
  let cursor = null;
  let busy = false;

  async function load(reset = false) {
    if (busy) return;
    const token = auth.getIdToken();
    if (!token) { status.textContent = 'Your session expired. Sign in again.'; return; }
    if (reset) { cursor = null; list.replaceChildren(); }
    busy = true; refresh.disabled = true; more.disabled = true;
    status.textContent = 'Loading your application history…';
    try {
      const path = `/api/applications/board${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await fetch(path, { method: 'GET', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Unavailable');
      const body = await response.json();
      if (!Array.isArray(body.applications) || body.applications.length > 20
        || (body.nextCursor !== null && !uuid.test(body.nextCursor))) throw new Error('Invalid response');
      const cards = [];
      for (const app of body.applications) {
        if (!uuid.test(app.runId) || !Object.hasOwn(labels, app.state)
          || !Number.isFinite(Date.parse(app.createdAt))) throw new Error('Invalid response');
        const article = document.createElement('article'); article.className = 'job-card';
        const heading = document.createElement('h3');
        heading.textContent = typeof app.title === 'string' && app.title ? app.title : 'Application run';
        const company = document.createElement('p');
        company.textContent = typeof app.company === 'string' && app.company ? app.company : 'Employer details unavailable';
        const state = document.createElement('p'); state.textContent = labels[app.state];
        const date = document.createElement('p');
        date.textContent = `Created ${new Date(app.createdAt).toLocaleString()}`;
        article.append(heading, company, state, date);
        if (app.officialUrl !== undefined) {
          const url = new URL(app.officialUrl);
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid response');
          const link = document.createElement('a'); link.href = url.href;
          link.target = '_blank'; link.rel = 'noopener noreferrer';
          link.textContent = 'View exact employer posting'; article.append(link);
        }
        if (runVoiceEnabled && ['pending_queue', 'queued'].includes(app.state)) {
          const target = document.createElement('button');
          target.type = 'button';
          target.textContent = 'Control this application by voice';
          target.addEventListener('click', () => {
            window.dispatchEvent(new CustomEvent('openapply:voice-target', {
              detail: { runId: app.runId, label: `${heading.textContent} at ${company.textContent}` },
            }));
          });
          article.append(target);
        }
        cards.push(article);
      }
      list.append(...cards);
      cursor = body.nextCursor;
      more.hidden = cursor === null;
      status.textContent = list.childElementCount
        ? `${list.childElementCount} application run${list.childElementCount === 1 ? '' : 's'} shown. Refresh for current status.`
        : 'No application runs yet.';
    } catch { status.textContent = 'Application history is temporarily unavailable. Try again.'; }
    finally { busy = false; refresh.disabled = false; more.disabled = false; }
  }

  refresh.addEventListener('click', () => void load(true));
  more.addEventListener('click', () => void load());
  window.addEventListener('openapply:profile-saved', () => void load(true));
  void load(true);
}
