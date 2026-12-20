// 真实 Chromium 里验证感知层 pageAgent：Shadow DOM 穿透、同源 iframe 穿透 +
// 顶层坐标换算、可见性、form_input 触发事件、probe。这是 jsdom 无法覆盖的部分。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright';

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif}</style></head><body>
  <button id="b1">Top Button</button>
  <a href="https://example.com" id="lnk">A Link</a>
  <label>Name <input id="name" type="text"></label>
  <select id="sel"><option>One</option><option>Two</option></select>
  <label><input type="checkbox" id="chk"> Accept Terms</label>
  <div id="spacer" style="height:1400px"></div>
  <button id="offscreen">Below Fold</button>
  <div id="ce"></div>
  <iframe id="frm" srcdoc="<body style='margin:0'><button>iframe-btn</button><input id='fi' type='text'></body>"
          style="position:absolute;top:420px;left:0;width:300px;height:150px;border:0"></iframe>
  <script>
    const sr = document.getElementById('ce').attachShadow({ mode: 'open' });
    sr.innerHTML = '<button>shadow-btn</button>';
  </script>
</body></html>`;

let browser;
let page;
let bundle;

before(async () => {
  const built = await esbuild.build({
    entryPoints: ['test/e2e/pageAgent.entry.ts'],
    bundle: true,
    format: 'iife',
    write: false,
    logLevel: 'error',
  });
  bundle = built.outputFiles[0].text;

  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.setContent(FIXTURE, { waitUntil: 'load' });
  // 等 srcdoc iframe 内部就绪
  await page.waitForFunction(() => {
    const f = document.querySelector('iframe');
    return !!(f && f.contentDocument && f.contentDocument.querySelector('button'));
  });
  await page.addScriptTag({ content: bundle });
});

after(async () => {
  await browser?.close();
});

const call = (cmd, payload) => page.evaluate(([c, p]) => window.__pageAgent(c, p), [cmd, payload ?? null]);

test('read_page 收集基础可交互元素', async () => {
  const r = await call('read_page', { filter: 'full', max_chars: 60000 });
  assert.ok(!r.__error, r.__error);
  const els = r.elements;
  const byName = (s) => els.find((e) => (e.name || '').includes(s));
  assert.ok(byName('Top Button'), '找到顶层按钮');
  assert.ok(els.find((e) => e.role === 'link' && e.name.includes('A Link')), '找到链接');
  assert.ok(els.find((e) => e.role === 'textbox' && e.name.includes('Name')), '文本框带 label 名');
  assert.ok(els.find((e) => e.role === 'select'), '找到下拉');
  assert.ok(els.find((e) => e.role === 'checkbox' && e.name.includes('Accept')), '复选框带 label 名');
});

test('穿透 Shadow DOM', async () => {
  const r = await call('collect');
  const el = r.elements.find((e) => (e.name || '').includes('shadow-btn'));
  assert.ok(el, '找到 shadow DOM 内按钮');
  assert.equal(el.src, 'shadow', '来源标注为 shadow');
});

test('穿透同源 iframe 且坐标换算到顶层文档', async () => {
  const r = await call('collect');
  const btn = r.elements.find((e) => (e.name || '').includes('iframe-btn'));
  assert.ok(btn, '找到 iframe 内按钮');
  assert.equal(btn.src, 'iframe', '来源标注为 iframe');
  // iframe 定位在 top:420px，内部按钮的顶层坐标应落在其下方
  assert.ok(btn.cy >= 400, `iframe 内元素顶层 y(${btn.cy}) 已加上 iframe 偏移`);
  assert.ok(r.elements.find((e) => e.src === 'iframe' && e.role === 'textbox'), '找到 iframe 内输入框');
});

test('视口外元素标记 inView=false', async () => {
  const r = await call('collect');
  const off = r.elements.find((e) => (e.name || '').includes('Below Fold'));
  assert.ok(off, '收集到视口外元素');
  assert.equal(off.inView, false, '标记为 offscreen');
});

test('form_input 设值并触发事件（含 iframe 内）', async () => {
  const r = await call('read_page', {});
  const nameEl = r.elements.find((e) => e.role === 'textbox' && e.name.includes('Name'));
  let fired = false;
  await page.exposeFunction('__mark', () => (fired = true)).catch(() => {});
  await page.evaluate(() => document.getElementById('name').addEventListener('input', () => window.__mark && window.__mark()));
  const res = await call('form_input', { ref: nameEl.ref, value: 'hello world' });
  assert.ok(!res.__error, res.__error);
  assert.equal(await page.evaluate(() => document.getElementById('name').value), 'hello world', '值已写入');
  assert.ok(fired, 'input 事件已触发（React/Vue 可感知）');
});

test('probe 存在性探测（跨 shadow）', async () => {
  const byQuery = await call('probe', { query: 'shadow-btn' });
  assert.ok(byQuery.matchCount >= 1, 'query 命中 shadow 内元素');
  const byText = await call('probe', { text: 'Top Button' });
  assert.equal(byText.textFound, true, 'text 命中页面文本');
  const none = await call('probe', { query: 'zzz-nonexistent-zzz' });
  assert.equal(none.matchCount, 0, '不存在则 0');
});

test('快路径排除密码和验证码字段，标明不可截图，保留普通搜索框', async () => {
  await page.setContent(`<input type="password" value="private-password">
    <input autocomplete="one-time-code" value="999123">
    <input placeholder="短信验证码" value="789321">
    <input type="search" placeholder="搜索" value="电脑">`);
  const result = await call('collect', { forDecision: true });
  assert.doesNotMatch(JSON.stringify(result), /private-password|999123|789321/);
  assert.equal(result.sensitive, true);
  assert.deepEqual(result.elements.map(e => e.value), ['电脑']);
});

test('快路径只操作同一页面中仍可点击的原目标', async () => {
  await page.setContent('<button>详情</button>');
  const { meta, elements } = await call('collect', { forDecision: true });
  const check = () => call('decision_guard', { meta, target: elements[0] });
  assert.equal(await check(), true);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>'));
  assert.equal(await check(), false);
  await page.setContent('<button>详情</button>');
  assert.equal(await check(), false);
});

test('下一次决策采集前移除上一步的动画，不删除页面自身的内容', async () => {
  await page.setContent('<button>查看订单</button><div id="__ba_visuals_host">页面原文</div>');
  const { elements } = await call('collect');
  await call('highlight', { ref: elements[0].ref, label: '旧目标' });
  await call('pointer_ripple', { x: 42, y: 14 });
  const state = await call('collect', { forDecision: true });
  assert.doesNotMatch(state.pageText, /旧目标/);
  assert.equal(await page.locator('#__ba_visuals_host').count(), 1);
  assert.equal(await page.locator('#__ba_visuals_host').innerText(), '页面原文');
});

test('快路径只提供可选下拉项，选项被替换后拒绝旧决定', async () => {
  await page.setContent(`<select aria-label="城市"><option value="">请选择</option>
    <option disabled value="x">停用</option><option value="sh">上海</option></select>`);
  const { meta, elements } = await call('collect', { forDecision: true });
  const target = elements[0];
  assert.deepEqual(target.options, [{ value: 'sh', label: '上海' }]);
  await page.evaluate(() => document.querySelector('option[value=sh]').value = 'bj');
  assert.equal(await call('decision_guard', { meta, target }), false);
});

test('等待决策时用户已修改输入内容，不覆盖新值', async () => {
  await page.setContent('<input aria-label="搜索" value="旧值">');
  const { meta, elements } = await call('collect', { forDecision: true });
  await page.fill('input', '新值');
  assert.equal(await call('decision_guard', { meta, target: elements[0] }), false);
});

const preview = { phase: 'preview', mode: 'confirm', previewId: 'one', point: { x: 72, y: 35 }, label: '点击导出', lang: 'zh' };
test('逐步确认期间脚本修改表单或替换选项时，预览必须失效', async () => {
  await page.setContent('<input value="A"><select><option value="a">一</option><option value="b">二</option></select>');
  const input = await call('live_target', { selector: 'input' });
  const select = await call('live_target', { selector: 'select' });
  await page.evaluate(() => {
    document.querySelector('input').value = 'B';
    document.querySelectorAll('option')[1].value = 'c';
  });
  assert.notDeepEqual(await call('live_target', { selector: 'input' }), input);
  assert.notDeepEqual(await call('live_target', { selector: 'select' }), select);
});

test('实时预览识别原节点和视觉目标，拒绝被遮挡、被替换、越界的目标', async () => {
  await page.setContent('<button>导出</button><input type="password" value="private">');
  const button = await call('live_target', { selector: 'button' });
  assert.ok(button.valid && button.meta.timeOrigin && button.point);
  assert.equal(button.label, '导出');
  assert.equal((await call('live_target', { point: button.point })).ref, button.ref);
  assert.equal((await call('live_target', { point: { x: -1, y: 90 } })).valid, false);
  assert.doesNotMatch(JSON.stringify(await call('live_target', { selector: 'input' })), /private/);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>'));
  assert.equal((await call('live_target', { ref: button.ref })).valid, false);
  await page.setContent('<button>导出</button>');
  assert.equal((await call('live_target', { ref: button.ref })).valid, false);
  assert.notEqual((await call('live_target', { selector: 'button' })).ref, button.ref);
});

async function prepareLivePage() {
  await page.setContent('<button style="width:128px;height:54px" onclick="this.textContent=\'完成\'">导出</button>');
  await page.evaluate(() => {
    window.sent = [];
    window.chrome ??= {};
    window.chrome.runtime = { sendMessage: async msg => window.sent.push(msg) };
  });
}

test('虚拟指针不阻挡网页，也不把控制栏混入候选与正文', async () => {
  await prepareLivePage();
  const before = await call('collect', { forDecision: true });
  assert.deepEqual(await call('live_show', { ...preview, runId: 'pre' }), { ok: true });
  assert.deepEqual(await call('collect', { forDecision: true }), before);
  assert.equal(await page.evaluate(() => document.elementFromPoint(72, 35).textContent), '导出');
  await page.mouse.move(72, 35);
  await page.evaluate(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });
  assert.deepEqual(await call('live_hide', { runId: 'stale' }), { ok: false });
  assert.equal(await page.locator('#__ba_live_controls').count(), 1);
  assert.deepEqual(await call('live_hide', { runId: 'pre' }), { ok: true });
  await page.mouse.click(72, 35);
  assert.equal(await page.locator('button').textContent(), '完成');
  assert.deepEqual(await page.evaluate(() => window.sent), []);
});

test('真人按键、点击或滚轮立即接管，原操作不可恢复派发', async () => {
  const events = [
    () => page.keyboard.press('Escape'),
    () => page.keyboard.press('a'),
    () => page.mouse.click(72, 35),
    () => page.mouse.wheel(0, 100),
  ];
  for (const [i, trigger] of events.entries()) {
    await prepareLivePage();
    const runId = 'manual-' + i;
    await call('live_show', { ...preview, runId });
    await trigger();
    await page.waitForFunction(() => window.sent.length > 0, null, { timeout: 1000 });
    assert.deepEqual(await page.evaluate(() => window.sent), [
      { type: 'live_control', action: 'takeover', runId, previewId: preview.previewId },
    ]);
    assert.equal(await page.locator('#__ba_live_controls').count(), 0);
    assert.deepEqual(await call('live_hide', { runId }), { ok: false });
    assert.deepEqual(await call('live_show', { ...preview, runId }), { ok: false });
  }
});

test('页内键盘操作确认、暂停、接管和停止，只引导时没有确认键', async () => {
  for (const [action, steps] of [['confirm', 1], ['pause', 1], ['takeover', 2], ['stop', 3]]) {
    await prepareLivePage();
    const runId = 'control-' + action;
    const guide = action !== 'confirm';
    await call('live_show', { ...preview, runId, ...(guide ? { mode: 'guide', phase: 'guiding' } : {}) });
    await page.locator('button').focus();
    for (let i = 0; i < steps; i++) await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.sent), [
      { type: 'live_control', action, runId, previewId: preview.previewId },
    ]);
    assert.equal((await call('live_hide', { runId })).ok, action === 'confirm');
  }
});
