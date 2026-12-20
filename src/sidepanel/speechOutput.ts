import { normalizeSpeech } from './voice';
import type { BgToPanel } from '../shared/types';

/** 播放与录音使用独立的取消信号。打断播放不关闭麦克风。 */
export class SpeechOutput {
  private playing?: AbortController;
  private echo: string[] = [];
  private lastAudio = 0;
  private pending: string[] = [];
  private stream?: { id: string; text: string; offset: number };
  private accepting = false;

  constructor(
    private language: string,
    private onSpeaking: (value: boolean) => void,
    private onError: () => void,
    private allowLocalService = false,
  ) {}

  interrupt(endTurn = true) {
    this.stream = undefined;
    if (endTurn) this.accepting = false;
    this.pending = [];
    if (this.playing) this.lastAudio = performance.now();
    this.playing?.abort();
    this.playing = undefined;
    this.onSpeaking(false);
  }

  /** 仅订阅开启后开始的新轮次。规划、推理、工具回执与历史快照不参与朗读。 */
  receive(message: BgToPanel) {
    if (message.type === 'run_state') {
      if (message.running) this.interrupt();
      this.accepting = message.running;
      return;
    }
    if (!this.accepting) return;
    if (message.type === 'text_delta' && this.stream && message.id === this.stream.id) {
      this.stream.text += message.delta;
      this.flush(false);
    }
    if (message.type !== 'item_upsert') return;
    const item = message.item;
    if (item.kind === 'error') return this.interrupt();
    if (item.kind !== 'assistant' || item.localOnly) return;
    if (item.voiceReply && !item.done) {
      if (this.stream?.id === item.id) this.interrupt(false);
      this.stream = { id: item.id, text: item.text, offset: 0 };
    } else if (item.done && this.stream?.id === item.id) {
      if (item.text.startsWith(this.stream.text.slice(0, this.stream.offset))) {
        this.stream.text = item.text;
        this.flush(true);
      }
      this.stream = undefined;
    }
  }

  private flush(done: boolean) {
    const reply = this.stream!;
    while (reply.offset < reply.text.length) {
      const remaining = reply.text.slice(reply.offset);
      // 在切句前屏蔽敏感字段及后续内容，避免验证码或 URL 参数被拆到下一句单独朗读。
      if (/https?:\/\/|验证码|驗證碼|密[码碼]|`{3}|\b(?:password|passcode|api[_ -]?key|verification code|access[_ -]?token)\b/i.test(remaining)) {
        this.stream = undefined;
        return;
      }
      const end = remaining.match(/[。！？!?\n]|\.(?=\s)|[，,；;](?=.{35})/u);
      if (!end && !done && remaining.length < 120) break;
      const length = Math.min(120, end ? end.index! + 1 : remaining.length);
      const part = remaining.slice(0, length);
      reply.offset += length;
      const text = part.replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1').replace(/[*_#`>]/g, '').trim();
      if (text) this.say(text);
    }
  }

  isEcho(text: string) {
    const value = normalizeSpeech(text).replace(/[\s\p{P}]/gu, '');
    return !!value && (!!this.playing || performance.now() - this.lastAudio < 6000) &&
      (this.echo.includes(value) || (value.length >= 4 && this.echo.join('').includes(value)));
  }

  say(text: string) {
    this.pending.push(text);
    if (!this.playing) void this.playNext();
  }

  private async playNext() {
    const text = this.pending.shift()!;
    const controller = new AbortController();
    this.playing = controller;
    if (performance.now() - this.lastAudio > 6000) this.echo = [];
    this.echo = [...this.echo.slice(-1), normalizeSpeech(text).replace(/[\s\p{P}]/gu, '')];
    this.onSpeaking(true);
    const timer = setTimeout(() => {
      if (this.playing === controller) {
        this.interrupt();
        this.onError();
      }
    }, 45000);
    try {
      await speak(text, this.language, controller.signal, this.allowLocalService);
    } catch {
      if (!controller.signal.aborted) {
        this.interrupt();
        this.onError();
      }
    } finally {
      clearTimeout(timer);
      this.lastAudio = performance.now();
      if (this.playing === controller) {
        this.playing = undefined;
        if (this.pending.length) void this.playNext();
        else this.onSpeaking(false);
      }
    }
  }
}

async function speak(text: string, language: string, signal: AbortSignal, allowLocalService: boolean) {
  const synth = window.speechSynthesis;
  const voice = synth?.getVoices().find(v => v.localService && v.lang.replace('_', '-') === language);
  if (!voice && allowLocalService) return playLocalAudio(text, language, signal);
  if (!voice) throw new Error('Local voice unavailable');
  await new Promise<void>((resolve, reject) => {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = language;
    utterance.voice = voice;
    utterance.onend = () => resolve();
    utterance.onerror = () => reject(new Error('Speech failed'));
    signal.addEventListener('abort', () => {
      synth.cancel();
      resolve();
    }, { once: true });
    synth.speak(utterance);
  });
}

async function playLocalAudio(text: string, language: string, signal: AbortSignal) {
  const response = await fetch('http://127.0.0.1:18182/v1/audio/speech', {
    method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: text, language: language.split('-')[0] }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('audio/wav')) throw new Error('No local audio');
  const audio = await response.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(audio);
  const player = new Audio(url);
  try {
    await new Promise<void>((resolve, reject) => {
      player.onended = () => resolve();
      player.onerror = () => reject(new Error('Playback failed'));
      signal.addEventListener('abort', () => { player.pause(); resolve(); }, { once: true });
      player.play().catch(reject);
    });
  } finally {
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(url);
  }
}
