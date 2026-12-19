import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let browser, dir, panel, page;
const url = 'https://shop.test/orders';
const skill = {
  id: 'check-order', name: '查订单', description: '按编号查询', icon: '📦', version: 1,
  variables: [{ name: 'order', label: '订单号', type: 'string', required: true }],
  steps: [
    {
      intent: '填写 {{order}}', expect: { kind: 'text', value: '查询 {{order}}' },
      recipe: { action: 'input', selector: '#old-id', valueTemplate: '{{order}}',
        target: { tag: 'input', placeholder: '单号' }, urlTemplate: url },
    },
    {
      intent: '提交查询', expect: { kind: 'visible', value: '#receipt' },
      recipe: { action: 'click', selector: '#old-submit', target: { tag: 'button', text: '查询' }, urlTemplate: url },
    },
  ],
  expect: { kind: 'text', value: '结果 {{order}}' },
};

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-replay-'));
  await cp('public', dir, { recursive: true });
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  delete manifest.icons;
  delete manifest.action.default_icon;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(dir, 'options.html'), '<!doctype html><title>技能测试</title>');
  await build({ entryPoints: ['src/background/index.ts'], bundle: true, target: 'chrome120', outfile: path.join(dir, 'background.js') });
  browser = await chromium.launchPersistentContext('', {
    headless: true, channel: 'chromium', viewport: null, offline: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  // 等 onInstalled 完成初始化并打开设置页，避免它在预览期间夺走测试页焦点。
  panel = browser.pages()[0];
  await panel.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
  page = await browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <!doctype html><input id="number" placeholder="单号"><span></span>
    <button id="old-submit">取消订单</button><button id="submit">查询</button><output hidden id="receipt"></output>
    <script>
      window.events = [];
      const field = document.querySelector('input');
      field.oninput = () => { events.push(field.value); document.querySelector('span').textContent = '查询 ' + field.value; };
      document.addEventListener('click', e => {
        events.push(e.target.id);
        if (e.target.id === 'submit') {
          document.title = 'submitted';
          setTimeout(() => {
            const receipt = document.querySelector('output');
            receipt.hidden = false;
            receipt.value = '结果 ' + field.value;
          }, 240);
        }
      });
    </script>` }));
});

after(async () => {
  await browser?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function run(data, { ambiguous, pause } = {}) {
  await page.goto(url);
  await page.bringToFront();
  if (ambiguous) await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button>查询</button>'));
  return panel.evaluate(async ({ data, pause }) => {
    await chrome.storage.sync.set({
      config: { uiLang: 'zh', sites: { allowed: ['shop.test'] }, advanced: { planning: false } },
      ['skill:' + data.id]: data,
    });
    const port = chrome.runtime.connect({ name: 'panel' });
    const { id: windowId } = await chrome.windows.getCurrent();
    return new Promise((resolve, reject) => {
      const notes = [], errors = [], previews = [];
      let interrupted = false;
      function interrupt() {
        if (interrupted) return;
        interrupted = true;
        port.postMessage({ type: 'live_control', action: 'pause' });
      }
      function changed(id, update) {
        if (pause === 'after' && update.title === 'submitted') interrupt();
      }
      chrome.tabs.onUpdated.addListener(changed);
      function fail(reason) {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(changed);
        port.postMessage({ type: 'live_control', action: 'stop' });
        port.disconnect();
        reject(new Error([reason, ...notes, ...errors].join(' ')));
      }
      const timer = setTimeout(() => fail('技能未结束'), 12000);
      port.onMessage.addListener(msg => {
        if (msg.type === 'snapshot') {
          port.postMessage({ type: 'live_mode', mode: 'confirm' });
          port.postMessage({ type: 'run_skill', skillId: data.id, variables: { order: 'A102' } });
        }
        if (msg.type === 'item_upsert') {
          if (msg.item.kind === 'error') errors.push(msg.item.text);
          if (msg.item.kind === 'info') notes.push(msg.item.text);
        }
        if (msg.type === 'live_state' && msg.live.phase === 'preview') {
          previews.push(msg.live.label);
          if (pause === 'before' && previews.length === 2) return interrupt();
          port.postMessage({ type: 'live_control', action: 'confirm', previewId: msg.live.previewId });
        }
        if (msg.type === 'item_upsert' && msg.item.kind === 'approval') return fail('意外的授权请求');
        if (msg.type === 'live_state' && msg.live.phase === 'takeover') return fail('意外切换了活动标签');
        if (msg.type === 'live_state' && msg.live.phase === 'paused') {
          if (!interrupted) return fail('意外暂停');
          port.postMessage({ type: 'live_control', action: 'resume' });
        }
        if (msg.type === 'live_state' && msg.live.phase === 'idle' && (errors.length || previews.length)) {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(changed);
          port.disconnect();
          resolve({ notes, errors, previews, interrupted });
        }
      });
      port.postMessage({ type: 'hello', windowId });
    });
  }, { data, pause });
}

test('改版后修复输入框和查询按钮，逐步确认并校验异步结果，无需模型', async () => {
  const result = await run(skill);
  assert.deepEqual(result.errors, []);
  assert.equal(result.previews.length, 2);
  assert.deepEqual(await page.evaluate(() => window.events), ['A102', 'submit']);
  assert.match(result.notes.join(' '), /修复/);
  assert.match(result.notes.join(' '), /校验通过/);
});

test('修复目标歧义时保留已完成步骤，不点击也不重跑', async () => {
  const result = await run(skill, { ambiguous: true });
  assert.match(result.errors.join(' '), /第 2 步/);
  assert.deepEqual(await page.evaluate(() => window.events), ['A102']);
});

for (const pause of ['before', 'after']) {
  test(`技能在提交${pause === 'before' ? '前' : '后'}暂停，继续时不重复已执行的操作`, async () => {
    const result = await run(skill, { pause });
    assert.ok(result.interrupted);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(await page.evaluate(() => window.events), ['A102', 'submit']);
    assert.match(result.notes.join(' '), /最终结果校验通过/);
  });
}

test('步骤均完成但整项验收失败，不能再次提交或报告成功', async () => {
  const result = await run({ ...skill, expect: { kind: 'text', value: '未出现的凭证' } });
  assert.match(result.errors.join(' '), /最终/);
  assert.deepEqual(await page.evaluate(() => window.events), ['A102', 'submit']);
});

test('验收条件有无法解析的变量时，执行前就停止', async () => {
  const result = await run({ ...skill, expect: { kind: 'text', value: '订单 {{missing}}' } });
  assert.match(result.errors.join(' '), /校验/);
  assert.deepEqual(await page.evaluate(() => window.events), []);
});
