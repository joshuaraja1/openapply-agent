export function attachVoiceControls(auth) {
  const panel = document.querySelector('#voice-controls');
  const record = panel.querySelector('#voice-record');
  const stop = panel.querySelector('#voice-pause');
  const resume = panel.querySelector('#voice-resume');
  const status = panel.querySelector('#voice-status');
  const message = panel.querySelector('#voice-message');
  const targetLabel = panel.querySelector('#voice-target');
  const clearTarget = panel.querySelector('#voice-clear-target');
  let runId;
  let recorder;
  let stream;
  let timer;
  let operation = 0;

  async function post(path, body, type = 'application/json', extraHeaders = {}) {
    const token = auth.getIdToken();
    if (!token) throw new Error('Sign in again to control dispatch.');
    const response = await fetch(path, {
      method: 'POST', cache: 'no-store',
      headers: { authorization: `Bearer ${token}`, 'content-type': type, ...extraHeaders }, body,
    });
    if (response.status === 409) throw new Error('Dispatch changed. Check its status and try again.');
    if (response.status === 422) throw new Error('Say pause, resume, stop, or status.');
    if (!response.ok) throw new Error('Dispatch controls are unavailable.');
    return response.json();
  }
  const command = input => post('/api/applications/dispatch-control', JSON.stringify(input));
  function show(state, speak = false) {
    message.textContent = runId
      ? (state.paused ? 'This queued application is paused.' : 'This application has no individual pause.')
      : (state.paused ? 'New dispatch is paused.' : 'New dispatch is enabled.');
    if (speak && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(message.textContent));
    }
  }
  async function manual(action) {
    const turn = ++operation;
    const scope = runId ? { runId } : {};
    if (recorder?.state === 'recording') recorder.stop();
    stop.disabled = resume.disabled = status.disabled = true;
    try {
      const current = await command({ action: 'status', ...scope });
      if (turn !== operation) return;
      const result = action === 'status' ? current
        : await command({ action, revision: current.revision, ...scope });
      if (turn === operation) show(result);
    } catch (error) { if (turn === operation) message.textContent = error.message; }
    finally { stop.disabled = resume.disabled = status.disabled = false; }
  }
  function selectTarget(target) {
    ++operation;
    if (recorder?.state === 'recording') recorder.stop();
    runId = target?.runId;
    targetLabel.textContent = target ? `Target: ${target.label}` : 'Target: all applications';
    clearTarget.hidden = !target;
    message.textContent = '';
    record.focus();
  }
  window.addEventListener('openapply:voice-target', event => selectTarget(event.detail));
  clearTarget.onclick = () => selectTarget();
  panel.hidden = false;
  stop.onclick = () => void manual('pause');
  resume.onclick = () => void manual('resume');
  status.onclick = () => void manual('status');
  record.disabled = !window.MediaRecorder || !navigator.mediaDevices?.getUserMedia;
  record.onclick = async () => {
    if (recorder?.state === 'recording') { recorder.stop(); return; }
    const turn = ++operation;
    const selectedRunId = runId;
    record.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (turn !== operation) { stream.getTracks().forEach(track => track.stop()); record.disabled = false; return; }
      const mimeType = ['audio/webm', 'audio/mp4', 'audio/ogg'].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('No supported microphone recording format.');
      recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32_000 });
      const chunks = [];
      recorder.ondataavailable = event => chunks.push(event.data);
      recorder.onstop = async () => {
        clearTimeout(timer);
        stream.getTracks().forEach(track => track.stop());
        record.textContent = 'Start recording';
        record.disabled = true;
        try {
          if (turn !== operation) return;
          const heard = await post('/api/voice/command', new Blob(chunks, { type: mimeType }), mimeType,
            selectedRunId ? { 'x-openapply-run': selectedRunId } : {});
          if (turn !== operation) return;
          if (heard.runId !== selectedRunId) throw new Error('The voice response targeted a different application.');
          const result = await command(heard.action === 'status'
            ? { action: 'status', ...(selectedRunId ? { runId: selectedRunId } : {}) } : heard);
          if (turn === operation) show(result, true);
        } catch (error) { if (turn === operation) message.textContent = error.message; }
        finally { record.disabled = false; }
      };
      recorder.start();
      timer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 6000);
      record.textContent = 'End recording';
      record.disabled = false;
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      record.disabled = false;
      message.textContent = error.message;
    }
  };
}
