type Schema = Record<string, unknown>;

export interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Schema;
  outputSchema?: Schema;
  readOnly: boolean;
  origin: string;
  url: string;
  documentId: string;
  signature: string;
}

/** true 包括已调用但页面导航、超时等无法确定结果的情况，调用方不得自动重试。 */
export class WebMcpError extends Error {
  constructor(message: string, readonly dispatched: boolean) {
    super(message);
  }
}

type Call = { id: string; signature: string; args: Schema; deadline: number };
type Reply = { tools: Omit<WebMcpTool, 'documentId'>[] } | { dispatched: boolean; data?: string };

// 由 scripting 序列化到隔离世界，不能依赖外部函数或把页面提供的代码注入主世界。
async function pageTools(url: string, call: Call | null): Promise<Reply> {
  const context = (document as any).modelContext ?? (navigator as any).modelContext;
  const none: Reply = call ? { dispatched: false } : { tools: [] };
  if (window !== top || document.hidden || location.href !== url || !context?.getTools || !context.executeTool) return none;
  const g = window as any;
  if (!g.__baWebMcp) {
    g.__baWebMcp = { jobs: new Map(), revision: 0 };
    context.addEventListener?.('toolchange', () => g.__baWebMcp.revision++);
  }
  const jobs: Map<string, AbortController> = g.__baWebMcp.jobs;
  const controller = new AbortController();
  if (call) jobs.set(call.id, controller);
  let dispatched = false;
  try {
    const registered = await context.getTools();
    if (document.hidden || location.href !== url || controller.signal.aborted || !Array.isArray(registered)) return none;
    const tools: Omit<WebMcpTool, 'documentId'>[] = [];
    for (const item of registered.slice(0, 100)) {
      const { name, description, origin, annotations } = item;
      if (origin !== location.origin || (item.source ?? item.window) !== window || annotations?.debugging) continue;
      if (typeof name !== 'string' || !/^[\p{L}\p{N}_.-]{1,64}$/u.test(name) ||
          typeof description !== 'string' || !description.trim() || description.length > 1024) continue;
      const legacy = typeof item.inputSchema === 'string';
      let inputSchema;
      try { inputSchema = legacy ? JSON.parse(item.inputSchema) : item.inputSchema; } catch { continue; }
      inputSchema ??= { type: 'object', properties: {} };
      if (typeof inputSchema !== 'object' || Array.isArray(inputSchema) ||
          (inputSchema.type && inputSchema.type !== 'object')) continue;
      const outputSchema = item.outputSchema ?? undefined;
      const signature = JSON.stringify([g.__baWebMcp.revision, name, description, inputSchema, outputSchema, annotations]);
      if (signature.length > 8192) continue;
      if (call) {
        if (signature !== call.signature) continue;
        if (Date.now() >= call.deadline) return none;
        // Chrome 149–154 使用 JSON 字符串，新接口直接接收对象。调用后绝不试第二种格式。
        dispatched = true;
        const result = await context.executeTool(item, legacy ? JSON.stringify(call.args) : call.args, { signal: controller.signal });
        const data = typeof result === 'string' ? result : JSON.stringify(result);
        if (result == null || !data || data.length > 16384) return { dispatched };
        return { dispatched, data };
      }
      const readOnly = annotations?.readOnlyHint === true && !annotations.consequentialHint;
      tools.push({ name, description, inputSchema, outputSchema, readOnly, origin, url, signature });
      if (tools.length === 16) break;
    }
    return call ? none : { tools };
  } catch {
    return { dispatched };
  } finally {
    if (call) jobs.delete(call.id);
  }
}

// 仅支持参数的基本 JSON 类型与嵌套对象、数组、必填项、枚举和常量。
function matches(value: unknown, schema: any, input: boolean, depth = 0): boolean {
  if (depth > 8 || !schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  if (schema.enum && (!Array.isArray(schema.enum) || !schema.enum.includes(value))) return false;
  if ('const' in schema && value !== schema.const) return false;
  switch (schema.type ?? 'object') {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const properties = schema.properties ?? {};
      if (schema.required && (!Array.isArray(schema.required) || schema.required.some((k: string) => !Object.hasOwn(value, k)))) return false;
      return Object.entries(value).every(([key, v]) =>
        Object.hasOwn(properties, key) ? matches(v, properties[key], input, depth + 1)
          : !input && schema.additionalProperties !== false);
    }
    case 'array': return Array.isArray(value) && value.every(v => matches(v, schema.items, input, depth + 1));
    case 'integer': return Number.isSafeInteger(value);
    case 'number': return Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'null': return value === null;
    default: return false;
  }
}

async function inject(tabId: number, url: string, signal?: AbortSignal, tool?: WebMcpTool, args: Schema = {}) {
  if (signal?.aborted) throw new WebMcpError('WebMCP cancelled', false);
  const target = tool ? { tabId, documentIds: [tool.documentId] } : { tabId, frameIds: [0] };
  const timeout = tool ? 10000 : 1500;
  const call = tool ? { signature: tool.signature, args, id: crypto.randomUUID(), deadline: Date.now() + timeout } : null;
  let cancel: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => {
      if (call) {
        void chrome.scripting.executeScript({
          target,
          func: (id: string) => {
            const jobs = (window as any).__baWebMcp?.jobs;
            jobs?.get(id)?.abort();
            jobs?.delete(id);
          },
          args: [call.id],
        }).catch(() => {});
      }
      reject(new WebMcpError('WebMCP timed out or was cancelled', !!call));
    };
    timer = setTimeout(cancel, timeout);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  try {
    const [frame] = await Promise.race([
      chrome.scripting.executeScript({ target, func: pageTools, args: [url, call] }), cancelled,
    ]);
    return frame;
  } finally {
    clearTimeout(timer!);
    signal?.removeEventListener('abort', cancel!);
  }
}

export async function discoverWebMcp(tabId: number, signal?: AbortSignal, approvedUrl?: string): Promise<WebMcpTool[]> {
  try {
    const { url, active } = await chrome.tabs.get(tabId);
    if (!active || !url || !/^https?:/.test(url) || (approvedUrl && approvedUrl !== url)) return [];
    const frame = await inject(tabId, url, signal);
    if (frame?.frameId !== 0 || !frame.documentId || !frame.result || !('tools' in frame.result)) return [];
    return frame.result.tools.map(tool => ({ ...tool, documentId: frame.documentId }));
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export async function callWebMcp(tabId: number, tool: WebMcpTool, args: Schema, signal?: AbortSignal): Promise<string> {
  if (!matches(args, tool.inputSchema, true) || JSON.stringify(args).length > 8192) {
    throw new WebMcpError('Invalid WebMCP arguments', false);
  }
  const [tab, current] = await Promise.all([
    chrome.tabs.get(tabId).catch(() => null),
    chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null),
  ]);
  if (!tab?.active || tab.url !== tool.url || current?.documentId !== tool.documentId || current.url !== tool.url) {
    throw new WebMcpError('WebMCP document changed', false);
  }
  try {
    const { result } = await inject(tabId, tool.url, signal, tool, args);
    if (result && 'dispatched' in result) {
      if (!result.dispatched) throw new WebMcpError('WebMCP tool changed', false);
      if (result.data && (!tool.outputSchema || matches(JSON.parse(result.data), tool.outputSchema, false))) return result.data;
    }
  } catch (error) {
    if (error instanceof WebMcpError) throw error;
  }
  throw new WebMcpError('WebMCP result unconfirmed. Do not retry.', true);
}
