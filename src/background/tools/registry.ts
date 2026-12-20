// 工具注册表：定义 + 分发 + 站点授权门控 + 动作后自动截图
import type { ToolSpec } from '../../providers';
import type { ImageBlock, TextBlock, ToolOutput, ToolUseBlock } from '../../shared/types';
import { errText, truncate } from '../../shared/util';
import { resolveLang } from '../../shared/i18n';
import { getOpenDialog, prepareInputViewport } from '../cdp';
import { runInPage } from '../inject';
import type { RawMark } from '../marks';
import { ensureSiteAllowed } from '../permissions';
import { captureScreenshot, imageToCss } from '../screenshot';
import type { Session } from '../session';
import { activeTabIn, addToAgentGroup, getTab } from '../tabs';

export interface ToolCtx {
  session: Session;
  beforePress?: () => Promise<void>;
  /** needsTab 的工具在执行前已完成解析与站点授权 */
  tabId: number;
}

export interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  needsTab: boolean;
  run(ctx: ToolCtx, input: Record<string, any>): Promise<ToolOutput>;
}

const defs: ToolDef[] = [];

export function registerTools(list: ToolDef[]): void {
  defs.push(...list);
}

export function toolSpecs(): ToolSpec[] {
  return defs.map((d) => ({ name: d.name, description: d.description, schema: d.schema }));
}

// 未知的新工具也要经过执行预览。只引导模式可读取页面，但写操作只能展示给用户。
const reads = new Set(['tabs_context', 'screenshot', 'read_page', 'extract_data', 'find', 'get_page_text',
  'wait_for', 'highlight_element', 'read_console_messages', 'read_network_requests']);
const labels: Record<string, [string, string]> = {
  left_click: ['点击', 'Click'], double_click: ['双击', 'Double click'], triple_click: ['三击', 'Triple click'],
  right_click: ['右键点击', 'Right click'], hover: ['悬停', 'Hover'], drag: ['拖动', 'Drag'],
  type: ['输入', 'Type'], key: ['按键', 'Press key'], form_input: ['填写', 'Fill in'],
  scroll: ['滚动', 'Scroll'], scroll_to_ref: ['滚动至', 'Scroll to'], file_upload: ['上传文件', 'Upload file'],
  navigate: ['导航', 'Navigate'], tabs_create: ['打开标签页', 'Open tab'], tabs_close: ['关闭标签页', 'Close tab'],
  resize_window: ['调整窗口', 'Resize window'], javascript_tool: ['执行脚本', 'Run script'],
  handle_dialog: ['处理对话框', 'Handle dialog'], gif_creator: ['保存动图', 'Save GIF'],
};

async function previewTool(session: Session, name: string, input: Record<string, any>, tabId: number, url?: string, confirmLabel?: string) {
  if (reads.has(name) || (name === 'computer' && ['wait', 'screenshot'].includes(input.action)) ||
      (name === 'handle_dialog' && input.action === 'status') ||
      (name === 'request_human_intervention' && session.live.state.mode !== 'guide')) return;
  const action = name === 'computer' ? input.action : name;
  if (name === 'computer' && session.live.state.mode !== 'guide' && session.controller) {
    await prepareInputViewport(tabId, session.controller.signal);
  }
  let label = labels[action]?.[resolveLang(session.cfg.uiLang) === 'zh' ? 0 : 1] || name;
  if (input.url && (name === 'navigate' || name === 'tabs_create')) {
    try { label += ' · ' + new URL(input.url).hostname; } catch { /* 工具自身负责 URL 解析 */ }
  }
  const c = input.coordinate ?? input.start;
  const point = Array.isArray(c) ? imageToCss(tabId, Number(c[0]), Number(c[1])) : undefined;
  return session.live.preview(tabId >= 0 && /^https?:/.test(url ?? '') ? tabId : null, confirmLabel || label,
    { ref: input.ref, point }, !!confirmLabel);
}

export async function executeToolUse(session: Session, tu: ToolUseBlock, verifyFrame?: () => Promise<boolean>, confirmLabel?: string): Promise<ToolOutput> {
  const def = defs.find((d) => d.name === tu.name);
  if (!def) {
    return { content: [{ type: 'text', text: `Unknown tool: ${tu.name}` }], isError: true };
  }
  const input = (tu.input && typeof tu.input === 'object' ? tu.input : {}) as Record<string, any>;
  try {
    let tabId = -1;
    let tab: chrome.tabs.Tab | undefined;
    session.controller?.signal.throwIfAborted();
    if (def.needsTab) {
      tabId = await resolveTab(session, input.tab_id);
      tab = await getTab(tabId);
      await ensureSiteAllowed(session, tab.url || tab.pendingUrl, session.t('bg.purposeExec', [tu.name]));
    }
    if (confirmLabel && !session.live?.active) throw new Error('An interactive confirmation is required.');
    const beforePress = session.live?.active ? await previewTool(session, tu.name, input, tabId, tab?.url, confirmLabel) : undefined;
    session.controller?.signal.throwIfAborted();
    if (tab && session.live?.state.mode !== 'guide') {
      // 透明标识：凡 agent 操作过的（已授权）标签，都归入 Agent 标签组，每标签仅一次
      if (!session.groupedTabs.has(tabId) && /^https?:/.test(tab.url ?? '')) {
        session.groupedTabs.add(tabId);
        await addToAgentGroup(tab.windowId, tabId);
      }
    }
    session.controller?.signal.throwIfAborted();
    if (verifyFrame && !await verifyFrame().catch(() => false)) {
      if (session.live.active) session.live.control('pause');
      throw new Error('The screenshot changed. Observe the page again before clicking.');
    }
    session.controller?.signal.throwIfAborted();
    const run = () => def.run({ session, tabId, beforePress }, input);
    const waiting = tu.name === 'wait_for' || (tu.name === 'computer' && input.action === 'wait');
    const clicking = tu.name === 'computer' && ['left_click', 'right_click', 'double_click', 'triple_click'].includes(input.action);
    const writing = session.live?.active && (clicking || tu.name === 'form_input' ||
      (tu.name === 'computer' && ['type', 'key', 'drag'].includes(input.action)));
    if (writing) {
      await session.live.checkActivePage(tabId, tab?.url);
      session.controller?.signal.throwIfAborted();
      if (!clicking) session.live.pendingTabId = tabId;
    }
    const out = waiting && session.live?.active ? await session.live.thinking(run) : await run();
    // 技能还需要业务验收。只收到浏览器点击回执时，恢复后仍须核对原标签。
    if (writing && !session.activeSkill && !confirmLabel && !session.aborted && !out.isError) session.live.pendingTabId = undefined;
    if (tabId > 0 && tu.name !== 'handle_dialog') {
      const openDialog = getOpenDialog(tabId);
      if (openDialog) {
        out.content.push({
          type: 'text',
          text: `\n\n[⚠️ Native Browser Dialog Opened: (${openDialog.type}) "${openDialog.message}" — call handle_dialog to accept or dismiss it]`,
        });
      }
    }
    return out;
  } catch (e) {
    return { content: [{ type: 'text', text: errText(e) }], isError: true };
  }
}

async function resolveTab(session: Session, tabIdParam: unknown): Promise<number> {
  if (typeof tabIdParam === 'number' && Number.isFinite(tabIdParam) && tabIdParam >= 0) {
    return tabIdParam;
  }
  if (session.currentTabId != null) {
    try {
      await chrome.tabs.get(session.currentTabId);
      return session.currentTabId;
    } catch {
      session.currentTabId = null;
    }
  }
  const t = await activeTabIn(session.windowId);
  if (t?.id != null) return t.id;
  throw new Error('No target tab available. Call tabs_context and pass an explicit tab_id, or create one with tabs_create.');
}

/** 截图 → [meta 文本, 图片]；无视觉模型只返回 meta 文本；同时记录 GIF 帧 */
export async function shotBlocks(
  session: Session,
  tabId: number,
  label?: string,
): Promise<Array<TextBlock | ImageBlock>> {
  const adv = session.cfg.advanced;
  const vision = session.effectiveVision();

  // set-of-marks：先收集可交互元素，作为编号框叠加到截图上（仅视觉模型）
  let rawMarks: RawMark[] | undefined;
  let elements: any[] = [];
  if (vision && adv.setOfMarks) {
    try {
      const collected = await runInPage(tabId, 'collect');
      elements = collected?.elements ?? [];
      rawMarks = elements
        .filter((e: any) => e.inView)
        .map((e: any) => ({ ref: e.ref, x: e.x, y: e.y, w: e.w, h: e.h, inView: true, label: e.label }));
    } catch {
      /* chrome:// 等不可注入页面：退化为无标注截图 */
    }
  }

  const shot = await captureScreenshot(tabId, {
    maxWidth: adv.screenshotMaxWidth,
    quality: adv.jpegQuality,
    marks: rawMarks,
  });
  session.recordFrame({ data: shot.data, mediaType: shot.mediaType });

  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    /* ignore */
  }
  const scrollMax = Math.max(0, shot.docH - shot.cssH);
  let meta =
    `Screenshot of tab ${tabId}${label ? ` (${label})` : ''}: ${shot.w}x${shot.h} px.\n` +
    `Page: "${tab?.title ?? ''}" — ${tab?.url ?? ''}\n` +
    `scrollY ${shot.scrollY}/${scrollMax}${shot.scrollY < scrollMax ? ' (more content below)' : ''}`;

  if (!vision) {
    return [
      {
        type: 'text',
        text: meta + '\n(screenshot omitted: the current model has no vision — use read_page / find / get_page_text instead)',
      },
    ];
  }

  if (shot.marks.length) {
    const byRef = new Map(elements.map((e: any) => [e.ref, e]));
    const legend = shot.marks
      .map((m) => {
        const e = byRef.get(m.ref);
        return `[${m.ref}] ${e?.label ?? ''}`.trim();
      })
      .join('\n');
    meta +=
      `\n\nThe screenshot is annotated with ${shot.marks.length} numbered boxes over interactive elements. ` +
      `To act on one, pass its number as "ref" (e.g. computer left_click ref:"${shot.marks[0].ref}", or form_input ref:"${shot.marks[0].ref}"). ` +
      `Elements not boxed (offscreen or unmarked) are still available via read_page/find.\n== Marked elements ==\n${legend}`;
  }
  return [
    { type: 'text', text: meta },
    { type: 'image', mediaType: shot.mediaType, data: shot.data },
  ];
}

/** 会改变页面的动作统一出口：结果文本 + （可选）自动附带新截图 */
export async function withAutoShot(session: Session, tabId: number, text: string): Promise<ToolOutput> {
  const blocks: Array<TextBlock | ImageBlock> = [{ type: 'text', text }];
  if (session.cfg.advanced.autoScreenshot) {
    try {
      blocks.push(...(await shotBlocks(session, tabId, 'after action')));
    } catch (e) {
      blocks.push({ type: 'text', text: `(auto-screenshot failed: ${truncate(errText(e), 300)})` });
    }
  }
  return { content: blocks };
}
