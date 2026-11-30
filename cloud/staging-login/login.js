import { attachVoiceControls } from '/voice-controls.js';
import { createCognitoBrowserAuth } from '/cognito-browser-auth.js';
import { stripeTestCheckoutUrl } from '/checkout-url.mjs';
import { attachCandidateSetup } from '/onboarding.js';
import { attachProfileHistory } from '/profile-history.js';
import { attachCandidateDeletion } from '/deletion.js';
import { attachJobMatches } from '/jobs.js';
import { attachSavedJobs } from '/saved-jobs.js';
import { attachApplicationHandoffs } from '/handoffs.js';
import { attachApplicationBoard } from '/application-board.js';
import { attachSiteBrowserSandbox, attachSiteConnections } from '/site-connections.js';
import { attachDashboardShell } from '/dashboard-shell.js';

const status = document.querySelector('#status');
const signIn = document.querySelector('#sign-in');
const signOut = document.querySelector('#sign-out');
const checkoutActions = document.querySelector('#checkout-actions');

try {
  const response = await fetch('/config.json', { cache: 'no-store' });
  if (!response.ok) throw new Error('Missing staging configuration');
  const config = await response.json();
  const auth = createCognitoBrowserAuth(config, {
    crypto: window.crypto, storage: window.sessionStorage, fetch: window.fetch.bind(window),
  });
  signIn.addEventListener('click', async () => {
    signIn.disabled = true;
    try { location.assign(await auth.beginLogin()); }
    catch { status.textContent = 'Sign-in could not start. Try again.'; signIn.disabled = false; }
  });
  signOut.addEventListener('click', () => location.assign(auth.logout()));
  if (config.checkoutEnabled === true) {
    checkoutActions.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-plan]');
      if (!button) return;
      const token = auth.getIdToken();
      if (!token) { status.textContent = 'Your session expired. Sign in again.'; return; }
      button.disabled = true;
      status.textContent = 'Opening test checkout…';
      try {
        const result = await fetch('/api/billing/checkout', {
          method: 'POST', cache: 'no-store',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan: button.dataset.plan }),
        });
        if (!result.ok) throw new Error('Checkout unavailable');
        const payload = await result.json();
        location.assign(stripeTestCheckoutUrl(payload.checkoutUrl));
      } catch {
        status.textContent = 'Test checkout is unavailable. Please try later.';
        button.disabled = false;
      }
    });
  }

  if (location.pathname === '/auth/callback' || location.pathname === '/auth/callback/') {
    const callbackUrl = location.href;
    history.replaceState(null, '', '/auth/callback'); // Remove code before network work.
    try {
      await auth.completeCallback(callbackUrl);
      status.textContent = 'Signed in to your private workspace for this tab.';
      signOut.hidden = false;
      checkoutActions.hidden = config.checkoutEnabled !== true;
      if (config.onboardingEnabled === true) attachCandidateSetup(auth);
      if (config.profileHistoryEnabled === true) attachProfileHistory(auth);
      if (config.jobDiscoveryEnabled === true) attachJobMatches(auth, config.savedJobsEnabled === true);
      if (config.savedJobsEnabled === true) attachSavedJobs(auth);
      if (config.applicationBoardEnabled === true) attachApplicationBoard(auth, config.voiceEnabled === true && config.runVoiceEnabled === true);
      if (config.handoffReviewEnabled === true && config.onboardingEnabled === true)
        attachApplicationHandoffs(auth);
      if (config.siteConnectionsEnabled === true) attachSiteConnections(auth, config.siteBrowserRelayEnabled === true);
      if (config.deletionEnabled === true) attachCandidateDeletion(auth);
      if (config.voiceEnabled === true) attachVoiceControls(auth);
      attachDashboardShell();
      if (config.siteBrowserSandboxEnabled === true) void attachSiteBrowserSandbox(auth);
    } catch {
      status.textContent = 'Sign-in failed or expired. Please try again.';
      signIn.hidden = false;
    }
  } else {
    status.textContent = 'Sign in to test your OpenApply job seeker account.';
    signIn.hidden = false;
  }
} catch {
  status.textContent = 'Sign-in is not configured yet.';
}
