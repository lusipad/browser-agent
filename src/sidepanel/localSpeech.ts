export interface LocalSpeechOptions {
  lang: string;
  onReady(): void;
  onSpeechStart?(): void;
  onInterim?(text: string): void;
  onFinal(text: string): void;
  onError(code: string): void;
}

const endpoint = 'http://127.0.0.1:18182/v1/audio/transcriptions';

/** 按停顿切分本地语音。只发送完整的有声片段，停止后丢弃未完成的句子。 */
export function startLocalSpeech(options: LocalSpeechOptions): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let stream: MediaStream | undefined;
  let audio: AudioContext | undefined;
  let recorder: MediaRecorder | undefined;
  let timer: number | undefined;
  let active: AbortController | undefined;

  function stop() {
    if (signal.aborted) return;
    controller.abort();
    window.clearInterval(timer);
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    void audio?.close();
  }

  function fail(code: string) {
    if (signal.aborted) return;
    stop();
    options.onError(code);
  }

  async function transcribe(clip: Blob, utterance: AbortSignal) {
    const form = new FormData();
    form.append('file', clip, 'speech.webm');
    form.append('model', 'Systran/faster-whisper-small');
    form.append('language', options.lang.split('-')[0]);
    const timeout = AbortSignal.timeout(15000);
    try {
      const res = await fetch(endpoint, {
        method: 'POST', body: form, signal: AbortSignal.any([signal, utterance, timeout]),
        redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      if (utterance.aborted || signal.aborted) return;
      if (!res.ok) return fail('network');
      const { text } = await res.json();
      if (utterance.aborted || signal.aborted) return;
      if (typeof text !== 'string') return fail('network');
      if (text.trim()) options.onFinal(text.trim());
    } catch {
      if (!utterance.aborted) fail(timeout.aborted ? 'timeout' : 'network');
    }
  }

  async function listen() {
    const input = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    if (signal.aborted) {
      input.getTracks().forEach(track => track.stop());
      return;
    }
    stream = input;
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => fail('audio-capture'), { signal });
    }
    audio = new AudioContext();
    const analyser = audio.createAnalyser();
    audio.createMediaStreamSource(input).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    await audio.resume();
    if (signal.aborted) return;

    function record() {
      const chunk = new MediaRecorder(input, { mimeType: 'audio/webm;codecs=opus' });
      const utterance = new AbortController();
      recorder = chunk;
      let lastSound = 0;
      let voiced = 0;
      const start = performance.now();
      chunk.onerror = () => fail('audio-capture');
      chunk.ondataavailable = ({ data }) => {
        if (signal.aborted || active !== utterance || !data.size) return;
        void transcribe(data, utterance.signal);
      };
      chunk.start();
      timer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        const now = performance.now();
        if (Math.sqrt(energy / samples.length) >= 0.014) {
          lastSound = now;
          // 检测到下一句时即取消旧识别，避免慢请求在改口后派发旧指令。
          if (++voiced === 3) {
            active?.abort();
            active = utterance;
            options.onSpeechStart?.();
          }
        }
        // 静音时定期丢弃缓存；长句超限不能把截断的半句当成指令。
        if (now - start > 20000) return fail('timeout');
        if (lastSound ? now - lastSound < 500 : now - start < 3000) return;
        window.clearInterval(timer);
        chunk.stop();
        record();
      }, 40);
    }
    record();
    options.onReady();
  }

  void listen().catch(err => fail(err?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture'));
  return stop;
}
