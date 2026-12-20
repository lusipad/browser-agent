import { useEffect, useState } from 'react';
import type { LocalVisionConfig } from '../../shared/types';
import { DEFAULT_LOCAL_VISION_CONFIG } from '../../shared/settings';
import { normalizeVisionEndpoint, requestLocalVision } from '../../shared/localVision';
import { useT } from '../../shared/i18nReact';
import { Field, Toggle, type PanelProps } from './common';

export function LocalVisionSettings({ cfg, onChange }: PanelProps) {
  const t = useT();
  const vision = cfg.localVision ?? DEFAULT_LOCAL_VISION_CONFIG;
  const [draft, setDraft] = useState<Partial<LocalVisionConfig> | null>(null);
  const [pending, setPending] = useState<AbortController | null>(null);
  const [result, setResult] = useState<'ok' | 'wrong' | 'failed' | null>(null);
  useEffect(() => () => pending?.abort(), [pending]);
  const { baseUrl, model } = { ...vision, ...draft };
  let error = '';
  try {
    normalizeVisionEndpoint(baseUrl);
    if (!model.trim()) error = t('opt.vision.missingModel');
  } catch {
    error = t('opt.vision.invalidUrl');
  }

  function cancel() {
    pending?.abort();
    setPending(null);
    setResult(null);
  }

  function edit(patch: Partial<LocalVisionConfig>) {
    cancel();
    setDraft({ ...draft, ...patch });
  }

  // 无效地址（特别是误粘贴的密钥）只留在输入框，不能同步到其他设备。
  function save(enabled: boolean) {
    if (enabled === vision.enabled && (error || !draft)) return;
    const next = error ? vision : { ...vision, baseUrl: baseUrl.trim(), model: model.trim() };
    setDraft(null);
    void onChange({ ...cfg, localVision: { ...next, enabled } });
  }

  async function testVision() {
    const controller = new AbortController();
    setPending(controller);
    setResult(null);
    try {
      const canvas = document.createElement('canvas');
      const width = canvas.width = 320;
      const height = canvas.height = 160;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#111827';
      ctx.font = 'bold 82px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('A102', width / 2, height / 2);
      const answer = await requestLocalVision({ ...vision, baseUrl, model }, {
        goal: 'Read the four-character code in this image. Reply with the code only.',
        data: canvas.toDataURL().split(',')[1], mediaType: 'image/png', width, height, readOnly: true,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setResult(answer.kind === 'answer' && answer.text.trim() === 'A102' ? 'ok' : 'wrong');
    } catch {
      if (!controller.signal.aborted) setResult('failed');
    } finally {
      if (!controller.signal.aborted) setPending(null);
    }
  }

  return (
    <section className="card" data-local-vision="">
      <Toggle checked={vision.enabled} label={t('opt.vision.title')} hint={t('opt.vision.hint')}
        onChange={enabled => { cancel(); save(enabled); }} />
      {vision.enabled && (
        <div className="local-vision-config">
          <div className="card-row" onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
              event.target.blur();
            }
          }}>
            <Field label={t('opt.vision.url')} hint={t('opt.vision.urlHint')}>
              <input type="text" data-vision-url="" value={baseUrl} placeholder={DEFAULT_LOCAL_VISION_CONFIG.baseUrl}
                onChange={e => edit({ baseUrl: e.target.value })} onBlur={() => save(true)} />
            </Field>
            <Field label={t('opt.system1.model')} hint={t('opt.vision.modelHint')}>
              <input type="text" data-vision-model="" value={model} placeholder={DEFAULT_LOCAL_VISION_CONFIG.model}
                onChange={e => edit({ model: e.target.value })} onBlur={() => save(true)} />
            </Field>
          </div>
          {error && <p className="test-result err" role="alert">{error}</p>}
          <div className="vision-test">
            <button className="btn primary" type="button" data-vision-test="" disabled={!!error}
              onClick={pending ? cancel : testVision}>
              {t(pending ? 'opt.vision.cancel' : 'opt.vision.test')}
            </button>
            <span className="field-hint">{t('opt.vision.testHint')}</span>
          </div>
          {(pending || result) && (
            <p role="status" data-vision-status={pending ? 'testing' : result === 'ok' ? 'ok' : 'error'}
              className={`test-result ${pending ? '' : result === 'ok' ? 'ok' : 'err'}`}>
              {t(`opt.vision.${result ?? 'testing'}`)}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
