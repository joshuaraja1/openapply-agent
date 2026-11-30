/** Shows only safe metadata returned by the authenticated cloud API. */
export function attachProfileHistory(auth) {
  const section = document.querySelector('#profile-history');
  const status = document.querySelector('#profile-history-status');
  const list = document.querySelector('#profile-history-list');
  const refresh = document.querySelector('#profile-history-refresh');
  const more = document.querySelector('#profile-history-more');
  section.hidden = false;
  let cursor = null;
  let loading = false;

  async function load(reset = false) {
    if (loading) return;
    if (reset) { cursor = null; list.replaceChildren(); }
    const token = auth.getIdToken();
    if (!token) { status.textContent = 'Your session expired. Sign in again.'; return; }
    loading = true;
    refresh.disabled = true;
    more.disabled = true;
    status.textContent = 'Checking saved profiles…';
    try {
      const path = cursor ? `/api/candidates/profiles?cursor=${encodeURIComponent(cursor)}`
        : '/api/candidates/profiles';
      const response = await fetch(path, { cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error('Unavailable');
      const page = await response.json();
      if (!Array.isArray(page.profiles) || page.profiles.length > 20
        || (page.nextCursor !== null && !/^[A-Za-z0-9_-]{24,2048}$/.test(page.nextCursor))) {
        throw new Error('Invalid response');
      }
      for (const profile of page.profiles) {
        if (!/^[a-f0-9]{16}$/.test(profile.versionId) || typeof profile.applicationProfileReady !== 'boolean'
          || (profile.verifiedAtEpoch !== null && !Number.isSafeInteger(profile.verifiedAtEpoch))) {
          throw new Error('Invalid profile');
        }
        const row = document.createElement('p');
        const date = profile.verifiedAtEpoch === null ? 'Date unavailable'
          : new Date(profile.verifiedAtEpoch).toLocaleString();
        row.textContent = `${date} · Reviewed profile saved · ${profile.applicationProfileReady
          ? 'Application facts ready' : 'Application facts incomplete'}`;
        list.append(row);
      }
      cursor = page.nextCursor;
      more.hidden = !cursor;
      status.textContent = list.childElementCount
        ? `${list.childElementCount} saved profile version${list.childElementCount === 1 ? '' : 's'} shown.`
        : cursor ? 'No completed profiles on this page. Continue to the next page.'
          : 'No completed profiles have been saved yet.';
    } catch {
      status.textContent = 'Saved profiles are temporarily unavailable.';
    } finally { loading = false; refresh.disabled = false; more.disabled = false; }
  }
  refresh.addEventListener('click', () => void load(true));
  more.addEventListener('click', () => void load(false));
  window.addEventListener('openapply:profile-saved', () => void load(true));
  void load(true);
}
