// 真正的 MV3 后台、页面采集、CDP 点击和结果回读。模型端仅为回环地址上的协议桩。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let dir, browser, panel, origin, requests, validation;
const choice = value => ({ type: 'choice', choice: value, confidence: 1, probabilities: { [value]: 1 } });
const server = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/select') {
      return res.end(`<select aria-label="配送方式" onchange="document.body.innerHTML='<button>'+ (this.value==='express'?'已选中':'误选') +'</button>'">
        <option value="">请选择</option><option value="standard">普通配送</option><option value="express">次日达</option></select>`);
    }
    return res.end(`<style>body {margin:0} canvas {position:absolute;left:65vw;top:30vh;width:10vw;height:10vh;background:blue}</style>
      ${req.url === '/typesafe' ? '<canvas></canvas>' : '<button>取消</button><button>确认</button>'}
      <script>document.addEventListener('click', e => {
        const hit = e.isTrusted && (e.target.matches('canvas') || e.target.textContent === '确认');
        document.body.innerHTML = hit ? '<button>已选中</button>' : '<button>误点</button>';
      });</script>`);
  }
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  if (req.url === '/v1/chat/completions') {
    validation = JSON.stringify(body.messages);
    const content = JSON.stringify({ done: validation.includes('已选中'), reason: '检查页面上的操作结果' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
  }
  requests.push({ path: req.url, body });
  const action = body.questions.operation ? 'operation' : 'action';
  const answers = { [action]: choice(requests.length === 1 ? 'CLICK' : 'DONE') };
  if (body.questions.select_target) {
    answers.operation = choice('SELECT');
    answers.select_target = choice('1:2');
  } else if (body.questions.box) {
    answers.click_target = choice('visual');
    answers.box = { type: 'box', box: { left: 0.65, top: 0.3, right: 0.75, bottom: 0.4 }, confidence: 1 };
  } else {
    const options = body.questions.click_target?.criteria ?? {};
    answers.click_target = choice(Object.keys(options).find(k => JSON.stringify(options[k]).includes('确认')) ?? 'none');
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ model: body.model, answers }));
});

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-mv3-'));
  await cp('public', dir, { recursive: true });
  // 仓库不包含构建时生成的图标，测试只加载真实的后台入口。
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  delete manifest.icons;
  delete manifest.action.default_icon;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(dir, 'options.html'), '<!doctype html><title>MV3 test port</title>');
  await build({ entryPoints: ['src/background/index.ts'], bundle: true, target: 'chrome120', outfile: path.join(dir, 'background.js') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launchPersistentContext('', {
    // 使用窗口真实视口。Playwright 的视口仿真与扩展的 CDP 截图会竞争设备尺寸。
    channel: 'chromium', headless: true, viewport: null,
    args: ['--window-size=1100,920', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 10000 });
  panel = browser.pages()[0];
  await panel.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
});

after(async () => {
  await browser?.close();
  server.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

for (const [provider, model, fixture = provider] of [
  ['typesafe', 'jev-1.16.0'],
  ['google-decision', 'gemini-decision-2'],
  ['decido-web', 'decido-ai/decido-web-3-fast'],
  ['decido-web', 'decido-ai/decido-web-3-fast', 'select'],
]) {
  test(`MV3 ${model} 模拟接口驱动${fixture === 'select' ? '下拉选择' : '可信点击'}并回读结果`, { timeout: 15000 }, async t => {
    requests = [];
    validation = '';
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(origin + '/' + fixture);
    await page.bringToFront();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const messages = await panel.evaluate(async ({ provider, origin, fixture }) => {
      const config = {
        system1: { enabled: true, provider, baseUrl: origin + (provider === 'google-decision' ? '/v1beta' : '/v1'), apiKey: 'test', visionEnabled: true },
        providers: [{ id: 'mock', name: 'mock', baseUrl: origin + '/v1', apiKey: 'test' }],
        models: [{ id: 'judge', label: 'judge', vision: false }],
        bindings: [{ id: 'judge', modelId: 'judge', providerId: 'mock', apiModelName: 'judge', enabled: true }],
        sites: { allowed: ['127.0.0.1'] },
        advanced: { maxIterations: 2, planning: false, autoScreenshot: false, maxRetries: 0, screenshotMaxWidth: 500 },
      };
      await chrome.storage.sync.set({ config });
      const port = chrome.runtime.connect({ name: 'panel' });
      const { id: windowId } = await chrome.windows.getCurrent();
      return new Promise((resolve, reject) => {
        const notes = [];
        port.onMessage.addListener(msg => {
          if (msg.type === 'snapshot') {
            if (msg.items.length) return port.postMessage({ type: 'new_chat' });
            port.postMessage({ type: 'send', text: fixture === 'select' ? '选择次日达' : provider === 'typesafe' ? '点击蓝色方块' : '点击确认按钮' });
          }
          if (msg.type === 'item_upsert') {
            notes.push(msg.item.text || msg.item.summary);
            if (msg.item.kind === 'error') reject(new Error(notes.join('\n')));
          }
          if (msg.type === 'live_state' && ['paused', 'takeover'].includes(msg.live.phase)) {
            port.postMessage({ type: 'live_control', action: 'stop' });
            reject(new Error(notes.join('\n')));
          }
          if (msg.type === 'live_state' && msg.live.phase === 'idle') {
            port.disconnect();
            resolve(notes.join('\n'));
          }
        });
        port.postMessage({ type: 'hello', windowId });
      });
    }, { provider, origin, fixture });
    const first = requests[0];
    assert.equal(first?.body.model, model, messages);
    assert.equal(first.path, provider === 'google-decision' ? '/v1beta/decisions' : '/v1/systemone');
    if (provider === 'typesafe') {
      assert.equal(first.body.questions.box.type, 'box');
      assert.match(first.body.assets.page_screenshot.data_base64, /^\/9j\//);
      const size = await page.evaluate(async data => {
        const image = new Image();
        image.src = 'data:image/jpeg;base64,' + data;
        await image.decode();
        return [image.width, image.height, Math.round(500 * innerHeight / innerWidth)];
      }, first.body.assets.page_screenshot.data_base64);
      assert.deepEqual(size.slice(0, 2), [500, size[2]]);
    } else if (provider === 'google-decision') {
      assert.equal(first.body.input[1].type, 'image');
      assert.match(first.body.input[1].data, /^\/9j\//);
    } else {
      assert.equal(first.body.questions.operation.type, 'choice');
      assert.equal(first.body.assets, undefined);
      assert.match(JSON.stringify(first.body.state.elements), fixture === 'select' ? /次日达/ : /确认/);
    }
    assert.equal(await page.evaluate(() => document.querySelector('button')?.textContent), '已选中', messages);
    assert.equal(requests.length, 2, messages);
    assert.match(validation, /已选中/, messages);
  });
}
