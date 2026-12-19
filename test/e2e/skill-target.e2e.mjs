import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const url = 'https://shop.test/orders';
const save = { tag: 'button', text: '保存订单' };
let browser, page;

before(async () => {
  const built = await build({
    entryPoints: ['src/background/skillTarget.ts'], bundle: true, format: 'esm', write: false,
  });
  const { locateSkillTarget } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto(url);
  // 与 chrome.scripting.executeScript 一样，只注入函数源码。
  await page.addScriptTag({ content: `window.locate = ${locateSkillTarget.toString()}` });
});
after(async () => { await browser?.close(); });

async function locate(html, hint = save, action = 'click', source = url) {
  await page.evaluate(markup => { document.body.innerHTML = markup; }, html);
  return page.evaluate(args => window.locate(...args), ['#old', action, hint, source]);
}

test('原控件仍有效时不修复，旧技能没有描述时只尝试原选择器', async () => {
  assert.deepEqual(await locate('<button id="old">保存订单</button>'), { selector: '#old', repaired: false });
  assert.equal(await locate('<button>保存订单</button>', null), null);
});

test('按钮改名换位后只返回语义匹配的唯一选择器，不派发点击', async () => {
  const html = '<button id="old">删除订单</button><button id="new:save" onclick="this.remove()">保存订单</button>';
  const found = await locate(html);
  assert.ok(found.repaired);
  assert.deepEqual(await page.locator(found.selector).allTextContents(), ['保存订单']);
});

test('输入框 id 改变后按标签定位，保留用户已输入的内容', async () => {
  const found = await locate('<label for="q">关键词</label><input id="q" value="用户内容">',
    { tag: 'input', label: '关键词' }, 'input');
  assert.deepEqual(found, { selector: '#q', repaired: true });
  assert.equal(await page.locator('#q').inputValue(), '用户内容');
});

test('提交控件按完整 aria-label 精确定位，不能被当作文本输入框', async () => {
  const hint = { tag: 'input', label: '提交订单' };
  const html = '<input type="submit" aria-label="提交订单"><input type="submit" aria-label="提交订单草稿">';
  const found = await locate(html, hint);
  assert.deepEqual(found, { selector: 'input[aria-label="提交订单"]', repaired: true });
  assert.equal(await locate(html, hint, 'input'), null);
  assert.equal(await locate('<button aria-label="提交订单草稿">提交</button>', { tag: 'button', label: '提交订单' }), null);
  assert.deepEqual(await locate('<button id="old" aria-label="提交订单">提交</button>', null),
    { selector: '#old', repaired: false });
});

test('拒绝同名、近似文案、无语义提示、角色不符或来源变化的替代目标', async () => {
  const html = '<button id="new">保存订单</button>';
  assert.equal(await locate(html + '<button>保存订单</button>'), null);
  assert.equal(await locate('<button id="new">保存订单并提交</button>'), null);
  assert.equal(await locate(html, { tag: 'button' }), null);
  assert.equal(await locate(html, { ...save, role: 'tab' }), null);
  assert.equal(await locate(html, save, 'click', 'https://other.test/'), null);
  for (const href of ['https://other.test/order', 'javascript:void(0)']) {
    assert.equal(await locate(`<a id="go" href="${href}">提交</a>`, { tag: 'a', text: '提交' }), null);
  }
  assert.equal(await locate('<form action="https://other.test/"><button>保存订单</button></form>'), null);
});

test('禁用、遮挡、不可见和敏感字段都不能触发修复', async () => {
  const button = '<button id="new">保存订单</button>';
  assert.equal(await locate('<button id="old" disabled>保存订单</button>' + button), null);
  assert.equal(await locate('<button id="new" style="opacity:0">保存订单</button>'), null);
  assert.equal(await locate(button + '<div style="position:fixed;inset:0"></div>'), null);
  for (const attr of ['type=password', 'type=file', 'autocomplete=one-time-code', 'readonly', 'name=otp']) {
    assert.equal(await locate(`<input id="new" placeholder="请输入" ${attr}>`,
      { tag: 'input', placeholder: '请输入' }, 'input'), null, attr);
  }
});

test('录制器在发送示教事件前脱敏密码和一次性验证码，仍保留普通输入', async () => {
  const built = await build({ entryPoints: ['src/background/recorder.ts'], bundle: true, format: 'esm', write: false });
  const { inPageRecorder } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
  await page.clock.install();
  await page.setContent('<input type="password"><input autocomplete="one-time-code"><label>短信验证码<input></label><input name="query">');
  await page.evaluate(() => {
    window.actions = [];
    window.chrome ??= {};
    window.chrome.runtime = { sendMessage: async msg => window.actions.push(msg.action) };
  });
  await page.evaluate(inPageRecorder);
  for (const [index, value] of ['private-password', '123456', '654321', '键盘'].entries()) {
    await page.locator('input').nth(index).fill(value);
    if (index === 0) await page.locator('input').first().evaluate(el => { el.type = 'text'; });
    await page.clock.fastForward(500);
  }
  const actions = await page.evaluate(() => window.actions);
  assert.doesNotMatch(JSON.stringify(actions), /private-password|123456|654321/);
  assert.equal(actions.at(-1).value, '键盘');
});
