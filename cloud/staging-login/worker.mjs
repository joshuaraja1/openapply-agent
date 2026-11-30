import { transcribeDispatchCommand } from './voice.mjs';

const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self' https://*.amazoncognito.com; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

const siteBrowserPath = /^\/api\/site-browser\/[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?:\/save)?$/;

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/voice/command') return transcribeDispatchCommand(request, env, securityHeaders, status => worker.fetch(status, env));
    if (url.pathname.startsWith('/api/')) {
      const onboarding = url.pathname === '/api/candidates/onboarding';
      const plan = url.pathname === '/api/candidates/plan';
      const profiles = url.pathname === '/api/candidates/profiles';
      const deletion = url.pathname === '/api/candidates/delete'
        || url.pathname === '/api/candidates/deletion-status';
      const runCreation = url.pathname === '/api/applications/runs';
      const reviewedRetry = url.pathname === '/api/applications/reviewed-retry';
      const preintentRecovery = url.pathname === '/api/applications/preintent-recovery';
      const handoffs = url.pathname === '/api/applications/handoffs';
      const dispatchControl = url.pathname === '/api/applications/dispatch-control';
      const board = url.pathname === '/api/applications/board';
      const questionApprovals = url.pathname === '/api/applications/question-approvals';
      const enqueue = url.pathname === '/api/applications/enqueue';
      const jobs = url.pathname === '/api/jobs/matches';
      const savedJobs = url.pathname === '/api/jobs/saved';
      const jobChoice = url.pathname === '/api/jobs/choice';
      const siteBrowserSandbox = url.pathname === '/api/site-browser-sandbox';
      const siteBrowser = siteBrowserSandbox || siteBrowserPath.test(url.pathname);
      const siteBrowserSave = siteBrowser && url.pathname.endsWith('/save');
      if (siteBrowser && (env.SITE_BROWSER_RELAY_ENABLED !== 'true'
        || (siteBrowserSave && request.method !== 'POST'))) {
        return new Response(null, { status: 404, headers: securityHeaders });
      }
      const siteConnections = url.pathname === '/api/candidates/site-connections';
      const siteConnectionAction = url.pathname === '/api/candidates/site-connections/connect'
        || url.pathname === '/api/candidates/site-connections/disconnect'
        || url.pathname === '/api/candidates/site-connections/save';
      if (jobs && env.JOB_DISCOVERY_ENABLED !== 'true') {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      if (profiles && env.PROFILE_HISTORY_ENABLED !== 'true') {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      if ((savedJobs || jobChoice) && (env.SAVED_JOBS_ENABLED !== 'true'
        || env.JOB_DISCOVERY_ENABLED !== 'true')) {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      if (deletion && env.CANDIDATE_DELETION_ENABLED !== 'true') {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      if ((siteConnections || siteConnectionAction) && env.SITE_CONNECTIONS_ENABLED !== 'true') {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      if ((runCreation && env.APPLICATION_RUN_CREATION_ENABLED !== 'true')
        || (reviewedRetry && env.APPLICATION_REVIEWED_RETRY_ENABLED !== 'true')
        || (preintentRecovery && env.APPLICATION_PREINTENT_RECOVERY_ENABLED !== 'true')
        || (handoffs && env.APPLICATION_HANDOFF_REVIEW_ENABLED !== 'true')
        || (dispatchControl && env.DISPATCH_CONTROL_ENABLED !== 'true')
        || (board && env.APPLICATION_BOARD_ENABLED !== 'true')
        || (questionApprovals && env.QUESTION_APPROVAL_ENABLED !== 'true')
        || (enqueue && env.APPLICATION_ENQUEUE_ENABLED !== 'true')) {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      const readOnly = jobs || profiles || savedJobs || handoffs || board || siteConnections
        || ((questionApprovals || siteBrowser) && request.method === 'GET');
      if ((!onboarding && !plan && !profiles && !deletion && !runCreation && !reviewedRetry
        && !preintentRecovery && !handoffs && !board && !dispatchControl
        && !questionApprovals && !enqueue && !jobs && !savedJobs && !jobChoice
        && !siteConnections && !siteConnectionAction && !siteBrowser
        && url.pathname !== '/api/billing/checkout')
        || ((questionApprovals || siteBrowser) ? !['GET', 'POST'].includes(request.method)
          : request.method !== (readOnly ? 'GET' : 'POST'))) {
        return new Response('Not found', { status: 404, headers: securityHeaders });
      }
      const apiOrigin = siteBrowser ? env.SITE_BROWSER_RELAY_API_ORIGIN
        : onboarding || plan || profiles || deletion || jobs || savedJobs || jobChoice || questionApprovals
        || siteConnections || siteConnectionAction
        ? env.ONBOARDING_API_ORIGIN : env.AWS_API_ORIGIN;
      if (!apiOrigin) {
        return new Response('API not configured', { status: 503, headers: securityHeaders });
      }
      if (!(request.headers.get('origin') === url.origin
          || (readOnly && !request.headers.has('origin')
            && request.headers.get('sec-fetch-site') === 'same-origin')) ||
          !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(request.headers.get('authorization') ?? '') ||
          (!readOnly && !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? ''))) {
        return new Response('Invalid request', { status: 403, headers: securityHeaders });
      }
      if (jobs && ([...url.searchParams.keys()].some(key => key !== 'page')
        || url.searchParams.getAll('page').length > 1
        || !/^[0-9]$/.test(url.searchParams.get('page') ?? '0'))) {
        return new Response('Invalid page', { status: 400, headers: securityHeaders });
      }
      if (savedJobs && ([...url.searchParams.keys()].some(key => key !== 'cursor')
        || url.searchParams.getAll('cursor').length > 1
        || (url.searchParams.has('cursor')
          && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(url.searchParams.get('cursor') ?? '')))) {
        return new Response('Invalid cursor', { status: 400, headers: securityHeaders });
      }
      if (jobChoice && url.search) return new Response('Invalid request', { status: 400, headers: securityHeaders });
      if ((handoffs || dispatchControl) && url.search) return new Response('Invalid request', { status: 400, headers: securityHeaders });
      if (board && ([...url.searchParams.keys()].some(key => key !== 'cursor')
        || url.searchParams.getAll('cursor').length > 1
        || (url.searchParams.has('cursor')
          && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(url.searchParams.get('cursor') ?? '')))) {
        return new Response('Invalid cursor', { status: 400, headers: securityHeaders });
      }
      if (profiles && ([...url.searchParams.keys()].some(key => key !== 'cursor')
        || url.searchParams.getAll('cursor').length > 1
        || (url.searchParams.has('cursor')
          && !/^[A-Za-z0-9_-]{24,2048}$/.test(url.searchParams.get('cursor') ?? '')))) {
        return new Response('Invalid cursor', { status: 400, headers: securityHeaders });
      }
      if ((siteConnections || siteConnectionAction || siteBrowser) && url.search) {
        return new Response('Invalid request', { status: 400, headers: securityHeaders });
      }
      if (questionApprovals) {
        if (readOnly) {
          const keys = [...url.searchParams.keys()];
          const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
          if (!keys.length || keys.some(key => key !== 'runId' && key !== 'promptId')
            || url.searchParams.getAll('runId').length !== 1
            || url.searchParams.getAll('promptId').length > 1
            || !uuid.test(url.searchParams.get('runId') ?? '')
            || (url.searchParams.has('promptId') && !uuid.test(url.searchParams.get('promptId') ?? ''))) {
            return new Response('Invalid request', { status: 400, headers: securityHeaders });
          }
        } else if (url.search) return new Response('Invalid request', { status: 400, headers: securityHeaders });
      }
      let upstream;
      try {
        upstream = new URL(apiOrigin);
        if (upstream.protocol !== 'https:' || upstream.username || upstream.password ||
            upstream.search || upstream.hash || upstream.pathname !== '/') throw new Error('Invalid upstream');
      } catch { return new Response('API not configured', { status: 503, headers: securityHeaders }); }
      const reader = readOnly ? undefined : request.body?.getReader();
      if (!readOnly && !reader) return new Response('Invalid request', { status: 400, headers: securityHeaders });
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          if (!reader) break;
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > (onboarding ? 7_500_000 : questionApprovals ? 4096
            : siteBrowser ? 8192 : siteConnectionAction ? 512 : runCreation || reviewedRetry || preintentRecovery ? 2048 : 1024)) {
            await reader.cancel();
            return new Response('Request too large', { status: 413, headers: securityHeaders });
          }
          chunks.push(value);
        }
      } finally { reader?.releaseLock(); }
      const body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      upstream.pathname = url.pathname;
      if (jobs || profiles || savedJobs || board || (questionApprovals && readOnly)) upstream.search = url.search;
      try {
        const response = await fetch(upstream, {
          method: readOnly ? 'GET' : 'POST', ...(readOnly ? {} : { body }), redirect: 'manual',
          signal: AbortSignal.timeout(onboarding ? 60_000 : deletion ? 65_000 : 10_000),
          headers: {
            'authorization': request.headers.get('authorization'),
            ...(readOnly ? {} : { 'content-type': request.headers.get('content-type') }),
            'origin': url.origin,
          },
        });
        if (response.status >= 300 && response.status < 400) {
          return new Response('Unexpected API redirect', { status: 502, headers: securityHeaders });
        }
        if (siteBrowser) {
          if (response.status >= 400) {
            await response.body?.cancel();
            return new Response(null, { status: response.status, headers: securityHeaders });
          }
          if ((siteBrowserSave || siteBrowserSandbox) && response.status === 202
            && response.headers.get('content-type')?.startsWith('application/json')) {
            return new Response(response.body, { status: 202, headers: {
              ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8',
            } });
          }
          if ((!readOnly || siteBrowserSandbox) && response.status === 204) {
            return new Response(null, { status: 204, headers: securityHeaders });
          }
          if (readOnly && response.status === 200 && response.headers.get('content-type') === 'image/jpeg') {
            return new Response(response.body, { status: 200, headers: {
              ...securityHeaders, 'Cache-Control': 'no-store, private', 'Content-Type': 'image/jpeg',
            } });
          }
          await response.body?.cancel();
          return new Response(null, { status: 502, headers: securityHeaders });
        }
        const headers = new Headers(securityHeaders);
        headers.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(response.body, { status: response.status, headers });
      } catch { return new Response('API unavailable', { status: 503, headers: securityHeaders }); }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: securityHeaders });
    }
    if (url.pathname === '/auth/callback' || url.pathname === '/auth/callback/') {
      url.pathname = '/auth/callback/index.html';
    }
    // Never forward the OAuth authorization code to the asset lookup/log path.
    url.search = '';
    url.hash = '';
    const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
    const headers = new Headers(asset.headers);
    for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
    return new Response(asset.body, { status: asset.status, headers });
  },
};

export default worker;
