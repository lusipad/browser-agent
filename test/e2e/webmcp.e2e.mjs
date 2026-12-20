import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let dir, browser, worker, page, tabId;
const url = 'https://shop.test/orders';

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-webmcp-'));
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, version: '1.0', name: 'WebMCP adapter test',
    permissions: ['scripting', 'tabs', 'webNavigation'], host_permissions: ['https://shop.test/*'],
    background: { service_worker: 'worker.js' },
  }));
  await build({
    stdin: { contents: `import { discoverWebMcp, callWebMcp } from './src/background/webmcp';
      Object.assign(self, { discoverWebMcp, callWebMcp });`, resolveDir: process.cwd() },
    bundle: true, target: 'chrome120', outfile: path.join(dir, 'worker.js'),
  });
  browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, offline: true,
    args: ['--enable-blink-features=WebMCP,WebMCPTesting', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  page = await browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>Orders</main>' }));
  await page.goto(url);
  tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, url);
});

after(async () => {
  await browser?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function register() {
  await page.reload();
  await page.evaluate(async () => {
    window.calls = [];
    const context = document.modelContext ?? navigator.modelContext;
    window.registration = new AbortController();
    window.addTool = description => context.registerTool({
      name: 'lookup', description, annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      execute: ({ code }) => {
        calls.push(code);
        if (code === 'fail') throw new Error('page failed');
        if (code === 'delay') return new Promise(resolve => { window.finish = resolve; });
        return { status: 'found', code };
      },
    }, { signal: registration.signal });
    await addTool('Look up an order');
  });
  const tools = await worker.evaluate(id => self.discoverWebMcp(id), tabId);
  assert.equal(tools.length, 1);
  return tools[0];
}

const invoke = (tool, args) => worker.evaluate(async ({ id, tool, args }) => {
  try { return { data: await self.callWebMcp(id, tool, args) }; }
  catch (error) { return { dispatched: error.dispatched }; }
}, { id: tabId, tool, args });

test('真实 MV3 发现顶层 WebMCP 工具，只执行一次并返回结构化结果', async () => {
  const tool = await register();
  assert.equal(tool.name, 'lookup');
  assert.equal(tool.readOnly, true);
  assert.equal(tool.inputSchema.properties.code.type, 'string');
  assert.equal(tool.url, url);
  assert.ok(tool.documentId);
  const result = await invoke(tool, { code: 'A102' });
  assert.deepEqual(JSON.parse(result.data), { status: 'found', code: 'A102' });
  assert.deepEqual(await page.evaluate(() => calls), ['A102']);
});

test('同源 iframe 注册的工具不计入顶层清单', async () => {
  await register();
  await page.evaluate(async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const child = frame.contentWindow;
    await (child.document.modelContext ?? child.navigator.modelContext).registerTool({
      name: 'in_child', description: 'Not a top-level tool', execute: () => 'not expected',
    });
  });
  assert.deepEqual((await worker.evaluate(id => self.discoverWebMcp(id), tabId)).map(t => t.name), ['lookup']);
});

test('工具参数无效或注册内容改变时拒绝派发', async () => {
  const tool = await register();
  for (const args of [{}, { code: 42 }, { code: 'ok', extra: true }]) {
    assert.deepEqual(await invoke(tool, args), { dispatched: false });
  }
  await page.evaluate(async () => { registration.abort(); await addTool('A different tool'); });
  assert.deepEqual(await invoke(tool, { code: 'stop' }), { dispatched: false });
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test('同一 URL 重载后旧确认不能复用', async () => {
  const tool = await register();
  const fresh = await register();
  assert.notEqual(fresh.documentId, tool.documentId);
  assert.deepEqual(await invoke(tool, { code: 'stop' }), { dispatched: false });
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test('切换到其他标签后不再发现或调用后台标签的网页工具', async () => {
  const tool = await register();
  const other = await browser.newPage();
  try {
    await other.bringToFront();
    assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).active, tabId), false);
    assert.deepEqual(await invoke(tool, { code: 'A102' }), { dispatched: false });
    assert.deepEqual(await worker.evaluate(id => self.discoverWebMcp(id), tabId), []);
    assert.deepEqual(await page.evaluate(() => calls), []);
  } finally {
    await other.close();
    await page.bringToFront();
  }
});

test('同一文档中重新注册完全相同的描述也会废弃旧快照', async () => {
  const tool = await register();
  await page.evaluate(async () => {
    const context = document.modelContext ?? navigator.modelContext;
    const changed = new Promise(resolve => context.addEventListener('toolchange', resolve, { once: true }));
    registration.abort();
    window.registration = new AbortController();
    await addTool('Look up an order');
    await changed;
  });
  assert.deepEqual(await invoke(tool, { code: 'stop' }), { dispatched: false });
  assert.deepEqual(await page.evaluate(() => calls), []);
});

test('工具派发后出错返回状态不明，不能重试', async () => {
  const tool = await register();
  assert.deepEqual(await invoke(tool, { code: 'fail' }), { dispatched: true });
  assert.deepEqual(await page.evaluate(() => calls), ['fail']);
});

test('接管立即停止等待，晚到结果不得触发重复调用', { timeout: 6000 }, async () => {
  const tool = await register();
  const result = worker.evaluate(async ({ id, tool }) => {
    self.controller = new AbortController();
    try { return await self.callWebMcp(id, tool, { code: 'delay' }, self.controller.signal); }
    catch (error) { return { dispatched: error.dispatched }; }
  }, { id: tabId, tool });
  await page.waitForFunction(() => !!window.finish, null, { timeout: 3000 });
  await worker.evaluate(() => self.controller.abort());
  assert.deepEqual(await result, { dispatched: true });
  await page.evaluate(() => window.finish({ ok: true }));
  assert.deepEqual(await page.evaluate(() => calls), ['delay']);
});
