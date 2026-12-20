import { useEffect, useRef, useState } from 'react';
import { translate, type Lang } from '../../shared/i18n';
import { useT } from '../../shared/i18nReact';
import type { LiveCommand, LiveState } from '../../shared/types';
import { startLocalSpeech, type LocalSpeechOptions } from '../localSpeech';
import { installSpeechPack, startBrowserSpeech, voiceAction } from '../voice';

type Props = {
  lang: Lang;
  live: LiveState;
  canStart: boolean;
  awaitingUser: boolean;
  hasDraft: boolean;
  onControl: (action: LiveCommand) => void;
  onSend: (text: string) => void;
};
type Source = 'local' | 'device' | 'browser';
type Stage = 'closed' | 'setup' | 'starting' | 'listening' | 'speaking' | 'review';

export function VoiceControls(props: Props) {
  const t = useT();
  const [stage, setStage] = useState<Stage>('closed');
  const [source, setSource] = useState<Source>('local');
  const [language, setLanguage] = useState(props.lang === 'zh' ? 'zh-CN' : 'en-US');
  const [feedback, setFeedback] = useState(false);
  const [pack, setPack] = useState<'missing' | 'installing' | null>(null);
  const [caption, setCaption] = useState('');
  const [error, setError] = useState('');
  const current = useRef(props);
  current.current = props;
  const release = useRef<() => void>();
  const generation = useRef(0);
  const lastCue = useRef('');
  const { live } = props;
  const cue = live.phase === 'preview' && (live.mode === 'confirm' || live.requiresConfirm)
    ? 'awaiting' : live.phase;
  const listening = stage === 'starting' || stage === 'listening' || stage === 'speaking';

  function cancel() {
    generation.current++;
    release.current?.();
    release.current = undefined;
  }

  function close() {
    cancel();
    setStage('closed');
    setPack(null);
    setCaption('');
    setError('');
  }

  async function install() {
    const id = generation.current;
    setPack('installing');
    setError('');
    const ok = await installSpeechPack(language);
    if (id !== generation.current) return;
    setPack(ok ? null : 'missing');
    if (!ok) setError(t('voice.installFailed'));
  }

  useEffect(() => {
    const hide = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', close);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', close);
      cancel();
    };
  }, []);

  function handleFinal(text: string) {
    const { live, awaitingUser, hasDraft, onControl, onSend } = current.current;
    const action = voiceAction(text, live.phase);
    if (action === 'close') return close();
    if (action === 'ignore' || (awaitingUser && !['stop', 'pause', 'takeover'].includes(action))) {
      setCaption(t('voice.manual'));
      return;
    }
    setCaption(text);
    if (action !== 'send' && action !== 'review') {
      onControl(action);
    } else if (action === 'review' || hasDraft) {
      cancel();
      if (live.phase !== 'idle' && live.phase !== 'paused' && live.phase !== 'takeover') onControl('pause');
      setStage('review');
    } else {
      onSend(text);
    }
  }

  function listen() {
    cancel();
    const id = generation.current;
    setStage('starting');
    const options: LocalSpeechOptions = {
      lang: language,
      onReady: () => { if (generation.current === id) setStage('listening'); },
      onSpeechStart: () => {
        const { live, awaitingUser, onControl } = current.current;
        if (generation.current !== id || awaitingUser || live.mode !== 'auto') return;
        // 不能等语音转写结束再暂停 750 ms 的自动预览。此时播报会打断正在听取的改口。
        if (live.phase === 'running' || (live.phase === 'preview' && !live.requiresConfirm)) {
          lastCue.current = 'paused';
          onControl('pause');
        }
      },
      onInterim: text => { if (generation.current === id) setCaption(text); },
      onFinal: text => { if (generation.current === id) handleFinal(text); },
      onError: code => {
        if (generation.current !== id) return;
        cancel();
        setStage('setup');
        setCaption('');
        if (code === 'need-pack') {
          setPack('missing');
          setError(t('voice.missingPack'));
          return;
        }
        const reason = code === 'not-allowed' ? 'voice.denied'
          : code === 'audio-capture' ? 'voice.noMic'
          : code === 'no-speech' ? 'voice.silent'
          : source === 'local' ? 'voice.serverError'
          : source === 'device' ? 'voice.deviceError' : 'voice.browserError';
        setError(t(reason));
      },
    };
    const stop = source === 'local' ? startLocalSpeech(options) : startBrowserSpeech(options, source === 'device');
    if (id === generation.current) release.current = stop;
    else stop();
  }

  // 只播报固定的状态文案。播报时关闭识别，不把合成语音当成下一条指令。
  useEffect(() => {
    if (!feedback || stage !== 'listening' || lastCue.current === cue) return;
    lastCue.current = cue;
    if (cue === 'running' || cue === 'preview') return;
    const synth = window.speechSynthesis;
    const voice = synth?.getVoices().find(v => v.localService && v.lang.replace('_', '-') === language);
    if (!voice) {
      setFeedback(false);
      setError(t('voice.noSpeaker'));
      return;
    }
    cancel();
    const id = generation.current;
    const message = translate(language === 'zh-CN' ? 'zh' : 'en', cue === 'idle' ? 'voice.ended' : `live.${cue}`);
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = language;
    utterance.voice = voice;
    setStage('speaking');
    const timer = window.setTimeout(() => { if (generation.current === id) close(); }, 8000);
    release.current = () => { clearTimeout(timer); synth.cancel(); };
    utterance.onend = utterance.onerror = () => {
      if (generation.current !== id) return;
      clearTimeout(timer);
      release.current = undefined;
      listen();
    };
    synth.speak(utterance);
  }, [cue, stage, feedback]);

  const button = t(stage === 'closed' ? 'voice.open' : listening ? 'voice.off' : 'voice.close');
  return (
    <>
      {stage !== 'closed' && (
        <div className="voice-panel" data-stage={stage}>
          {stage === 'setup' ? (
            <>
              <div className="voice-source">
                <select aria-label={t('voice.source')} data-voice-source value={source} disabled={pack === 'installing'}
                  onChange={e => { setSource(e.target.value as Source); setPack(null); setError(''); }}>
                  {(['local', 'device', 'browser'] as const).map(s => <option key={s} value={s}>{t(`voice.${s}`)}</option>)}
                </select>
                <select aria-label={t('voice.language')} data-voice-language value={language} disabled={pack === 'installing'}
                  onChange={e => { setLanguage(e.target.value); setPack(null); setError(''); }}>
                  <option value="zh-CN">普通话</option>
                  <option value="en-US">English</option>
                </select>
              </div>
              <p>{t(`voice.${source}Hint`)} {t('voice.consent')}</p>
              <div className="voice-row">
                <label><input type="checkbox" data-voice-feedback checked={feedback}
                  onChange={e => { setFeedback(e.target.checked); window.speechSynthesis?.getVoices(); }} />{t('voice.feedback')}</label>
                {pack
                  ? <button type="button" data-voice-install disabled={pack === 'installing'} onClick={install}>
                      {t(pack === 'installing' ? 'voice.installing' : 'voice.install')}
                    </button>
                  : <button type="button" data-voice-start disabled={!props.canStart}
                      onClick={() => { setError(''); lastCue.current = cue; listen(); }}>{t('voice.start')}</button>}
              </div>
              {!props.canStart && <p>{t('composer.needModel')}</p>}
            </>
          ) : (
            <>
              <div className="voice-row">
                <strong role="status">{t(`voice.${stage}`)}</strong>
                {listening
                  ? <button type="button" data-voice-stop onClick={close}>{t('voice.off')}</button>
                  : <button type="button" data-voice-review disabled={props.awaitingUser || !props.canStart}
                      onClick={() => { close(); props.onSend(caption); }}>{t('voice.send')}</button>}
              </div>
              <p data-voice-caption>{caption || t('voice.prompt')}</p>
            </>
          )}
          {error && <p role="alert" data-voice-error>{error}</p>}
        </div>
      )}
      <button className="region-select-btn voice-toggle" type="button" data-voice-toggle aria-label={button}
        title={button} aria-expanded={stage !== 'closed'} aria-pressed={listening}
        onClick={() => stage === 'closed' ? setStage('setup') : close()}>
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
          <rect x="9" y="3" width="6" height="12" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6" />
        </svg>
      </button>
    </>
  );
}
