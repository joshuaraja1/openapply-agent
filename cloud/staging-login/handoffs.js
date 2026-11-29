const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const explanations = {
  'unknown-required-field': 'A required employer question needs your answer.',
  'authentication-required': 'The employer requires you to sign in.',
  'captcha-required': 'The employer requires a human verification step.',
  'unsupported-form': 'This employer form needs a supported interaction.',
  'manual-review-required': 'The application requires your review.',
};

/** Signed-in staging handoff review. Only safe server-curated metadata reaches this page. */
export function attachApplicationHandoffs(auth) {
  const section = document.querySelector('#application-handoffs');
  const list = document.querySelector('#handoffs-list');
  const status = document.querySelector('#handoffs-status');
  const refresh = document.querySelector('#handoffs-refresh');
  const retry = document.querySelector('#handoffs-retry');
  const selectedLabel = document.querySelector('#handoffs-selected');
  const retryStatus = document.querySelector('#handoffs-retry-status');
  const create = document.querySelector('#handoffs-create-retry');
  section.hidden = false;
  let selected = null;
  let saved = null;
  let busy = false;

  async function load() {
    if (busy) return;
    const token = auth.getIdToken();
    if (!token) { status.textContent = 'Your session expired. Sign in again.'; return; }
    refresh.disabled = true;
    status.textContent = 'Checking your applications…';
    try {
      const response = await fetch('/api/applications/handoffs', {
        method: 'GET', cache: 'no-store', headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error('Unavailable');
      const payload = await response.json();
      if (!Array.isArray(payload.handoffs) || payload.handoffs.length > 10) throw new Error('Invalid response');
      list.replaceChildren();
      for (const item of payload.handoffs) {
        const url = new URL(item.officialUrl);
        if (!uuid.test(item.runId) || url.protocol !== 'https:' || url.username || url.password
          || !Array.isArray(item.blockerCodes) || item.blockerCodes.length < 1 || item.blockerCodes.length > 25
          || typeof item.title !== 'string' || typeof item.company !== 'string') throw new Error('Invalid response');
        const article = document.createElement('article');
        article.className = 'job-card';
        const heading = document.createElement('h3'); heading.textContent = item.title;
        const company = document.createElement('p'); company.textContent = item.company;
        const reasons = document.createElement('ul');
        for (const code of item.blockerCodes) {
          const li = document.createElement('li');
          li.textContent = explanations[code] ?? 'A step needs your review.';
          reasons.append(li);
        }
        const link = document.createElement('a'); link.href = url.href;
        link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'View exact employer posting';
        const button = document.createElement('button'); button.type = 'button';
        button.className = 'secondary'; button.textContent = 'Update and review my profile';
        button.addEventListener('click', () => {
          selected = item; saved = null; create.disabled = true; retry.hidden = false;
          selectedLabel.textContent = `Reviewing ${item.title} at ${item.company}. Save a complete updated profile, then explicitly create a new run.`;
          retryStatus.textContent = 'Unsent employer form edits are not restored.';
          window.dispatchEvent(new Event('openapply:review-handoff'));
        });
        article.append(heading, company, reasons, link, button); list.append(article);
      }
      status.textContent = payload.handoffs.length
        ? `${payload.handoffs.length} application handoff${payload.handoffs.length === 1 ? '' : 's'} need review.`
        : 'No applications need your review.';
    } catch { status.textContent = 'Application handoffs are temporarily unavailable. Try again.'; }
    finally { refresh.disabled = false; }
  }

  window.addEventListener('openapply:profile-saved', event => {
    if (!selected) { void load(); return; }
    const detail = event.detail;
    if (!detail || !uuid.test(detail.artifactId) || typeof detail.candidateId !== 'string') return;
    saved = { artifactId: detail.artifactId, candidateId: detail.candidateId };
    create.disabled = false;
    retryStatus.textContent = 'Your updated profile is saved. Confirm below to create a new run for this exact posting.';
    retry.scrollIntoView({ behavior: 'smooth' });
  });
  create.addEventListener('click', async () => {
    if (busy || !selected || !saved) return;
    const token = auth.getIdToken();
    if (!token) { retryStatus.textContent = 'Your session expired. Sign in again.'; return; }
    busy = true; create.disabled = true; retryStatus.textContent = 'Creating reviewed run…';
    try {
      const response = await fetch('/api/applications/reviewed-retry', {
        method: 'POST', cache: 'no-store',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockedRunId: selected.runId, newRunId: crypto.randomUUID(),
          reviewedProfileArtifactId: saved.artifactId,
          acknowledgement: 'I reviewed and updated my application facts' }),
      });
      if (!response.ok) throw new Error('Retry unavailable');
      const result = await response.json();
      if (!uuid.test(result.runId) || result.candidateId !== saved.candidateId) throw new Error('Invalid response');
      retryStatus.textContent = 'New reviewed run created. It has not been queued or submitted to the employer.';
      selected = null; saved = null;
      void load();
    } catch {
      retryStatus.textContent = 'Could not create the reviewed run. Check that the posting and plan are still active, then retry.';
      create.disabled = false;
    } finally { busy = false; }
  });
  refresh.addEventListener('click', () => void load());
  void load();
}
