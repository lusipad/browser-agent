export interface LocalSpeechOptions {
  lang: string;
  onReady(): void;
  onSpeechStart?(): void;
  onTranscribing?(): void;
  onSilence?(): void;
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
  let delayed: MediaStream | undefined;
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
    delayed?.getTracks().forEach(track => track.stop());
    void audio?.close();
  }

  function fail(code: string) {
    if (signal.aborted) return;
    stop();
    options.onError(code);
  }

  async function transcribe(clip: Blob, utterance: AbortSignal) {
    options.onTranscribing?.();
    if (utterance.aborted || signal.aborted) return;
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
      else options.onSilence?.();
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
    analyser.fftSize = 1024;
    const source = audio.createMediaStreamSource(input);
    source.connect(analyser);
    // 从原始输入检测插话。录制支路稍作延迟，保留判定前的首音，无需循环录制静音。
    const delay = audio.createDelay();
    delay.delayTime.value = 0.18;
    const output = audio.createMediaStreamDestination();
    output.channelCount = 1;
    source.connect(delay).connect(output);
    delayed = output.stream;
    const samples = new Float32Array(analyser.fftSize);
    await audio.resume();
    if (signal.aborted) return;

    let lastSound = 0, start = 0, voiced = 0;
    timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const now = performance.now();
      if (Math.sqrt(energy / samples.length) >= 0.014) {
        lastSound = now;
        voiced++;
      } else voiced = 0;
      if (!recorder) {
        if (voiced < 3) return;
        active?.abort();
        const utterance = new AbortController();
        active = utterance;
        start = now;
        try {
          recorder = new MediaRecorder(output.stream, { mimeType: 'audio/webm;codecs=opus' });
          recorder.onerror = () => { if (active === utterance) fail('audio-capture'); };
          recorder.ondataavailable = ({ data }) => {
            if (signal.aborted || active !== utterance) return;
            if (!data.size) return options.onSilence?.();
            void transcribe(data, utterance.signal);
          };
          recorder.start();
        } catch {
          return fail('audio-capture');
        }
        options.onSpeechStart?.();
        return;
      }
      // 长句超限不能把截断的半句当成指令。停顿留够延迟支路送完尾音。
      if (now - start > 20000) return fail('timeout');
      if (now - lastSound < 380) return;
      recorder.stop();
      recorder = undefined;
    }, 30);
    options.onReady();
  }

  void listen().catch(err => fail(err?.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture'));
  return stop;
}
