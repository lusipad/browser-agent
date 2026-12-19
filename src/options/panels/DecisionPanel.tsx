import { useState } from 'react';
import type { System1Config, System1ProviderType } from '../../shared/types';
import { DEFAULT_SYSTEM1_CONFIG, SYSTEM1_PRESETS } from '../../shared/settings';
import { useT } from '../../shared/i18nReact';
import { executeSystem1Decision, type System1DecisionRequest } from '../../system1';
import { Field, NumberInput, Toggle, type PanelProps } from './common';

export function DecisionPanel({ cfg, onChange }: PanelProps) {
  const t = useT();
  const sys1 = cfg.system1 ?? DEFAULT_SYSTEM1_CONFIG;
  const preset = SYSTEM1_PRESETS[sys1.provider];
  const domOnly = sys1.provider === 'decido-web';
  const [testRequest, setTestRequest] = useState<AbortController | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  function patchSys1(patch: Partial<System1Config>) {
    testRequest?.abort();
    setTestResult(null);
    void onChange({
      ...cfg,
      system1: {
        ...DEFAULT_SYSTEM1_CONFIG,
        ...cfg.system1,
        ...patch,
      },
    });
  }

  async function handleTestConnection() {
    const controller = new AbortController();
    setTestRequest(controller);
    setTestResult(null);
    const start = performance.now();
    try {
      const dummyState: System1DecisionRequest = {
        goal: 'Click the confirm button to continue',
        elements: [
          { ref: '1', role: 'button', name: 'Confirm', inView: true, x: 80, y: 60 },
          { ref: '2', role: 'button', name: 'Cancel', inView: true, x: 240, y: 60 },
        ],
        pageUrl: 'https://example.com/test',
        pageTitle: 'Test Checkout Page',
      };
      if (sys1.visionEnabled && !domOnly) {
        const canvas = document.createElement('canvas');
        dummyState.screenshotWidth = canvas.width = 320;
        dummyState.screenshotHeight = canvas.height = 120;
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'black';
        ctx.font = '18px sans-serif';
        ctx.textAlign = 'center';
        for (const el of dummyState.elements) {
          ctx.strokeRect(el.x! - 60, 38, 120, 44);
          ctx.fillText(el.name, el.x!, 66);
        }
        dummyState.screenshot = canvas.toDataURL();
      }

      const decision = await executeSystem1Decision(sys1, dummyState, controller.signal);
      if (controller.signal.aborted) return;
      const elapsed = Math.round(performance.now() - start);
      const action = `${decision.action}${decision.targetRef ? ` [${decision.targetRef}]` : ''}`;
      const model = decision.model || sys1.model.trim() || preset.model;
      const ok = decision.action === 'CLICK' && decision.targetRef === '1' && decision.confidence >= sys1.minConfidence;

      setTestResult({
        ok,
        message: ok
          ? t('opt.decision.testSuccess', [model, action, decision.latencyMs ?? elapsed])
          : t('opt.decision.unexpected', [model, action, decision.confidence.toFixed(2), sys1.minConfidence]),
      });
    } catch (err: any) {
      if (controller.signal.aborted) return;
      setTestResult({
        ok: false,
        message: t('opt.decision.testFail', [err.message || String(err)]),
      });
    } finally {
      setTestRequest(null);
    }
  }

  return (
    <div className="panel decision-panel">
      <div className="panel-head">
        <h1>{t('opt.system1.title')}</h1>
        <p className="lead">{t('opt.system1.lead')}</p>
      </div>

      {/* 🧠 认知科学双核架构图解 */}
      <div className="card" style={{ background: 'var(--bg-soft, rgba(0,0,0,0.02))', borderColor: 'var(--border)' }}>
        <h2 style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 10px 0' }}>
          {t('opt.decision.archTitle')}
        </h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '0.85rem', lineHeight: 1.6 }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <span style={{ color: '#e59900', fontWeight: 600, flexShrink: 0 }}>⚡ System 1:</span>
            <span>{t('opt.decision.archS1')}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <span style={{ color: 'var(--accent)', fontWeight: 600, flexShrink: 0 }}>🧠 System 2:</span>
            <span>{t('opt.decision.archS2')}</span>
          </div>
        </div>
      </div>

      {/* 主开关 */}
      <div className="card">
        <Toggle
          checked={sys1.enabled}
          onChange={(v) => patchSys1({ enabled: v })}
          label={t('opt.system1.enable')}
          hint={t('opt.system1.enableHint')}
        />
      </div>

      {sys1.enabled && (
        <>
          {/* 提供商预设选择 */}
          <div className="card">
            <h2 style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 12px 0' }}>{t('opt.system1.provider')}</h2>
            <Field label={t('opt.system1.provider')}>
              <select
                value={sys1.provider}
                onChange={(e) => {
                  const provider = e.target.value as System1ProviderType;
                  patchSys1({ provider, ...SYSTEM1_PRESETS[provider], apiKey: '', visionEnabled: false });
                }}
              >
                <option value="typesafe">{t('opt.system1.provider.typesafe')}</option>
                <option value="google-decision">{t('opt.system1.provider.google')}</option>
                <option value="decido-web">{t('opt.system1.provider.decido')}</option>
                <option value="laya-local">{t('opt.system1.provider.laya')}</option>
                <option value="custom">{t('opt.system1.provider.custom')}</option>
              </select>
            </Field>

            <div className="card-row" style={{ marginTop: 12 }}>
              <Field label={t('opt.system1.baseUrl')}>
                <input
                  type="text"
                  value={sys1.baseUrl}
                  placeholder={preset.baseUrl}
                  onChange={(e) => patchSys1({ baseUrl: e.target.value, apiKey: '' })}
                />
              </Field>
              <Field label={t('opt.system1.apiKey')} hint={t('opt.system1.keyHint')}>
                <input
                  type="password"
                  value={sys1.apiKey}
                  placeholder={sys1.provider === 'google-decision' ? 'AIza...' : sys1.provider === 'typesafe' ? 'ts-***' : ''}
                  onChange={(e) => patchSys1({ apiKey: e.target.value })}
                />
              </Field>
            </div>

            <div className="card-row" style={{ marginTop: 12 }}>
              <Field label={t('opt.system1.model')}>
                <input
                  type="text"
                  value={sys1.model}
                  placeholder={preset.model}
                  onChange={(e) => patchSys1({ model: e.target.value })}
                />
              </Field>
            </div>

            <div style={{ marginTop: 14 }}>
              {domOnly ? (
                <p className="hint">{t('opt.system1.decidoHint')}</p>
              ) : (
                <Toggle
                  checked={!!sys1.visionEnabled}
                  onChange={(v) => patchSys1({ visionEnabled: v })}
                  label={t('opt.system1.vision')}
                  hint={t('opt.system1.visionHint')}
                />
              )}
            </div>
          </div>

          {/* ⚡ 连通性测试与时延 Benchmark */}
          <div className="card">
            <h2 style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 10px 0' }}>
              {t('opt.decision.testTitle')}
            </h2>
            <p className="hint" style={{ margin: '0 0 14px 0', fontSize: '0.85rem', color: 'var(--text-dim)' }}>
              {t('opt.decision.testHint')}
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn primary"
                disabled={!!testRequest}
                onClick={handleTestConnection}
                style={{ padding: '8px 16px', display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {testRequest ? t('opt.decision.testing') : t('opt.decision.testBtn')}
              </button>

              {testResult && (
                <div
                  style={{
                    fontSize: '0.85rem',
                    padding: '6px 12px',
                    borderRadius: 6,
                    background: testResult.ok ? 'rgba(63, 185, 80, 0.12)' : 'rgba(229, 72, 77, 0.12)',
                    color: testResult.ok ? '#2da44e' : '#e5484d',
                    border: `1px solid ${testResult.ok ? 'rgba(63, 185, 80, 0.3)' : 'rgba(229, 72, 77, 0.3)'}`,
                  }}
                >
                  {testResult.message}
                </div>
              )}
            </div>
          </div>

          {/* 决策参数微调 */}
          <div className="card">
            <h2 style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 12px 0' }}>决策阈值与风控参数</h2>
            <div className="card-row">
              <Field
                label={t('opt.system1.minConfidence')}
                hint="决策引擎判断有把握才执行，低于该置信度自动交还主大模型（默认 0.60）"
              >
                <NumberInput
                  value={sys1.minConfidence}
                  min={0.1}
                  max={1.0}
                  step={0.05}
                  fallback={0.6}
                  onChange={(val) => patchSys1({ minConfidence: val ?? 0.6 })}
                />
              </Field>
              <Field
                label={t('opt.system1.maxFastSteps')}
                hint="单次任务中允许连续快决策的最大步数，防止死循环点击（默认 8 步）"
              >
                <NumberInput
                  value={sys1.maxConsecutiveFastSteps}
                  min={1}
                  max={50}
                  step={1}
                  fallback={8}
                  onChange={(val) => patchSys1({ maxConsecutiveFastSteps: val ?? 8 })}
                />
              </Field>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
