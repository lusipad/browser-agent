import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let browser, page, checkSkillResult, session, tab, samples;
const url = 'https://orders.test/list';
const check = (kind, value) => checkSkillResult(session, { kind, value });

before(async () => {
  const bundle = await build({ entryPoints: ['src/background/skillCheck.ts'], bundle: true, write: false, format: 'esm' });
  ({ checkSkillResult } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')));
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main>Orders</main>' }));
});
after(async () => { await browser?.close(); });

beforeEach(async () => {
  await page.goto(url);
  samples = [];
  session = {
    cfg: { sites: { allowed: ['orders.test'], blocked: [] }, safety: { confirmNewSite: true } },
    tempAllowedHosts: new Set(), currentTabId: 7, controller: new AbortController(), t: key => key,
  };
  tab = { id: 7, active: true, status: 'complete' };
  globalThis.chrome = {
    tabs: { get: async () => ({ url: page.url(), ...tab }) },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.equal(target.tabId, 7);
      const result = await page.evaluate(func, args[0]);
      samples.push(result);
      return [{ result }];
    } },
  };
});

test('技能验收等待页面异步更新，只返回判断，不传回正文', async () => {
  const read = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async args => {
    const result = await read(args);
    if (samples.length === 1) await page.evaluate(() => document.body.innerHTML += '<p>订单 <b>123</b> 已保存</p>');
    return result;
  };
  assert.equal(await check('text', '订单 123 已保存'), true);
  assert.ok(samples.length > 1);
  assert.ok(samples.every(s => typeof s === 'boolean'));
});

test('技能验收忽略隐藏内容和扩展控件', async () => {
  await page.setContent(`<main>处理中</main><span hidden>已完成</span><span style="opacity:0">已完成</span>
    <div id="__ba_live_hud">已完成</div><div id="__ba_visuals_host"><b>已完成</b></div>`);
  assert.equal(await check('text', '已完成'), false);
});

test('技能验收按可见性判断出现和消失，等待隐藏前的状态变化', async () => {
  await page.setContent('<main>订单</main><p id="loading">加载中</p><p id="done" hidden>完成</p>');
  await page.evaluate(() => setTimeout(() => {
    document.querySelector('#loading').hidden = true;
    document.querySelector('#done').hidden = false;
  }, 150));
  assert.equal(await check('absent', '#loading'), true);
  assert.equal(await check('visible', '#done'), true);
});

test('技能验收不把格式错误、空文档和注入缺失判为元素消失', async () => {
  for (const value of ['', '  ', '{{selector}}', '[自主推导: 名称]', '[broken', ':bad', 'button:not(a']) {
    assert.equal(await check('absent', value), false);
  }
  await page.setContent('<body></body>');
  const empty = await Promise.all([check('absent', '#loading'), check('visible', 'html'), check('url', url)]);
  assert.deepEqual(empty, [false, false, false]);
  chrome.scripting.executeScript = async () => [];
  assert.equal(await check('absent', '#loading'), false);
});

test('已失去焦点的交互页不再采集，后台定时页可按原标签验收', async () => {
  session.live = { active: true };
  tab.active = false;
  assert.equal(await check('visible', 'main'), false);
  assert.equal(samples.length, 0);
  session.live.active = false;
  assert.equal(await check('visible', 'main'), true);
});

test('技能验收匹配规范化 URL，拒绝跨站跳转和切换标签后的旧结果', async () => {
  assert.equal(await check('url', 'https://ORDERS.test:443/list'), true);
  assert.equal(await check('url', 'https://other.test/list'), false);
  const read = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async args => {
    const result = await read(args);
    tab.url = 'https://other.test/list';
    return result;
  };
  assert.equal(await check('visible', 'main'), false);
  tab.url = url;
  chrome.scripting.executeScript = async args => {
    const result = await read(args);
    session.currentTabId = 8;
    return result;
  };
  assert.equal(await check('visible', 'main'), false);
});

test('技能验收在采集前检查授权，并响应中断', async () => {
  session.cfg.sites.allowed = [];
  session.requestApproval = async () => 'deny';
  await assert.rejects(check('text', 'Orders'), /denied/);
  assert.equal(samples.length, 0);
  session.cfg.sites.allowed = ['orders.test'];
  const pending = check('visible', '#missing');
  setTimeout(() => session.controller.abort(), 25);
  await assert.rejects(pending, { name: 'AbortError' });
});
