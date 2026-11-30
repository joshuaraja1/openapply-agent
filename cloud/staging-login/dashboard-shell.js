const sectionNames = {
  'candidate-setup': 'Profile',
  'profile-history': 'Saved profiles',
  'job-matches': 'Job matches',
  'saved-jobs': 'Saved jobs',
  'application-board': 'Applications',
  'application-handoffs': 'Needs your review',
  'site-connections': 'Connected sites',
  'candidate-deletion': 'Data controls',
};

/** Navigation wraps already-enabled sections; it does not enable API routes,
 * retain user data, or run browser work on this device. */
export function attachDashboardShell() {
  const welcome = document.querySelector('#welcome');
  const workspace = document.querySelector('#workspace');
  const content = document.querySelector('#workspace-content');
  const nav = document.querySelector('#workspace-nav');
  const empty = document.querySelector('#workspace-empty');
  if (!welcome || !workspace || !content || !nav || !empty) return;
  welcome.hidden = true;
  workspace.hidden = false;
  const skip = document.querySelector('.skip-link');
  if (skip) skip.hidden = false;

  function sync() {
    const visible = [...content.querySelectorAll('section[id]')]
      .filter(section => !section.hidden);
    const previous = nav.querySelector('[aria-current="location"]')?.getAttribute('href');
    const current = visible.some(section => `#${section.id}` === previous) ? previous : null;
    const links = visible.map((section, index) => {
      const anchor = document.createElement('a');
      anchor.href = `#${section.id}`;
      anchor.textContent = sectionNames[section.id]
        ?? section.querySelector('h2')?.textContent ?? 'Section';
      if ((current && current === anchor.getAttribute('href')) || (!current && index === 0)) {
        anchor.setAttribute('aria-current', 'location');
      }
      anchor.addEventListener('click', () => {
        for (const link of nav.querySelectorAll('a')) link.removeAttribute('aria-current');
        anchor.setAttribute('aria-current', 'location');
      });
      return anchor;
    });
    nav.replaceChildren(...links);
    empty.hidden = visible.length !== 0;
  }

  sync();
  const observer = new MutationObserver(mutations => {
    if (mutations.some(mutation => mutation.target instanceof HTMLElement
      && mutation.target.matches('section[id]') && mutation.attributeName === 'hidden')) sync();
  });
  observer.observe(content, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
}
