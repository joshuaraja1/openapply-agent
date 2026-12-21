import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error Worker entrypoint is a standalone JavaScript module.
import worker from '../cloud/staging-login/worker.mjs';

function assets() {
  const fetch = vi.fn(async (request: Request) => new Response(new URL(request.url).pathname, {
    headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'max-age=3600' },
  }));
  return { ASSETS: { fetch } };
}

describe('staging login Worker', () => {
  it('keeps profile history closed by default and forwards only an authenticated same-origin page', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com',
      PROFILE_HISTORY_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"profiles":[],"nextCursor":null}'));
    vi.stubGlobal('fetch', upstream);
    const base = 'https://test.workers.dev/api/candidates/profiles';
    const headers = { authorization: 'Bearer a.b.c', 'sec-fetch-site': 'same-origin' };
    const cursor = 'X'.repeat(32);
    try {
      expect((await worker.fetch(new Request(base, { headers }),
        { ...env, PROFILE_HISTORY_ENABLED: 'false' })).status).toBe(404);
      expect((await worker.fetch(new Request(`${base}?cursor=${cursor}`, { headers }), env)).status).toBe(200);
      expect(String(upstream.mock.calls[0]?.[0])).toBe(
        `https://candidate.example.com/api/candidates/profiles?cursor=${cursor}`);
      expect((await worker.fetch(new Request(`${base}?candidateId=other`, { headers }), env)).status).toBe(400);
      expect((await worker.fetch(new Request(base, { headers: {
        ...headers, 'sec-fetch-site': 'cross-site' } }), env)).status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
  it('gates and forwards only a signed-in application board page', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com',
      APPLICATION_BOARD_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"applications":[],"nextCursor":null}'));
    vi.stubGlobal('fetch', upstream);
    const base = 'https://test.workers.dev/api/applications/board';
    const headers = { authorization: 'Bearer a.b.c', 'sec-fetch-site': 'same-origin' };
    const cursor = '22222222-2222-4222-8222-222222222222';
    try {
      expect((await worker.fetch(new Request(base, { headers }),
        { ...env, APPLICATION_BOARD_ENABLED: 'false' })).status).toBe(404);
      expect((await worker.fetch(new Request(`${base}?cursor=${cursor}`, { headers }), env)).status).toBe(200);
      expect(String(upstream.mock.calls[0]?.[0])).toBe(`https://aws-api.example.com/api/applications/board?cursor=${cursor}`);
      expect((await worker.fetch(new Request(`${base}?candidateId=other`, { headers }), env)).status).toBe(400);
      expect((await worker.fetch(new Request(base, { headers: {
        ...headers, 'sec-fetch-site': 'cross-site' } }), env)).status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
  it('keeps cloud site connections closed by default and forwards only bounded signed-in calls', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com',
      SITE_CONNECTIONS_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"connections":[],"supportedSites":[]}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    const base = 'https://test.workers.dev/api/candidates/site-connections';
    const readHeaders = { authorization: 'Bearer a.b.c', 'sec-fetch-site': 'same-origin' };
    const writeHeaders = { origin: 'https://test.workers.dev', authorization: 'Bearer a.b.c',
      'content-type': 'application/json' };
    try {
      expect((await worker.fetch(new Request(base, { headers: readHeaders }),
        { ...env, SITE_CONNECTIONS_ENABLED: 'false' })).status).toBe(404);
      expect((await worker.fetch(new Request(base, { headers: readHeaders }), env)).status).toBe(200);
      expect((await worker.fetch(new Request(`${base}/connect`, { method: 'POST', headers: {
        ...writeHeaders, cookie: 'local=secret' }, body: '{"siteHost":"example.com"}' }), env)).status).toBe(200);
      expect((await worker.fetch(new Request(`${base}/disconnect`, { method: 'POST', headers: writeHeaders,
        body: '{"siteHost":"example.com"}' }), env)).status).toBe(200);
      expect((await worker.fetch(new Request(`${base}/save`, { method: 'POST', headers: writeHeaders,
        body: '{"siteHost":"example.com"}' }), env)).status).toBe(200);
      expect(upstream.mock.calls.map(call => String(call[0]))).toEqual([
        base.replace('https://test.workers.dev', 'https://candidate.example.com'),
        `${base.replace('https://test.workers.dev', 'https://candidate.example.com')}/connect`,
        `${base.replace('https://test.workers.dev', 'https://candidate.example.com')}/disconnect`,
        `${base.replace('https://test.workers.dev', 'https://candidate.example.com')}/save`,
      ]);
      expect((upstream.mock.calls[1]?.[1] as RequestInit).headers).not.toHaveProperty('cookie');
      expect((await worker.fetch(new Request(`${base}?host=example.com`, { headers: readHeaders }), env)).status).toBe(400);
      expect((await worker.fetch(new Request(`${base}/disconnect`, { method: 'POST', headers: writeHeaders,
        body: 'x'.repeat(513) }), env)).status).toBe(413);
      expect((await worker.fetch(new Request(`${base}/connect`, { method: 'POST', headers: {
        ...writeHeaders, origin: 'https://evil.example' }, body: '{}' }), env)).status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(4);
    } finally { vi.unstubAllGlobals(); }
  });
  it('forwards only authenticated browser relay commands and private JPEG frames', async () => {
    const env = { ...assets(), SITE_CONNECTIONS_ENABLED: 'true', SITE_BROWSER_RELAY_ENABLED: 'true',
      SITE_BROWSER_RELAY_API_ORIGIN: 'https://relay.example.com' };
    const upstream = vi.fn(async (_url: URL, options: RequestInit) => options.method === 'POST'
      ? new Response(null, { status: 204 })
      : new Response(new Uint8Array([255, 216, 255]), { headers: { 'content-type': 'image/jpeg',
        'set-cookie': 'internal=x', 'cache-control': 'public' } }));
    vi.stubGlobal('fetch', upstream);
    const path = '/api/site-browser/00000000-0000-4000-8000-000000000001';
    const url = 'https://test.workers.dev' + path;
    const headers = { authorization: 'Bearer a.b.c', origin: 'https://test.workers.dev',
      'content-type': 'application/json', cookie: 'local=secret' };
    try {
      expect((await worker.fetch(new Request(url, { headers }),
        { ...env, SITE_BROWSER_RELAY_ENABLED: 'false' })).status).toBe(404);
      expect((await worker.fetch(new Request(url), env)).status).toBe(403);
      expect((await worker.fetch(new Request(url + '?taskArn=foreign', { headers }), env)).status).toBe(400);
      expect(await worker.fetch(new Request(url, { method: 'POST', headers, body: 'x'.repeat(8193) }), env))
        .toHaveProperty('status', 413);
      const frame = await worker.fetch(new Request(url, { headers }), env);
      expect(frame.status).toBe(200);
      expect(frame.headers.get('content-type')).toBe('image/jpeg');
      expect(frame.headers.get('cache-control')).toBe('no-store, private');
      expect(frame.headers.has('set-cookie')).toBe(false);
      expect(new Uint8Array(await frame.arrayBuffer())).toEqual(new Uint8Array([255, 216, 255]));
      expect((await worker.fetch(new Request(url, { method: 'POST', headers,
        body: '{"kind":"key","key":"Tab"}' }), env)).status).toBe(204);
      expect(upstream.mock.calls.map(([target]) => String(target))).toEqual([
        'https://relay.example.com' + path, 'https://relay.example.com' + path,
      ]);
      expect(upstream.mock.calls[1]?.[1].headers).not.toHaveProperty('cookie');
    } finally { vi.unstubAllGlobals(); }
  });
  it('gates exact-question review and forwards only bounded signed-in calls', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com',
      QUESTION_APPROVAL_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"promptIds":[]}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    const url = 'https://test.workers.dev/api/applications/question-approvals';
    const headers = { origin: 'https://test.workers.dev', authorization: 'Bearer a.b.c',
      'content-type': 'application/json' };
    const runId = '00000000-0000-4000-8000-000000000001';
    try {
      expect((await worker.fetch(new Request(`${url}?runId=${runId}`, { headers }),
        { ...env, QUESTION_APPROVAL_ENABLED: 'false' })).status).toBe(404);
      expect((await worker.fetch(new Request(`${url}?runId=${runId}`, { headers }), env)).status).toBe(200);
      expect(String(upstream.mock.calls[0]?.[0])).toBe(
        `https://candidate.example.com/api/applications/question-approvals?runId=${runId}`);
      expect((await worker.fetch(new Request(url, { method: 'POST', headers,
        body: '{"runId":"test"}' }), env)).status).toBe(200);
      expect((upstream.mock.calls[1]?.[1] as RequestInit).method).toBe('POST');
      expect((await worker.fetch(new Request(`${url}?runId=${runId}&extra=1`, { headers }), env)).status).toBe(400);
      expect((await worker.fetch(new Request(`${url}?runId=${runId}`, { headers: {
        ...headers, origin: 'https://evil.example' } }), env)).status).toBe(403);
      expect((await worker.fetch(new Request(url, { method: 'DELETE', headers,
        body: '{}' }), env)).status).toBe(404);
      expect((await worker.fetch(new Request(url, { method: 'POST', headers,
        body: 'x'.repeat(4097) }), env)).status).toBe(413);
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });
  it('keeps job discovery off by default and forwards only bounded signed-in pages', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com',
      JOB_DISCOVERY_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"jobs":[],"nextPage":null}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    try {
      const headers = { authorization: 'Bearer a.b.c', 'sec-fetch-site': 'same-origin' };
      const disabled = await worker.fetch(new Request('https://test.workers.dev/api/jobs/matches', { headers }),
        { ...env, JOB_DISCOVERY_ENABLED: 'false' });
      expect(disabled.status).toBe(404);
      const response = await worker.fetch(new Request('https://test.workers.dev/api/jobs/matches?page=2', { headers }), env);
      expect(response.status).toBe(200);
      expect(String(upstream.mock.calls[0]?.[0])).toBe('https://candidate.example.com/api/jobs/matches?page=2');
      expect((upstream.mock.calls[0]?.[1] as RequestInit).method).toBe('GET');
      expect((await worker.fetch(new Request('https://test.workers.dev/api/jobs/matches?leadId=other',
        { headers }), env)).status).toBe(400);
      expect((await worker.fetch(new Request('https://test.workers.dev/api/jobs/matches', {
        headers: { ...headers, 'sec-fetch-site': 'cross-site' },
      }), env)).status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
  it('serves exact callback without passing the authorization code to assets', async () => {
    const env = assets();
    const response = await worker.fetch(new Request('https://test.workers.dev/auth/callback?code=secret&state=abc'), env);
    expect(await response.text()).toBe('/auth/callback/index.html');
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
    expect(env.ASSETS.fetch.mock.calls[0]![0].url).toBe('https://test.workers.dev/auth/callback/index.html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('denies API routes until a hosted API is wired', async () => {
    const env = assets();
    const response = await worker.fetch(new Request('https://test.workers.dev/api/billing/checkout',
      { method: 'POST' }), env);
    expect(response.status).toBe(503);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
    const onboarding = await worker.fetch(new Request('https://test.workers.dev/api/candidates/onboarding',
      { method: 'POST' }), env);
    expect(onboarding.status).toBe(503);
  });

  it('isolates onboarding, plan and deletion requests to their dedicated API origin', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://billing.example.com',
      ONBOARDING_API_ORIGIN: 'https://candidate.example.com', CANDIDATE_DELETION_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"status":"inactive"}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    try {
      for (const path of ['/api/candidates/onboarding', '/api/candidates/plan',
        '/api/candidates/delete', '/api/candidates/deletion-status']) {
        const response = await worker.fetch(new Request(`https://test.workers.dev${path}`, {
          method: 'POST', headers: { origin: 'https://test.workers.dev',
            authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, body: '{}',
        }), env);
        expect(response.status).toBe(200);
      }
      expect(upstream.mock.calls.map(call => String(call[0]))).toEqual([
        'https://candidate.example.com/api/candidates/onboarding',
        'https://candidate.example.com/api/candidates/plan',
        'https://candidate.example.com/api/candidates/delete',
        'https://candidate.example.com/api/candidates/deletion-status',
      ]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps the deletion proxy closed while onboarding is staged', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com' };
    for (const path of ['/api/candidates/delete', '/api/candidates/deletion-status']) {
      const response = await worker.fetch(new Request(`https://test.workers.dev${path}`, {
        method: 'POST', headers: { origin: 'https://test.workers.dev',
          authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, body: '{}',
      }), env);
      expect(response.status).toBe(404);
    }
  });

  it('keeps saved-job routes closed by default and forwards only signed-in choices when enabled', async () => {
    const env = { ...assets(), ONBOARDING_API_ORIGIN: 'https://candidate.example.com' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"jobs":[]}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    const headers = { origin: 'https://test.workers.dev', authorization: 'Bearer a.b.c' };
    try {
      const savedUrl = 'https://test.workers.dev/api/jobs/saved?cursor=00000000-0000-5000-8000-000000000001';
      expect((await worker.fetch(new Request(savedUrl, { headers }), env)).status).toBe(404);
      expect(upstream).not.toHaveBeenCalled();
      const enabled = { ...env, SAVED_JOBS_ENABLED: 'true', JOB_DISCOVERY_ENABLED: 'true' };
      expect((await worker.fetch(new Request(savedUrl, { headers }), enabled)).status).toBe(200);
      expect(String(upstream.mock.calls[0]?.[0])).toBe(
        'https://candidate.example.com/api/jobs/saved?cursor=00000000-0000-5000-8000-000000000001');
      expect((upstream.mock.calls[0]?.[1].headers as Record<string, string>).cookie).toBeUndefined();
      const choice = 'https://test.workers.dev/api/jobs/choice';
      expect((await worker.fetch(new Request(choice, { method: 'POST', headers: {
        ...headers, 'content-type': 'application/json' },
        body: '{"action":"save","leadId":"00000000-0000-5000-8000-000000000001"}' }), enabled)).status).toBe(200);
      expect((upstream.mock.calls[1]?.[1].headers as Record<string, string>).origin)
        .toBe('https://test.workers.dev');
      expect((await worker.fetch(new Request(choice, { method: 'POST', headers: {
        ...headers, origin: 'https://evil.example', 'content-type': 'application/json' },
        body: '{}' }), enabled)).status).toBe(403);
      expect((await worker.fetch(new Request('https://test.workers.dev/api/jobs/saved?cursor=bad',
        { headers }), enabled)).status).toBe(400);
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps application run creation and enqueue closed until each staging flag is enabled', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com' };
    const upstream = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    try {
      for (const path of ['/api/applications/runs', '/api/applications/enqueue']) {
        const response = await worker.fetch(new Request(`https://test.workers.dev${path}`, {
          method: 'POST', headers: { origin: 'https://test.workers.dev',
            authorization: 'Bearer a.b.c', 'content-type': 'application/json' }, body: '{}',
        }), env);
        expect(response.status).toBe(404);
      }
      expect(upstream).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('forwards only bounded authenticated application calls to the billing API', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com',
      APPLICATION_RUN_CREATION_ENABLED: 'true', APPLICATION_ENQUEUE_ENABLED: 'true' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"status":"queued"}', { status: 202 }));
    vi.stubGlobal('fetch', upstream);
    const headers = { origin: 'https://test.workers.dev', authorization: 'Bearer a.b.c',
      'content-type': 'application/json' };
    try {
      for (const path of ['/api/applications/runs', '/api/applications/enqueue']) {
        const response = await worker.fetch(new Request(`https://test.workers.dev${path}`, {
          method: 'POST', headers: { ...headers, cookie: 'private=1' }, body: '{}',
        }), env);
        expect(response.status).toBe(202);
      }
      expect(upstream.mock.calls.map(call => String(call[0]))).toEqual([
        'https://aws-api.example.com/api/applications/runs',
        'https://aws-api.example.com/api/applications/enqueue',
      ]);
      for (const [, options] of upstream.mock.calls) {
        expect(options.headers).toMatchObject({ authorization: 'Bearer a.b.c',
          origin: 'https://test.workers.dev' });
        expect((options.headers as Record<string, string>).cookie).toBeUndefined();
      }
      const tooLarge = await worker.fetch(new Request('https://test.workers.dev/api/applications/runs', {
        method: 'POST', headers, body: 'x'.repeat(2049),
      }), env);
      expect(tooLarge.status).toBe(413);
      const forged = await worker.fetch(new Request('https://test.workers.dev/api/applications/enqueue', {
        method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: '{}',
      }), env);
      expect(forged.status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps pre-intent crash recovery disabled until explicitly configured', async () => {
    const url = 'https://test.workers.dev/api/applications/preintent-recovery';
    const headers = { origin: 'https://test.workers.dev', authorization: 'Bearer a.b.c',
      'content-type': 'application/json' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) =>
      new Response('{"runId":"new"}', { status: 201 }));
    vi.stubGlobal('fetch', upstream);
    try {
      const disabled = await worker.fetch(new Request(url, { method: 'POST', headers,
        body: '{}' }), { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com' });
      expect(disabled.status).toBe(404);
      expect(upstream).not.toHaveBeenCalled();
      const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com',
        APPLICATION_PREINTENT_RECOVERY_ENABLED: 'true' };
      const enabled = await worker.fetch(new Request(url, { method: 'POST', headers: {
        ...headers, cookie: 'private=1' }, body: '{}' }), env);
      expect(enabled.status).toBe(201);
      expect(String(upstream.mock.calls[0]?.[0])).toBe(
        'https://aws-api.example.com/api/applications/preintent-recovery');
      expect((upstream.mock.calls[0]?.[1] as RequestInit).headers).not.toHaveProperty('cookie');
      expect((await worker.fetch(new Request(url, { method: 'POST', headers,
        body: 'x'.repeat(2049) }), env)).status).toBe(413);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it('forwards only a bounded authenticated checkout request to configured AWS API', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com' };
    const upstream = vi.fn(async (_url: URL, _options: RequestInit) => new Response('{"checkoutUrl":"https://checkout.stripe.com/test"}',
      { status: 200 }));
    vi.stubGlobal('fetch', upstream);
    try {
      const request = new Request('https://test.workers.dev/api/billing/checkout', {
        method: 'POST', headers: { origin: 'https://test.workers.dev',
          authorization: 'Bearer a.b.c', 'content-type': 'application/json', cookie: 'secret=1' },
        body: '{"plan":"monthly"}',
      });
      const response = await worker.fetch(request, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const [url, options] = upstream.mock.calls[0]!;
      expect(String(url)).toBe('https://aws-api.example.com/api/billing/checkout');
      expect(options.headers).toMatchObject({ authorization: 'Bearer a.b.c', origin: 'https://test.workers.dev' });
      expect((options.headers as Record<string, string>).cookie).toBeUndefined();
      expect(new TextDecoder().decode(options.body as Uint8Array)).toBe('{"plan":"monthly"}');
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects forged origins, oversized bodies and unexpected API redirects', async () => {
    const env = { ...assets(), AWS_API_ORIGIN: 'https://aws-api.example.com' };
    const validHeaders = { origin: 'https://test.workers.dev',
      authorization: 'Bearer a.b.c', 'content-type': 'application/json' };
    const forge = await worker.fetch(new Request('https://test.workers.dev/api/billing/checkout', {
      method: 'POST', headers: { ...validHeaders, origin: 'https://evil.example' }, body: '{}' }), env);
    expect(forge.status).toBe(403);
    const large = await worker.fetch(new Request('https://test.workers.dev/api/billing/checkout', {
      method: 'POST', headers: validHeaders, body: 'x'.repeat(1025) }), env);
    expect(large.status).toBe(413);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302 })));
    try {
      const redirect = await worker.fetch(new Request('https://test.workers.dev/api/billing/checkout', {
        method: 'POST', headers: validHeaders, body: '{}' }), env);
      expect(redirect.status).toBe(502);
    } finally { vi.unstubAllGlobals(); }
  });
});
