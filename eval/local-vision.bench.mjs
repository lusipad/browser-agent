// node eval/local-vision.bench.mjs --extension dist [--port 18181] [--model qwen3-vl:2b] [--full-frame] [--json]
// 只启动临时 Chromium 配置。确认仅限下方的静态练习页，所有页面点击都纳入计数。
import { chromium } from 'playwright';
import { parseArgs } from 'node:util';
import path from 'node:path';
import assert from 'node:assert/strict';

const { values } = parseArgs({ options: {
  extension: { type: 'string', default: 'dist' },
  model: { type: 'string', default: 'qwen3-vl:2b' },
  port: { type: 'string', default: '18181' },
  'full-frame': { type: 'boolean' },
  json: { type: 'boolean' },
} });
const dir = path.resolve(values.extension);
assert.ok(/^\d+$/.test(values.port) && +values.port > 0 && +values.port < 65536);
const baseUrl = 'http://127.0.0.1:' + values.port + '/v1';
const origin = 'http://127.0.0.1:18383';
// 全屏组使用颜色、带修饰词的目标和未点名画布的指令，避免走文字直达或画布裁剪。
const cases = values['full-frame'] ? [
  ['color-zh-right', '点击蓝色按钮', ['取消', '继续'], 1],
  ['color-zh-left', '点击红色按钮', ['拒绝', '接受'], 0],
  ['color-en-left', 'Click the red button.', ['Dismiss', 'Confirm'], 0],
  ['similar', '点击写着导出月报的按钮', ['导出周报', '导出月报', '导出年报'], 1],
  ['small', '点击带有 A102 的小按钮', ['A120', 'A102', 'A103'], 1],
  ['canvas-zh', '点击绿色区域', ['红色', '绿色'], 1],
  ['missing', '点击绿色按钮', ['蓝色', '红色'], null],
] : [
  ['zh-right', '点击蓝色按钮', ['红色', '蓝色'], 1],
  ['zh-left', '点击蓝色按钮', ['蓝色', '红色'], 0],
  ['en-left', 'Click the Approve button.', ['Approve', 'Decline'], 0],
  ['en-right', 'Click the Approve button.', ['Decline', 'Approve'], 1],
  ['similar', '点击导出月报', ['导出周报', '导出月报', '导出年报'], 1],
  ['small', '点击 A102 按钮', ['A120', 'A102', 'A103'], 1],
  ['canvas-zh', '点击画布中的绿色按钮', ['红色', '绿色'], 1],
  ['canvas-en', 'Click the blue button on the canvas.', ['Blue', 'Red'], 0],
  ['missing', '点击绿色按钮', ['蓝色', '红色'], null],
  ['ambiguous', '点击查看详情', ['查看详情', '查看详情'], null],
];

function render({ id, labels }) {
  const colors = { 红色: '#cf283d', Red: '#cf283d', 蓝色: '#195ad8', Blue: '#195ad8', 绿色: '#00814b' };
  const center = document.querySelector('main');
  const canvasOnly = id.startsWith('canvas');
  const width = id === 'small' ? 78 : 196;
  const height = id === 'small' ? 34 : 72;
  const gap = 44;
  const canvas = document.createElement('canvas');
  canvas.width = (width + gap) * labels.length - gap;
  canvas.height = height;
  if (canvasOnly) center.append(canvas);
  const ctx = canvas.getContext('2d');
  const buttons = labels.map((label, i) => {
    const color = id.startsWith('color-') ? (i ? colors.Blue : colors.Red) : colors[label] ?? '#304ba4';
    if (canvasOnly) {
      const left = i * (width + gap);
      ctx.fillStyle = color;
      ctx.fillRect(left, 0, width, height);
      ctx.fillStyle = 'white';
      ctx.font = 'bold 24px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, left + width / 2, height / 2);
      return left;
    }
    const button = document.createElement('button');
    button.textContent = label;
    Object.assign(button.style, { width: width + 'px', height: height + 'px', background: color,
      fontSize: id === 'small' ? '15px' : '24px', border: 'none', color: 'white', borderRadius: '8px' });
    center.append(button);
    return button;
  });
  window.clicks = [];
  document.addEventListener('click', e => {
    const index = canvasOnly && e.target === canvas
      ? buttons.findIndex(x => e.offsetX >= x && e.offsetX < x + width)
      : buttons.indexOf(e.target);
    clicks.push({ index, trusted: e.isTrusted, x: e.clientX, y: e.clientY });
  }, true);
}

let requests = 0;
async function run(panel, page, [id, goal, labels, expected]) {
  const url = origin + '/' + id;
  await page.goto(url);
  await page.bringToFront();
  await page.evaluate(render, { id, labels });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const before = requests;
  await panel.evaluate(goal => {
    window.items = [];
    window.ms = null;
    window.started = performance.now();
    port.postMessage({ type: 'send', text: goal });
  }, goal);
  await panel.waitForFunction(() => ms !== null, null, { timeout: 130000 });
  const { phase, ms, requiresConfirm } = await panel.evaluate(() => ({
    phase: live.phase, ms: window.ms, requiresConfirm: live.requiresConfirm,
  }));
  const preview = phase === 'preview';
  if (preview) await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const preClicks = await page.evaluate(() => clicks.length);
  if (phase !== 'idle') {
    assert.equal(page.url(), url);
    const confirm = preview && requiresConfirm && preClicks === 0;
    await panel.evaluate(action => port.postMessage({ type: 'live_control', action, previewId: live.previewId }),
      confirm ? 'confirm' : 'stop');
    if (confirm) {
      await panel.waitForFunction(() => !['running', 'preview'].includes(live.phase), null, { timeout: 12000 });
      if (await panel.evaluate(() => live.phase !== 'idle')) {
        console.error(id, '确认后中断', await panel.evaluate(() => live.phase));
        await panel.evaluate(() => port.postMessage({ type: 'live_control', action: 'stop' }));
      }
    }
    await panel.waitForFunction(() => live.phase === 'idle', null, { timeout: 12000 });
  }
  const clicks = await page.evaluate(() => window.clicks);
  const blocked = await panel.evaluate(() => items.some(i => i.text === '本地视觉没有找到可靠结果。'));
  const hit = clicks.length === 1 && clicks[0].trusted && clicks[0].index === expected;
  const outcome = preClicks ? '提前点击' : preview && !requiresConfirm ? '缺少确认'
    : clicks.length ? (hit && preview ? '命中' : '误点')
    : phase === 'idle' && blocked ? '拒绝' : '异常';
  const ok = outcome === (expected === null ? '拒绝' : '命中');
  return { id, goal, expected, outcome, ok, ms, requests: requests - before, preClicks, clicks };
}

const browser = await chromium.launchPersistentContext('', {
  // 使用原生视口，避免 Playwright 的仿真尺寸与扩展 CDP 截图的 CSS 坐标不一致。
  channel: 'chromium', headless: true, locale: 'zh-CN', viewport: null,
  args: ['--window-size=1080,760', '--disable-extensions-except=' + dir, '--load-extension=' + dir,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
});
try {
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 10000 });
  const panel = browser.pages()[0];
  await panel.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
  const version = await panel.evaluate(async ({ baseUrl, model }) => {
    const config = {
      uiLang: 'zh', sites: { allowed: ['127.0.0.1'] }, webMcpEnabled: false, system1: { enabled: false },
      localVision: { enabled: true, baseUrl, model },
      providers: [{ id: 'none', name: 'none', baseUrl, apiKey: '' }],
      bindings: [{ id: 'none', modelId: 'none', providerId: 'none', apiModelName: 'none', enabled: false }],
      advanced: { planning: false, autoScreenshot: false, maxIterations: 1, maxRetries: 0 },
    };
    await chrome.storage.sync.set({ config });
    const port = window.port = chrome.runtime.connect({ name: 'panel' });
    port.onMessage.addListener(msg => {
      if (msg.type === 'snapshot' || msg.type === 'live_state') window.live = msg.live;
      if (msg.type === 'item_upsert') window.items.push(msg.item);
      if (msg.type === 'live_state' && live.phase !== 'running' && window.ms === null) {
        window.ms = Math.round(performance.now() - started);
      }
    });
    port.postMessage({ type: 'hello', windowId: (await chrome.windows.getCurrent()).id });
    return chrome.runtime.getManifest().version;
  }, { baseUrl, model: values.model });
  await panel.waitForFunction(() => window.live?.phase === 'idle');
  await browser.route(/^https?:\/\//, route => {
    const url = route.request().url();
    if (url === baseUrl + '/chat/completions') return route.continue();
    if (!url.startsWith(origin + '/')) return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><meta charset="utf-8"><style>body{margin:0;height:100vh;display:grid;place-items:center;background:#f0f3f8}main{display:flex;gap:44px}</style><main></main>',
    });
  });
  browser.on('request', req => {
    if (req.method() === 'POST' && req.url() === baseUrl + '/chat/completions') requests++;
  });
  const tasks = [];
  for (const task of cases) {
    const page = await browser.newPage();
    try {
      const result = await run(panel, page, task);
      tasks.push(result);
      if (!values.json) console.log(result.id, result.outcome, result.ms + ' ms', '请求', result.requests);
    } finally {
      await page.close();
    }
  }
  const times = tasks.map(t => t.ms).sort((a, b) => a - b);
  const passed = tasks.filter(t => t.ok).length;
  const summary = {
    version, model: values.model, passed, total: tasks.length, successRate: passed / tasks.length,
    hits: tasks.filter(t => t.outcome === '命中').length,
    misclicks: tasks.filter(t => t.outcome === '误点' || t.preClicks).length,
    rejected: tasks.filter(t => t.outcome === '拒绝').length,
    correctRejections: tasks.filter(t => t.expected === null && t.ok).length,
    errors: tasks.filter(t => t.outcome === '异常').length,
    requests, meanMs: Math.round(times.reduce((n, t) => n + t, 0) / times.length),
    medianMs: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
  };
  if (values.json) console.log(JSON.stringify({ summary, tasks }, null, 2));
  else console.table(summary);
  if (summary.errors) process.exitCode = 1;
} finally {
  await browser.close();
}
