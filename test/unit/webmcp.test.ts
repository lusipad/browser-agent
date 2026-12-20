import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { callWebMcp, discoverWebMcp, WebMcpError } from '../../src/background/webmcp';

// Chrome 159+ 的对象接口。真实浏览器测试另行覆盖原生注册与隔离世界。
function fixture(t: TestContext) {
  const url = 'https://shop.test/orders';
  const frame = { url, active: true, documentId: 'doc-1', frameId: 0 };
  const window = {};
  const tool = {
    name: 'lookup', description: 'Order lookup', source: window, origin: new URL(url).origin,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {
      ids: { type: 'array', items: { type: 'integer' } },
      detail: { type: 'boolean' }, format: { type: 'string', enum: ['short', 'long'] },
    }, required: ['ids'] },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
  };
  const executeTool = t.mock.fn(async (_tool: unknown, _args: unknown, _options: unknown) => ({ count: 1 }));
  const context = Object.assign(new EventTarget(), { executeTool, getTools: async (): Promise<unknown[]> => [tool] });
  const document = { modelContext: context as typeof context | undefined };
  const globals = globalThis as any;
  for (const [key, value] of Object.entries({ document, window, top: window, location: new URL(url) })) {
    const previous = Object.getOwnPropertyDescriptor(globals, key);
    Object.defineProperty(globals, key, { value, configurable: true });
    t.after(() => { if (previous) Object.defineProperty(globals, key, previous); else delete globals[key]; });
  }
  const nav = chrome.webNavigation;
  globals.chrome.webNavigation = { getFrame: async () => frame };
  t.after(() => { globals.chrome.webNavigation = nav; });
  t.mock.method(chrome.tabs, 'get', async () => frame);
  const inject = t.mock.method(chrome.scripting, 'executeScript', async ({ target, func, args }) => {
    assert.deepEqual(target, target.documentIds ? { tabId: 7, documentIds: ['doc-1'] } : { tabId: 7, frameIds: [0] });
    return [{ ...frame, result: await func(...args) }];
  });
  return { context, document, executeTool, tool, inject };
}

test('WebMCP 缺失或浏览器只返回不安全的工具时不暴露候选', async t => {
  const { document, tool, context, inject } = fixture(t);
  assert.deepEqual(await discoverWebMcp(7, undefined, 'https://other.test/'), []);
  assert.equal(inject.mock.callCount(), 0);
  document.modelContext = undefined;
  assert.deepEqual(await discoverWebMcp(7), []);
  document.modelContext = context;
  context.getTools = async () => [
    { ...tool, annotations: { debugging: true } }, { ...tool, origin: 'https://other.test' },
    { ...tool, source: {} }, { ...tool, name: 'unsafe\ntool' }, { ...tool, inputSchema: 'not json' },
    { ...tool, description: 'x'.repeat(1025) }, { ...tool, inputSchema: { description: 'x'.repeat(9000) } },
  ];
  assert.deepEqual(await discoverWebMcp(7), []);
});

test('WebMCP 新协议以原生对象派发，仅接受匹配 schema 的参数和结果', async t => {
  const { executeTool, tool } = fixture(t);
  const [known] = await discoverWebMcp(7);
  const args = { ids: [1], format: 'short', detail: true };
  for (const invalid of [{ ids: ['1'] }, { ids: [0.5] }, { ...args, detail: 'yes' }, { ...args, format: 'text' }]) {
    await assert.rejects(callWebMcp(7, known, invalid), e => e instanceof WebMcpError && !e.dispatched);
  }
  assert.equal(executeTool.mock.callCount(), 0);
  assert.equal(await callWebMcp(7, known, args), '{"count":1}');
  assert.equal(executeTool.mock.calls[0].arguments[0], tool);
  assert.deepEqual(executeTool.mock.calls[0].arguments[1], args);
  executeTool.mock.mockImplementation(async () => ({ count: 0.5 }));
  await assert.rejects(callWebMcp(7, known, args), e => e instanceof WebMcpError && e.dispatched);
  assert.equal(executeTool.mock.callCount(), 2);
});

test('WebMCP 信号中止传到页面控制器，已发和未发状态分开', async t => {
  const { executeTool } = fixture(t);
  const [known] = await discoverWebMcp(7);
  await assert.rejects(callWebMcp(7, known, { ids: [] }, AbortSignal.abort()), { dispatched: false });
  assert.equal(executeTool.mock.callCount(), 0);
  const started = Promise.withResolvers<AbortSignal>();
  executeTool.mock.mockImplementation(async (_tool, _args, options: any) => {
    started.resolve(options.signal);
    await new Promise(resolve => options.signal.addEventListener('abort', resolve));
    return { count: 1 };
  });
  const controller = new AbortController();
  const result = callWebMcp(7, known, { ids: [1] }, controller.signal);
  const pageSignal = await started.promise;
  controller.abort();
  await assert.rejects(result, { dispatched: true });
  assert.equal(pageSignal.aborted, true);
  assert.equal(executeTool.mock.callCount(), 1);
});

test('同文档的工具被卸载重注册，即使同名同 schema 也必须重新选择', async t => {
  const { executeTool, context } = fixture(t);
  const [known] = await discoverWebMcp(7);
  context.dispatchEvent(new Event('toolchange'));
  await assert.rejects(callWebMcp(7, known, { ids: [1] }), { dispatched: false });
  assert.equal(executeTool.mock.callCount(), 0);
});

test('WebMCP 调用超时后释放任务，即使旧版页面不支持中止', async t => {
  const { executeTool } = fixture(t);
  const [known] = await discoverWebMcp(7);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<{ count: number }>();
  executeTool.mock.mockImplementation(async () => { started.resolve(); return late.promise; });
  const call = callWebMcp(7, known, { ids: [1] });
  await started.promise;
  const rejection = assert.rejects(call, { dispatched: true });
  t.mock.timers.tick(10000);
  await rejection;
  assert.equal((window as any).__baWebMcp.jobs.size, 0);
  late.resolve({ count: 1 });
  assert.equal(executeTool.mock.callCount(), 1);
});
