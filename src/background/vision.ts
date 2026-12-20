import { requestLocalVision } from '../shared/localVision';
import type { RegionSnippet } from '../shared/types';
import type { System1Element } from '../system1';
import { uid } from '../shared/util';
import { prepareInputViewport } from './cdp';
import { authorizedPage } from './execution';
import { runInPage } from './inject';
import { captureScreenshot, cropShot, imageToCss } from './screenshot';
import type { Session } from './session';
import { executeToolUse } from './tools/registry';

export function wantsVisualTarget(goal: string): boolean {
  if (/不要|禁止|(?:别|別)(?:点|點|按|打开|打開)|\b(?:do not|don['’]t|never)\b/i.test(goal)) return false;
  return /[点點](?:击|擊|一下|按|开|開|.{1,10}按[钮鈕])|单击|單擊|打[开開]|关闭|關閉|选择|選擇|勾[选選]|切[换換]|按下|定位|\b(?:click|tap|open|close|press|select|switch|locate)\b/i.test(goal);
}

/** 只对单句、明确的按钮名称做本地匹配，不截取较长控件名中的一部分。 */
function namedButtons(goal: string, elements: System1Element[]) {
  const action = goal.normalize('NFKC').trim().match(/^(?:[请請]?(?:[点點][击擊]|[单單][击擊]|按下)|(?:please\s+)?(?:click|tap|press)\s+(?:the\s+)?)\s*(.{1,64}?)\s*[。.!！]?$/i);
  if (!action) return [];
  const text = action[1].trim().toLowerCase();
  const name = text.replace(/(?:按[钮鈕]|\s+button)$/i, '').trim().replace(/^[「“"'](.+)[」”"']$/, '$1');
  return elements.filter(el => {
    if (!el.inView || el.role !== 'button' || !el.name || el.name.length >= 60) return false;
    const label = el.name.normalize('NFKC').trim().toLowerCase();
    return label === name || label === text;
  });
}

// 仅在缩放后每个可见按钮仍至少占 64 × 32 像素时，才使用较小的整页输入。
function imageWidth(intent: string, elements: System1Element[], viewportWidth: number) {
  if (!/按[钮鈕]|\bbutton\b/i.test(intent) || /画布|畫布|\bcanvas\b/i.test(intent)) return 640;
  const visible = elements.filter(el => el.inView);
  const scale = 512 / viewportWidth;
  return visible.length && visible.every(el => el.role === 'button' &&
    (el.w ?? 0) * scale >= 64 && (el.h ?? 0) * scale >= 32) ? 512 : 640;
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
  }, signal), page);
  signal.throwIfAborted();
  if (result.kind !== 'answer') throw new Error(s.t('bg.localVisionBlocked'));
  s.upsert({ kind: 'assistant', id: uid('a'), text: result.text, done: true, localOnly: true });
}

/** 模型只提供候选点。先核对文档和帧，再由现有预览与 CDP 工具执行一次点击。 */
export async function tryLocalVision(s: Session, goal: string, recentActions: string[], intent = goal): Promise<boolean> {
  const config = s.cfg.localVision;
  if (!config?.enabled || !s.live.active) return false;
  const page = await authorizedPage(s, s.t('bg.localVisionPurpose'));
  if (!page) return false;
  const signal = s.controller!.signal;
  const id = uid('vision');
  let name = s.t('bg.localVisionLayer', [config.model]);
  const start = performance.now();
  let label: string;
  let input: { ref: string } | { coordinate: [number, number] };
  let verify: () => Promise<boolean>;
  const ambiguous = new Error(s.t('bg.localVisionAmbiguous'));
  try {
    await prepareInputViewport(page.id, signal);
    signal.throwIfAborted();
    const collect = { forDecision: true, canvasOnly: /画布|畫布|\bcanvas\b/i.test(intent) };
    let state = await runInPage(page.id, 'collect', collect);
    if (state?.meta?.url !== page.url || state.sensitive || state.opaqueFrame) {
      s.info(s.t('bg.localVisionSensitive'));
      return false;
    }
    let meta = state.meta;
    const matches = collect.canvasOnly ? [] : namedButtons(intent, state.elements);
    if (matches.length > 1) {
      s.info(s.t('bg.localVisionBlocked'));
      throw ambiguous;
    }
    if (matches.length === 1 && !recentActions.length) {
      const target = matches[0];
      name = s.t('bg.localVisionExact');
      input = { ref: target.ref };
      label = target.name;
      verify = async () => {
        const current = await runInPage(page.id, 'collect', { forDecision: true });
        if (current.sensitive || current.opaqueFrame) return false;
        const fresh = namedButtons(intent, current.elements);
        return fresh.length === 1 && fresh[0].ref === target.ref &&
          await runInPage(page.id, 'decision_guard', { meta, target }) === true;
      };
    } else {
      const maxWidth = s.cfg.advanced.screenshotMaxWidth;
      const options = { maxWidth: Math.min(maxWidth, imageWidth(intent, state.elements, meta.iw)), quality: 85 };
      let shot = await captureScreenshot(page.id, options);
      // 调试提示条可能在首帧截图期间改变视口。仅允许同文档、未滚动的尺寸变化重采一次。
      if (await runInPage(page.id, 'decision_guard', { meta }) !== true) {
        signal.throwIfAborted();
        state = await runInPage(page.id, 'collect', collect);
        const next = state?.meta;
        if (!next || next.url !== page.url || next.timeOrigin !== meta.timeOrigin ||
            next.scrollX !== meta.scrollX || next.scrollY !== meta.scrollY ||
            (next.iw === meta.iw && next.ih === meta.ih) || state.sensitive || state.opaqueFrame) {
          s.live.control('pause');
          signal.throwIfAborted();
        }
        meta = next;
        options.maxWidth = Math.min(maxWidth, imageWidth(intent, state.elements, meta.iw));
        shot = await captureScreenshot(page.id, options);
        if (await runInPage(page.id, 'decision_guard', { meta }) !== true) s.live.control('pause');
      }
      signal.throwIfAborted();
      s.upsert({ kind: 'tool', id, name, status: 'running', summary: s.t('bg.localVisionLocating') });
      const crop = state.canvas ? await cropShot(shot, state.canvas) : undefined;
      const image = crop ?? shot;
      const point = await s.live.thinking(() => requestLocalVision(config, {
        goal, recentActions, data: image.data, mediaType: shot.mediaType, width: image.w, height: image.h,
      }, signal), page);
      signal.throwIfAborted();
      if (point.kind !== 'point') {
        s.upsert({ kind: 'info', id, text: s.t('bg.localVisionBlocked') });
        return false;
      }
      const coordinate: [number, number] = [point.coordinate[0] + (crop?.x ?? 0), point.coordinate[1] + (crop?.y ?? 0)];
      const { x, y } = imageToCss(page.id, ...coordinate);
      label = point.label ?? `(${x}, ${y})`;
      input = { coordinate };
      verify = async () => {
        if (await runInPage(page.id, 'decision_guard', { meta }) !== true) return false;
        if (crop && (await runInPage(page.id, 'live_target', { point: { x, y } }))?.ref !== state.canvas.ref) return false;
        const current = await captureScreenshot(page.id, options);
        return current.data === shot.data && current.cssW === shot.cssW && current.cssH === shot.cssH;
      };
    }
  } catch (error) {
    if (error === ambiguous) throw error;
    s.upsert({ kind: 'info', id, text: s.t(signal.aborted ? 'bg.liveInterrupted' : 'bg.localVisionUnavailable') });
    signal.throwIfAborted();
    return false;
  }

  const summary = `${label} · ${Math.round(performance.now() - start)} ms`;
  s.upsert({ kind: 'tool', id, name, summary, status: 'running' });
  const out = await executeToolUse(s, {
    type: 'tool_use', id, name: 'computer',
    input: { action: 'left_click', ...input, tab_id: page.id },
  }, async () => {
    if (!s.cfg.localVision?.enabled || s.currentTabId !== page.id) return false;
    return verify();
  }, 'ref' in input ? name : s.t('bg.localVisionConfirm', [label]));
  if (signal.aborted) {
    s.upsert({ kind: 'info', id, text: s.t('bg.liveInterrupted') });
    signal.throwIfAborted();
  }
  s.upsert({ kind: 'tool', id, name, summary, status: out.isError ? 'error' : 'ok' });
  if (out.isError) throw new Error(s.t('bg.localVisionStale'));
  return true;
}
