export async function transcribeDispatchCommand(request, env, headers, readDispatchStatus) {
  const reply = (status, body) => Response.json(body, { status, headers });
  const url = new URL(request.url);
  const authorization = request.headers.get('authorization') ?? '';
  if (env.DISPATCH_CONTROL_ENABLED !== 'true' || env.VOICE_ENABLED !== 'true' || !env.AI) {
    return reply(404, {});
  }
  if (request.method !== 'POST' || url.search || request.headers.get('origin') !== url.origin
    || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(authorization)
    || !/^audio\/(webm|mp4|ogg)(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    return reply(403, {});
  }
  const runId = request.headers.get('x-openapply-run');
  if (runId !== null && (env.RUN_VOICE_ENABLED !== 'true'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runId))) {
    return reply(400, {});
  }
  const scope = runId ? { runId } : {};
  let stage = 'dispatch-status';
  try {
    const status = await readDispatchStatus(new Request(
      new URL('/api/applications/dispatch-control', url), {
        method: 'POST',
        headers: { authorization, origin: url.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status', ...scope }),
      }));
    if (!status.ok) return reply(status.status, {});
    const { revision } = await status.json();
    stage = 'audio-read';
    const reader = request.body?.getReader();
    if (!reader) return reply(400, {});
    const audio = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (audio.length + value.length > 128 * 1024) return reply(413, {});
        for (const byte of value) audio.push(byte);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (!audio.length) return reply(400, {});
    let binary = '';
    for (let index = 0; index < audio.length; index += 8192) {
      binary += String.fromCharCode(...audio.slice(index, index + 8192));
    }
    stage = 'transcription';
    const result = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
      audio: btoa(binary), language: 'en', vad_filter: true,
    });
    const words = typeof result?.text === 'string'
      ? result.text.toLowerCase().trim().replace(/[.!?]+$/, '') : '';
    const action = /^(pause|stop)( the run)?$/.test(words) ? 'pause'
      : /^resume( the run)?$/.test(words) ? 'resume'
      : /^(status|check status)$/.test(words) ? 'status' : null;
    return action ? reply(200, { action, revision, ...scope }) : reply(422, {});
  } catch { return reply(503, { stage }); }
}
