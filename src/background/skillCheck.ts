import type { SkillCheck } from '../shared/skill';
import { abortableDelay } from '../providers/types';
import { ensureSiteAllowed } from './permissions';
import type { Session } from './session';

// 独立注入目标文档。只传回布尔结果，null 表示无法可靠地判断。
function matchesPage({ kind, value, url }: SkillCheck & { url: string }): boolean | null {
  if (location.href !== url) return null;
  const body = document.body;
  if (!body || document.readyState === 'loading' || (!body.childElementCount && !body.textContent?.trim())) return false;
  const controls = '#__ba_live_controls, #__ba_live_hud, #__ba_visuals_host, #__ba_region_overlay';
  function visible(el: Element) {
    if (el.closest(controls) || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  if (kind === 'visible' || kind === 'absent') {
    // querySelectorAll 会在字符串末尾自动补齐部分括号，不能把残缺的选择器当成“已消失”。
    if (!CSS.supports(`selector(:not(${value})) and (display: block)`)) return null;
    let found: boolean;
    try {
      found = Array.from(document.querySelectorAll(value)).some(visible);
    } catch {
      return null;
    }
    if (kind === 'visible') return found;
    if (found || document.readyState !== 'complete') return false;
  }

  const plain = (s: string) => s.replace(/\s+/g, ' ').trim();
  if (kind === 'text' && !plain(body.innerText).includes(plain(value))) return false;
  const parts: string[] = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent?.trim() && node.parentElement && visible(node.parentElement)) {
      parts.push(node.textContent);
      if (kind !== 'text') break;
    }
  }
  if (kind === 'text') {
    const expected = plain(value);
    return plain(parts.join(' ')).includes(expected) || plain(parts.join('')).includes(expected);
  }
  // 页面仍是空壳时，不能凭地址或找不到元素断言任务已完成。
  if (!parts.length && !Array.from(body.querySelectorAll('img,canvas,svg,input,button,video')).some(visible)) return false;
  return kind === 'absent' || (kind === 'url' && url === value);
}

/** 只轮询结果，不重放动作。授权等待不占用页面更新的等待时间。 */
export async function checkSkillResult(session: Session, check: SkillCheck): Promise<boolean> {
  const tabId = session.currentTabId;
  const signal = session.controller?.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  let value = check.value?.trim();
  if (tabId == null || !value || /\{\{|\[自主推导:/.test(value)) return false;
  const initial = await chrome.tabs.get(tabId);
  signal.throwIfAborted();
  if (!initial.url || !/^https?:/.test(initial.url) || (session.live?.active && !initial.active)) return false;
  const origin = new URL(initial.url).origin;
  if (check.kind === 'url') {
    try {
      const expected = new URL(value);
      if (expected.origin !== origin) return false;
      value = expected.href;
    } catch {
      return false;
    }
  }
  await ensureSiteAllowed(session, initial.url, session.t('bg.purposeExec', ['validation']));
  const deadline = performance.now() + 2800;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const tab = await chrome.tabs.get(tabId);
    signal.throwIfAborted();
    if (session.currentTabId !== tabId || !tab.url || new URL(tab.url).origin !== origin || (initial.active && !tab.active)) return false;
    if (tab.status !== 'loading') {
      const [sample] = await chrome.scripting.executeScript({
        target: { tabId }, func: matchesPage, args: [{ kind: check.kind, value, url: tab.url }],
      });
      signal.throwIfAborted();
      if (sample?.result == null || session.currentTabId !== tabId) return false;
      if (sample.result === true) {
        const current = await chrome.tabs.get(tabId);
        signal.throwIfAborted();
        return session.currentTabId === tabId && current.url === tab.url &&
          current.status !== 'loading' && (!initial.active || current.active);
      }
    }
    await abortableDelay(180, signal);
  }
  return false;
}
