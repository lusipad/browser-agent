import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('决策设置独立保存，视觉测试仅使用合成图，取消或编辑后丢弃旧响应', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-decision-'));
  let browser;
  t.after(async () => {
    await browser?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  for (const file of ['options.html', 'options.css']) await copyFile('public/' + file, path.join(dir, file));
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    name: 'Decision test', manifest_version: 3, version: '1', permissions: ['storage', 'debugger', 'tabs'],
    background: { service_worker: 'background.js' },
  }));
  await writeFile(path.join(dir, 'background.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  await build({
    entryPoints: ['src/options/main.tsx'], bundle: true, target: 'chrome120', jsx: 'automatic',
    outfile: path.join(dir, 'options.js'), define: { 'process.env.NODE_ENV': '"production"' },
  });
  browser = await chromium.launchPersistentContext('', {
    headless: true, channel: 'chromium', offline: true, locale: 'zh-CN',
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  browser.setDefaultTimeout(5000);
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  const page = await browser.newPage();
  await page.goto(new URL('/options.html?tab=decision', worker.url()).href);
  const web = page.locator('[data-webmcp]');
  const local = page.locator('[data-local-vision]');
  const sys = page.locator('[data-system1]');
  const address = page.locator('[data-vision-url]');
  const model = page.locator('[data-vision-model]');
  const button = page.locator('[data-vision-test]');
  const status = page.locator('[data-vision-status]');
  for (const card of [web, local, sys]) assert.equal(await card.locator('input[type=checkbox]').isChecked(), false);
  await sys.locator('.track').click();
  await page.locator('.decision-panel select').selectOption('laya-local');
  await web.locator('input').press('Space');
  await local.locator('.track').click();
  assert.equal(await address.inputValue(), 'http://127.0.0.1:18181/v1');
  assert.equal(await model.inputValue(), 'qwen3-vl:2b');
  await address.fill('http://localhost:11434/v1');
  await model.fill('qwen3-vl:4b');
  await model.press('Enter');
  await page.waitForFunction(async () => (await chrome.storage.sync.get('config')).config?.localVision?.model === 'qwen3-vl:4b');
  await sys.locator('.track').click();
  await page.waitForFunction(async () => {
    const { config } = await chrome.storage.sync.get('config');
    return config?.localVision?.model === 'qwen3-vl:4b' && !config.system1.enabled;
  });
  await page.reload();
  assert.ok(await web.locator('input').isChecked());
  assert.ok(await local.locator('input[type=checkbox]').isChecked());
  assert.equal(await address.inputValue(), 'http://localhost:11434/v1');
  assert.equal(await model.inputValue(), 'qwen3-vl:4b');
  await sys.locator('.track').click();
  assert.equal(await page.locator('.decision-panel select').inputValue(), 'laya-local');

  await page.evaluate(() => {
    window.calls = [];
    window.fetch = async (url, init) => {
      window.calls.push({ url, body: JSON.parse(init.body) });
      const answer = text => Response.json({ choices: [{
        finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ kind: 'answer', text }) },
      }] });
      if (window.calls.length === 1) return answer('A102');
      if (window.calls.length === 2) return answer('B999');
      if (window.calls.length === 3) throw new TypeError('Server unavailable');
      window.signal = init.signal;
      return new Promise(resolve => { window.respond = () => resolve(answer('A102')); });
    };
  });
  await address.fill('https://example.org/v1?key=ignore');
  assert.ok(await button.isDisabled());
  await address.blur();
  assert.equal(await page.evaluate(async () => (await chrome.storage.sync.get('config')).config.localVision.baseUrl), 'http://localhost:11434/v1');
  await address.fill('http://localhost:11434/v1');
  await model.fill(' ');
  assert.ok(await button.isDisabled());
  await model.fill('qwen3-vl:4b');
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await button.click();
  await page.locator('[data-vision-status="ok"]').waitFor();
  const [call] = await page.evaluate(() => window.calls);
  assert.equal(call.url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(call.body.model, 'qwen3-vl:4b');
  const image = call.body.messages.flatMap(m => m.content).find(c => c.type === 'image_url');
  assert.match(image.image_url.url, /^data:image\/png;base64,/);
  await button.click();
  await page.locator('[data-vision-status="error"]').waitFor();
  assert.match(await status.innerText(), /A102/);
  await button.click();
  await page.locator('[data-vision-status="error"]').waitFor();
  assert.match(await status.innerText(), /本机服务/);
  for (const change of [false, true]) {
    await button.click();
    await page.locator('[data-vision-status="testing"]').waitFor();
    if (change) await model.fill('other-model');
    else await button.click();
    assert.equal(await page.evaluate(() => { window.respond(); return window.signal.aborted; }), true);
    assert.equal(await status.count(), 0);
  }
  await web.locator('.track').click();
  assert.ok(await local.locator('input[type=checkbox]').isChecked());
  assert.ok(await sys.locator('input').isChecked());
  for (const width of [390, 681, 1366]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await address.evaluate(input => input.scrollWidth <= input.clientWidth), '本机服务地址应完整显示');
  }
});
