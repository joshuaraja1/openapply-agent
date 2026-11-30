import { mkdir, copyFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const source = resolve('cloud/staging-login');
const target = resolve('cloud/staging-login-dist');
await mkdir(resolve(target, 'auth/callback'), { recursive: true });
for (const file of ['index.html', 'style.css', 'login.js', 'voice-controls.js', 'dashboard-shell.js', 'onboarding.js', 'profile-history.js', 'deletion.js', 'jobs.js', 'saved-jobs.js', 'handoffs.js', 'application-board.js', 'site-connections.js', 'checkout-url.mjs', 'manifest.webmanifest', 'openapply-icon.svg', 'openapply-icon-192.png', 'openapply-icon-512.png', 'apple-touch-icon.png', '_headers', '_redirects']) {
  await copyFile(resolve(source, file), resolve(target, file));
}
await copyFile(resolve(source, 'index.html'), resolve(target, 'auth/callback/index.html'));
await copyFile(resolve('dist/src/hosted/cognito-browser-auth.js'), resolve(target, 'cognito-browser-auth.js'));

const issuer = process.env.OPENAPPLY_COGNITO_ISSUER;
const clientId = process.env.OPENAPPLY_COGNITO_CLIENT_ID;
const loginDomain = process.env.OPENAPPLY_COGNITO_LOGIN_DOMAIN;
const appOrigin = process.env.OPENAPPLY_STAGING_ORIGIN ?? 'https://staging.openapplyagent.xyz';
const configured = issuer && clientId && loginDomain;
await writeFile(resolve(target, 'config.json'), JSON.stringify(configured
  ? { issuer, clientId, loginDomain, appOrigin,
    runVoiceEnabled: process.env.OPENAPPLY_STAGING_RUN_VOICE_ENABLED === 'true',
    voiceEnabled: process.env.OPENAPPLY_STAGING_VOICE_ENABLED === 'true',
    checkoutEnabled: process.env.OPENAPPLY_STAGING_CHECKOUT_ENABLED === 'true',
    onboardingEnabled: process.env.OPENAPPLY_STAGING_ONBOARDING_ENABLED === 'true',
    profileHistoryEnabled: process.env.OPENAPPLY_STAGING_PROFILE_HISTORY_ENABLED === 'true',
    deletionEnabled: process.env.OPENAPPLY_STAGING_DELETION_ENABLED === 'true',
    jobDiscoveryEnabled: process.env.OPENAPPLY_STAGING_JOB_DISCOVERY_ENABLED === 'true',
    savedJobsEnabled: process.env.OPENAPPLY_STAGING_SAVED_JOBS_ENABLED === 'true',
    handoffReviewEnabled: process.env.OPENAPPLY_STAGING_HANDOFF_REVIEW_ENABLED === 'true',
    applicationBoardEnabled: process.env.OPENAPPLY_STAGING_APPLICATION_BOARD_ENABLED === 'true',
    siteBrowserSandboxEnabled: process.env.OPENAPPLY_STAGING_SITE_BROWSER_SANDBOX_ENABLED === 'true',
    siteBrowserRelayEnabled: process.env.OPENAPPLY_STAGING_SITE_BROWSER_RELAY_ENABLED === 'true',
    siteConnectionsEnabled: process.env.OPENAPPLY_STAGING_SITE_CONNECTIONS_ENABLED === 'true' }
  : { issuer: '', clientId: '', loginDomain: '', appOrigin, checkoutEnabled: false, onboardingEnabled: false, profileHistoryEnabled: false, deletionEnabled: false, jobDiscoveryEnabled: false, savedJobsEnabled: false, applicationBoardEnabled: false, siteConnectionsEnabled: false }) + '\n');
console.log(`Built staging login site (${configured ? 'configured' : 'setup pending'}).`);
