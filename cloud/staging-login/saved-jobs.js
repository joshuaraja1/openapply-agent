const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Online-only saved jobs. Employer links appear only while the server still
 * verifies the exact official lead. No application run starts from this view. */
export function attachSavedJobs(auth) {
  const section = document.querySelector('#saved-jobs');
  const list = document.querySelector('#saved-jobs-list');
  const status = document.querySelector('#saved-jobs-status');
  const refresh = document.querySelector('#saved-jobs-refresh');
  const more = document.querySelector('#saved-jobs-more');
  section.hidden = false;
  let cursor = null;
  let busy = false;
  async function load(reset = false) {
    if (busy) return;
    const token = auth.getIdToken();
    if (!token) { status.textContent = 'Your session expired. Sign in again.'; return; }
    if (reset) { cursor = null; list.replaceChildren(); }
    busy = true; refresh.disabled = true; more.disabled = true;
    status.textContent = 'Loading saved jobs…';
    try {
      const path = `/api/jobs/saved${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await fetch(path, { method: 'GET', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Unavailable');
      const body = await response.json();
      if (!Array.isArray(body.jobs) || body.jobs.length > 20
        || (body.nextCursor !== null && !uuid.test(body.nextCursor))) throw new Error('Invalid response');
      const cards = [];
      for (const job of body.jobs) {
        if (!uuid.test(job.leadId) || typeof job.title !== 'string'
          || typeof job.company !== 'string' || typeof job.available !== 'boolean') {
          throw new Error('Invalid response');
        }
        const article = document.createElement('article'); article.className = 'job-card';
        const title = document.createElement('h3'); title.textContent = job.title;
        const company = document.createElement('p'); company.textContent = job.company;
        const availability = document.createElement('p');
        availability.textContent = job.available ? 'Official posting still available'
          : 'Posting is no longer verified as open';
        article.append(title, company, availability);
        if (job.available && job.officialUrl) {
          const url = new URL(job.officialUrl);
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid response');
          const link = document.createElement('a'); link.href = url.href;
          link.target = '_blank'; link.rel = 'noopener noreferrer';
          link.textContent = 'View official posting'; article.append(link);
        }
        const remove = document.createElement('button'); remove.type = 'button';
        remove.className = 'secondary'; remove.textContent = 'Remove saved job';
        remove.addEventListener('click', async () => {
          const current = auth.getIdToken();
          if (!current) { status.textContent = 'Your session expired. Sign in again.'; return; }
          remove.disabled = true;
          try {
            const response = await fetch('/api/jobs/choice', { method: 'POST', cache: 'no-store',
              headers: { Authorization: `Bearer ${current}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ leadId: job.leadId, action: 'dismiss' }) });
            if (!response.ok) throw new Error('Unavailable');
            article.remove();
            status.textContent = 'Saved job removed.';
          } catch { status.textContent = 'Could not remove saved job. Try again.'; remove.disabled = false; }
        });
        article.append(remove); cards.push(article);
      }
      list.append(...cards);
      cursor = body.nextCursor; more.hidden = cursor === null;
      status.textContent = list.childElementCount
        ? `${list.childElementCount} saved job${list.childElementCount === 1 ? '' : 's'} shown.`
        : 'No saved jobs yet.';
    } catch { status.textContent = 'Saved jobs are temporarily unavailable. Try again.'; }
    finally { busy = false; refresh.disabled = false; more.disabled = false; }
  }
  refresh.addEventListener('click', () => void load(true));
  more.addEventListener('click', () => void load());
  window.addEventListener('openapply:job-choice', () => void load(true));
  void load(true);
}
