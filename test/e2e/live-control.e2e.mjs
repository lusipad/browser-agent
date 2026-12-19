// 用真实 MV3 后台和本地决策服务验证控制消息，最终以页面收到的点击为准。
import { test, before, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let dir, browser, panel, page, origin, pending;
const requests = [];
const server = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(`<!doctype html><style>main { margin: 200px }</style>
      <main><button id="red">红色</button><button id="blue">蓝色</button>
        <button id="manual">自己操作</button><output></output></main>
      <script>window.clicks = [];
        document.querySelector('main').onclick = e => clicks.push([e.target.id, e.isTrusted]);
      </script>`);
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { state, questions } = JSON.parse(raw);
  requests.push(state);
  const color = /改选蓝色|页面已更新/.test(state) ? '蓝色' : '红色';
  const options = questions.click_target.criteria;
  const ref = Object.keys(options).find(k => options[k].includes(color));
  if (pending && requests.length === 1) {
    pending.started.resolve();
    await pending.reply.promise;
  }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ answers: {
    action: { choice: 'CLICK', confidence: 1 },
    click_target: { choice: questions.box ? 'visual' : ref, confidence: 1 },
    ...(questions.box ? { box: { box: { left: 0.4, right: 0.6, top: 0.4, bottom: 0.6 }, confidence: 1 } } : {}),
  } }));
});

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-live-'));
  await cp('public', dir, { recursive: true });
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  delete manifest.icons;
  delete manifest.action.default_icon;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(dir, 'options.html'), '<!doctype html><title>控制面板</title>');
  await build({ entryPoints: ['src/background/index.ts'], bundle: true, target: 'chrome120', outfile: path.join(dir, 'background.js') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, viewport: null,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  panel = await browser.newPage();
  await panel.goto(new URL('/options.html', worker.url()).href);
  await panel.waitForFunction(async () => !!(await chrome.storage.sync.get('config')).config, null, { timeout: 5000 });
  await panel.evaluate(async () => {
    const port = window.port = chrome.runtime.connect({ name: 'panel' });
    port.onMessage.addListener(msg => {
      if (msg.type === 'snapshot' || msg.type === 'live_state') window.live = msg.live;
      if (msg.type === 'item_upsert') window.statusText = msg.item.text || msg.item.summary;
    });
    const { id: windowId } = await chrome.windows.getCurrent();
    window.snapshot = () => new Promise(resolve => {
      function receive(msg) {
        if (msg.type !== 'snapshot') return;
        port.onMessage.removeListener(receive);
        resolve(msg.live);
      }
      port.onMessage.addListener(receive);
      port.postMessage({ type: 'hello', windowId });
    });
    await window.snapshot();
  });
  page = await browser.newPage();
});

after(async () => {
  await browser?.close();
  server.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const send = msg => panel.evaluate(msg => window.port.postMessage(msg), msg);
const control = (action, previewId) => send({ type: 'live_control', action, previewId });
const clicks = () => page.evaluate(() => window.clicks);
async function phase(expected, previous) {
  try {
    await panel.waitForFunction(([expected, previous]) =>
      window.live?.phase === expected && (!previous || window.live.previewId !== previous),
      [expected, previous], { timeout: 3500 });
  } catch {
    const state = await panel.evaluate(() => [window.live, window.statusText]);
    assert.fail(`期望 ${expected}，实际 ${JSON.stringify(state)}，请求 ${requests.length}，页面点击 ${JSON.stringify(await clicks())}`);
  }
  if (expected === 'preview' || expected === 'guiding') {
    await page.locator('#__ba_live_controls').waitFor({ state: 'attached', timeout: 1500 });
  }
  return panel.evaluate(() => window.live.previewId);
}

async function start(mode = 'confirm', visual = false) {
  requests.length = 0;
  await page.goto(origin);
  await page.bringToFront();
  if (visual) await page.evaluate(() => {
    document.querySelector('main').innerHTML = '<canvas id="board" style="position:fixed;inset:0;width:100%;height:100%;background:red"></canvas>';
  });
  await panel.evaluate(({ origin, visual }) => chrome.storage.sync.set({ config: {
    system1: { enabled: true, provider: 'typesafe', baseUrl: origin + '/v1', apiKey: 'test', visionEnabled: visual },
    sites: { allowed: ['127.0.0.1'] },
    advanced: { maxIterations: 1, planning: false, autoScreenshot: false },
  } }), { origin, visual });
  await send({ type: 'live_mode', mode });
  await send({ type: 'send', text: '点击红色按钮' });
}

afterEach(async () => {
  pending?.reply.resolve();
  pending = undefined;
  if (await panel?.evaluate(() => window.live && window.live.phase !== 'idle')) {
    await control('stop');
    await phase('idle');
  }
});

test('逐步确认前不点击，重复确认只执行一次', async () => {
  await start();
  const id = await phase('preview');
  assert.ok(id);
  assert.deepEqual(await clicks(), []);
  await control('confirm', id);
  await control('confirm', id);
  await phase('idle');
  assert.deepEqual(await clicks(), [['red', true]]);
});

for (const action of ['confirm', 'pause', 'stop']) {
  test(`页内控制栏 ${action} 响应真实鼠标操作`, async () => {
    await start();
    await phase('preview');
    // 仅用隔离世界读取 closed shadow 中的按钮位置，实际输入通过浏览器发送。
    const [x, y] = await panel.evaluate(async action => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const [response] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: action => {
          const root = chrome.dom.openOrClosedShadowRoot(document.querySelector('#__ba_live_controls'));
          const r = root.querySelector(`button[data-action=${action}]`).getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2];
        },
        args: [action],
      });
      return response.result;
    }, action);
    await page.mouse.click(x, y);
    await phase(action === 'pause' ? 'paused' : 'idle');
    assert.deepEqual(await clicks(), action === 'confirm' ? [['red', true]] : []);
    await page.locator('#__ba_live_controls').waitFor({ state: 'detached', timeout: 1500 });
  });
}

test('执行中改口使旧预览失效，后续只确认新目标', async () => {
  await start();
  const old = await phase('preview');
  await send({ type: 'steer', text: '改选蓝色' });
  const current = await phase('preview', old);
  assert.ok(current && current !== old);
  assert.match(requests.at(-1), /改选蓝色/);
  await control('confirm', old);
  const live = await panel.evaluate(() => window.snapshot());
  assert.equal(live.phase, 'preview');
  assert.equal(live.previewId, current);
  await control('confirm', current);
  await phase('idle');
  assert.deepEqual(await clicks(), [['blue', true]]);
});

test('暂停后恢复重新读取页面，不按旧预览点击', async () => {
  await start();
  const old = await phase('preview');
  await control('pause');
  await phase('paused');
  await page.locator('output').evaluate(el => { el.value = '页面已更新'; });
  await control('resume');
  const current = await phase('preview', old);
  assert.deepEqual(await clicks(), []);
  assert.equal(requests.length, 2);
  assert.match(requests[1], /页面已更新/);
  await control('confirm', current);
  await phase('idle');
  assert.deepEqual(await clicks(), [['blue', true]]);
});

test('预览期间原节点被同名按钮替换，确认后自动暂停', async () => {
  await start();
  const id = await phase('preview');
  await page.locator('#red').evaluate(el => el.replaceWith(el.cloneNode(true)));
  await control('confirm', id);
  await phase('paused');
  assert.deepEqual(await clicks(), []);
});

test('确认期间画布内容变化，即使节点和坐标相同也不得点击', async () => {
  await start('confirm', true);
  const id = await phase('preview');
  await page.locator('canvas').evaluate(el => { el.style.background = 'blue'; });
  await control('confirm', id);
  await phase('paused');
  assert.deepEqual(await clicks(), []);
});

for (const entry of ['侧边栏接管', 'Esc', '手动点击', '切换标签']) {
  test(entry + '会撤销待确认的点击，停止后不得再执行', async () => {
    await start();
    const id = await phase('preview');
    if (entry === 'Esc') await page.keyboard.press('Escape');
    else if (entry === '手动点击') await page.click('#manual');
    else if (entry === '切换标签') await panel.bringToFront();
    else await control('takeover');
    await phase('takeover');
    await control('confirm', id);
    await control('stop');
    await phase('idle');
    assert.deepEqual(await clicks(), entry === '手动点击' ? [['manual', true]] : []);
    assert.equal(requests.length, 1);
  });
}

test('只引导时不得代替用户点击，手动操作后交还控制', async () => {
  await start('guide');
  const id = await phase('guiding');
  await control('confirm', id);
  await page.click('#manual');
  await phase('takeover');
  assert.deepEqual(await clicks(), [['manual', true]]);
});

test('不等待慢模型即可停止，迟到的回复不能产生点击', { timeout: 10000 }, async () => {
  pending = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  await start('auto');
  await pending.started.promise;
  await control('stop');
  await phase('idle');
  pending.reply.resolve();
  await send({ type: 'send', text: '改选蓝色' });
  await phase('preview');
  await phase('idle');
  assert.deepEqual(await clicks(), [['blue', true]]);
});

test('改口无需等待旧请求，迟到的决定不能覆盖新预览', { timeout: 10000 }, async () => {
  pending = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  await start();
  await pending.started.promise;
  await send({ type: 'steer', text: '改选蓝色' });
  const id = await phase('preview');
  assert.match(requests[1], /改选蓝色/);
  pending.reply.resolve();
  await control('confirm', id);
  await phase('idle');
  assert.deepEqual(await clicks(), [['blue', true]]);
});
