import { requestLocalVision } from '../shared/localVision';
import type { RegionSnippet } from '../shared/types';
import { uid } from '../shared/util';
import { prepareInputViewport } from './cdp';
import { authorizedPage } from './execution';
import { runInPage } from './inject';
import { captureScreenshot, imageToCss, type Shot } from './screenshot';
import type { Session } from './session';
import { executeToolUse } from './tools/registry';

export function wantsVisualTarget(goal: string): boolean {
  if (/不要|禁止|(?:别|別)(?:点|點|按|打开|打開)|\b(?:do not|don['’]t|never)\b/i.test(goal)) return false;
  return /[点點](?:击|擊|一下|按|开|開|.{1,10}按[钮鈕])|单击|單擊|打[开開]|关闭|關閉|选择|選擇|勾[选選]|切[换換]|按下|定位|\b(?:click|tap|open|close|press|select|switch|locate)\b/i.test(goal);
}

/** 用户明确框选的内容只供本机问答。错误也不能转发给主模型。 */
export async function readLocalRegion(s: Session, region: RegionSnippet, goal: string): Promise<void> {
  const page = await authorizedPage(s, s.t('bg.localVisionPurpose'));
  if (!page || (region.sourceTabId != null && region.sourceTabId !== page.id)) throw new Error(s.t('bg.localVisionStale'));
  if (region.documentId) {
    const frame = await chrome.webNavigation.getFrame({ tabId: page.id, frameId: 0 });
    if (frame?.documentId !== region.documentId) throw new Error(s.t('bg.localVisionStale'));
  }
  const signal = s.controller!.signal;
  const result = await s.live.thinking(() => requestLocalVision(s.cfg.localVision!, {
    goal: goal || s.t('bg.localVisionRead'), data: region.data, mediaType: region.mediaType,
    width: Math.round(region.w), height: Math.round(region.h), readOnly: true,
  }, signal));
  signal.throwIfAborted();
  if (result.kind !== 'answer') throw new Error(s.t('bg.localVisionBlocked'));
  s.upsert({ kind: 'assistant', id: uid('a'), text: result.text, done: true, localOnly: true });
}

/** 模型只提供候选点。先核对文档和帧，再由现有预览与 CDP 工具执行一次点击。 */
export async function tryLocalVision(s: Session, goal: string, recentActions: string[]): Promise<boolean> {
  const config = s.cfg.localVision;
  if (!config?.enabled || !s.live.active) return false;
  const page = await authorizedPage(s, s.t('bg.localVisionPurpose'));
  if (!page) return false;
  const signal = s.controller!.signal;
  const options = { maxWidth: Math.min(640, s.cfg.advanced.screenshotMaxWidth), quality: 85 };
  let shot: Shot;
  let meta;
  const id = uid('vision');
  const name = s.t('bg.localVisionLayer', [config.model]);
  const start = performance.now();
  let point;
  try {
    await prepareInputViewport(page.id, signal);
    signal.throwIfAborted();
    let state = await runInPage(page.id, 'collect', { forDecision: true });
    if (state?.meta?.url !== page.url || state.sensitive || state.opaqueFrame) {
      s.info(s.t('bg.localVisionSensitive'));
      return false;
    }
    meta = state.meta;
    shot = await captureScreenshot(page.id, options);
    // 调试提示条可能在首帧截图期间改变视口。仅允许同文档、未滚动的尺寸变化重采一次。
    if (await runInPage(page.id, 'decision_guard', { meta }) !== true) {
      signal.throwIfAborted();
      state = await runInPage(page.id, 'collect', { forDecision: true });
      const next = state?.meta;
      if (!next || next.url !== page.url || next.timeOrigin !== meta.timeOrigin ||
          next.scrollX !== meta.scrollX || next.scrollY !== meta.scrollY ||
          (next.iw === meta.iw && next.ih === meta.ih) || state.sensitive || state.opaqueFrame) {
        s.live.control('pause');
        signal.throwIfAborted();
      }
      meta = next;
      shot = await captureScreenshot(page.id, options);
      if (await runInPage(page.id, 'decision_guard', { meta }) !== true) s.live.control('pause');
    }
    signal.throwIfAborted();
    s.upsert({ kind: 'tool', id, name, status: 'running', summary: s.t('bg.localVisionLocating') });
    point = await s.live.thinking(() => requestLocalVision(config, {
      goal, recentActions, data: shot.data, mediaType: shot.mediaType, width: shot.w, height: shot.h,
    }, signal));
    signal.throwIfAborted();
    if (point.kind !== 'point') {
      s.upsert({ kind: 'info', id, text: s.t('bg.localVisionBlocked') });
      return false;
    }
  } catch {
    s.upsert({ kind: 'info', id, text: s.t(signal.aborted ? 'bg.liveInterrupted' : 'bg.localVisionUnavailable') });
    signal.throwIfAborted();
    return false;
  }

  const { x, y } = imageToCss(page.id, ...point.coordinate);
  const label = point.label ?? `(${x}, ${y})`;
  const summary = `${label} · ${Math.round(performance.now() - start)} ms`;
  s.upsert({ kind: 'tool', id, name, summary, status: 'running' });
  const out = await executeToolUse(s, {
    type: 'tool_use', id, name: 'computer',
    input: { action: 'left_click', coordinate: point.coordinate, tab_id: page.id },
  }, async () => {
    if (!s.cfg.localVision?.enabled || s.currentTabId !== page.id) return false;
    if (await runInPage(page.id, 'decision_guard', { meta }) !== true) return false;
    const current = await captureScreenshot(page.id, options);
    return current.data === shot.data && current.cssW === shot.cssW && current.cssH === shot.cssH;
  }, s.t('bg.localVisionConfirm', [label]));
  if (signal.aborted) {
    s.upsert({ kind: 'info', id, text: s.t('bg.liveInterrupted') });
    signal.throwIfAborted();
  }
  s.upsert({ kind: 'tool', id, name, summary, status: out.isError ? 'error' : 'ok' });
  if (out.isError) throw new Error(s.t('bg.localVisionStale'));
  return true;
}
