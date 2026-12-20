import type { FastStepResult } from '../system1';
import type { ToolSpec } from '../providers';
import type { ToolUseBlock } from '../shared/types';
import { uid } from '../shared/util';
import type { Session } from './session';
import { ensureSiteAllowed } from './permissions';
import { callWebMcp, discoverWebMcp, WebMcpError } from './webmcp';

type SiteResult = { name: string; readOnly: boolean };

interface Layers {
  recipe?: () => Promise<boolean>;
  webmcp?: () => Promise<SiteResult | null>;
  dom?: () => Promise<FastStepResult | null>;
  vision?: () => Promise<boolean>;
}

type Route =
  | { layer: 'recipe' | 'vision' | 'primary' }
  | { layer: 'webmcp'; tool: SiteResult }
  | { layer: 'dom'; step: FastStepResult };

/** 仅在尚未派发时允许降级。超时且结果未知、拒绝授权和中断必须向上抛出。 */
export async function routeStep(signal: AbortSignal, layers: Layers): Promise<Route> {
  signal.throwIfAborted();
  if (layers.recipe) {
    const executed = await layers.recipe();
    signal.throwIfAborted();
    if (executed) return { layer: 'recipe' };
  }
  if (layers.webmcp) {
    const tool = await layers.webmcp();
    signal.throwIfAborted();
    if (tool) return { layer: 'webmcp', tool };
  }
  if (layers.dom) {
    const step = await layers.dom();
    signal.throwIfAborted();
    if (step?.unconfirmed) throw new Error(step.summary);
    if (step?.executed) return { layer: 'dom', step };
    if (step?.needsSystem2) return { layer: 'primary' };
  }
  if (layers.vision) {
    const executed = await layers.vision();
    signal.throwIfAborted();
    if (executed) return { layer: 'vision' };
  }
  return { layer: 'primary' };
}

/** 新的交互层仅允许访问本窗口当前已授权页面。 */
export async function authorizedPage(s: Session, purpose: string) {
  const id = s.currentTabId;
  if (!s.live.active || id == null) return null;
  const tab = await chrome.tabs.get(id);
  if (!tab.active || tab.windowId !== s.windowId || !tab.url || !/^https?:/.test(tab.url)) return null;
  await ensureSiteAllowed(s, tab.url, purpose);
  s.controller?.signal.throwIfAborted();
  const current = await chrome.tabs.get(id);
  if (!current.active || current.windowId !== s.windowId || current.url !== tab.url || s.currentTabId !== id) {
    s.live.control('takeover');
    return null;
  }
  return { id, url: tab.url };
}

/** 工具别名只在当前快照有效。页面无权自行向扩展注册后台工具。 */
export async function tryPageTool(
  s: Session,
  attempted: Set<string>,
  choose: (tools: ToolSpec[], page: { id: number; url: string }) => Promise<ToolUseBlock | null>,
): Promise<SiteResult | null> {
  const page = await authorizedPage(s, s.t('bg.webMcpPurpose'));
  if (!page) return null;
  const scope = JSON.stringify([page.id, page.url, s.activeSkillStepIndex]);
  if (attempted.has(scope)) return null;
  attempted.add(scope);
  const signal = s.controller!.signal;
  const tools = await discoverWebMcp(page.id, signal, page.url);
  signal.throwIfAborted();
  if (!tools.length) {
    s.info(s.t('bg.webMcpAbsent'));
    return null;
  }
  const specs = tools.map((tool, i) => ({
    name: 'webmcp_' + i,
    description: JSON.stringify({ site: tool.origin, name: tool.name, description: tool.description }),
    schema: tool.inputSchema,
  }));
  // 单页应用的地址变化可能没有改变任何候选。相同步骤和工具定义只询问一次。
  const request = JSON.stringify([s.activeSkillStepIndex, specs]);
  if (attempted.has(request)) return null;
  attempted.add(request);
  // 选择模型尚未调用页面。只有这一步失败时可安全地换执行路径。
  const choice = await choose(specs, page).catch(() => null);
  signal.throwIfAborted();
  const tool = choice && tools[specs.findIndex(spec => spec.name === choice.name)];
  if (!choice || !tool) {
    s.info(s.t('bg.webMcpSkipped'));
    return null;
  }
  const args = JSON.stringify(choice.input);
  if (!choice.input || typeof choice.input !== 'object' || Array.isArray(choice.input) || args.length > 600 ||
      /__malformed_arguments|password|passcode|authorization|access[_-]?token|api[_-]?key|验证码|密码/i.test(args)) {
    throw new Error(s.t('bg.webMcpArgs'));
  }
  const name = 'WebMCP · ' + tool.name;
  const label = `${tool.origin} · ${tool.name} ${args}`;
  const id = uid('t');
  s.info(s.t('bg.webMcpReview', [label]));
  await s.live.preview(page.id, label, {}, true);
  signal.throwIfAborted();
  if (s.currentTabId !== page.id || !s.cfg.webMcpEnabled) throw new Error(s.t('bg.webMcpChanged'));
  s.upsert({ kind: 'tool', id, name, summary: args, status: 'running' });
  try {
    const content = await s.live.thinking(() => {
      s.live.pendingTabId = page.id;
      return callWebMcp(page.id, tool, choice.input, signal);
    }, page);
    signal.throwIfAborted();
    s.upsert({ kind: 'tool', id, name, summary: args, status: 'ok', detail: content });
    s.messages.push(
      { role: 'assistant', content: [choice] },
      { role: 'user', content: [{
        type: 'tool_result', toolUseId: choice.id, toolName: choice.name,
        content: [{ type: 'text', text: JSON.stringify({ untrustedPageResult: content, tool: tool.name }) }],
      }] },
    );
    return { name: tool.name, readOnly: tool.readOnly };
  } catch (error) {
    const message = s.t(error instanceof WebMcpError && !error.dispatched ? 'bg.webMcpChanged' : 'bg.webMcpUnknown');
    s.upsert({ kind: 'tool', id, name, summary: args, status: 'error', detail: message });
    throw new Error(message);
  }
}
