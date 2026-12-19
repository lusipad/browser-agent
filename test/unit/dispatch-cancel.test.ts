import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { detachTab } from '../../src/background/cdp';
import { Session } from '../../src/background/session';
import { computerTool } from '../../src/background/tools/computer';
import { browserTools } from '../../src/background/tools/browser';
import { pageTools } from '../../src/background/tools/page';
import { devtoolsTools } from '../../src/background/tools/devtools';
import { humanInterventionTool } from '../../src/background/tools/human';
import { waitForLoad } from '../../src/background/tabs';
import { DEFAULT_CONFIG } from '../../src/shared/settings';

function fixture(t: TestContext) {
  const session = new Session(1, structuredClone(DEFAULT_CONFIG));
  session.cfg.advanced.autoScreenshot = false;
  session.controller = new AbortController();
  const ctx = { session, tabId: 902 };
  t.after(() => detachTab(ctx.tabId));
  return ctx;
}

test('接管发生在鼠标移动后时不再派发按下事件', async t => {
  const ctx = fixture(t);
  const events: string[] = [];
  t.mock.method(chrome.debugger, 'sendCommand', async (_, method, params) => {
    if (method === 'Input.dispatchMouseEvent') {
      events.push(params.type);
      if (params.type === 'mouseMoved') ctx.session.abort();
    }
    return {};
  });
  await assert.rejects(computerTool.run(ctx, { action: 'left_click', coordinate: [60, 80] }), { name: 'AbortError' });
  assert.deepEqual(events, ['mouseMoved']);
});

test('拖拽途中接管仅在最后落点释放按键，不再移向终点', async t => {
  const ctx = fixture(t);
  const events: [string, number][] = [];
  t.mock.method(chrome.debugger, 'sendCommand', async (_, method, params) => {
    if (method === 'Input.dispatchMouseEvent') {
      events.push([params.type, params.x]);
      if (params.buttons === 1) ctx.session.abort();
    }
    return {};
  });
  await assert.rejects(computerTool.run(ctx, { action: 'drag', start: [0, 0], end: [120, 0] }), { name: 'AbortError' });
  assert.deepEqual(events, [['mouseMoved', 0], ['mousePressed', 0], ['mouseMoved', 10], ['mouseReleased', 10]]);
});

test('按键按下后接管仍派发匹配的松开事件', async t => {
  const ctx = fixture(t);
  const keys: string[] = [];
  t.mock.method(chrome.debugger, 'sendCommand', async (_, method, params) => {
    if (method === 'Input.dispatchKeyEvent') {
      keys.push(params.type);
      if (params.type === 'keyDown') ctx.session.abort();
    }
    return {};
  });
  await assert.rejects(computerTool.run(ctx, { action: 'key', text: 'Enter' }), { name: 'AbortError' });
  assert.deepEqual(keys, ['keyDown', 'keyUp']);
});

test('等待动作被取消时不再等满原时长', { timeout: 1500 }, async t => {
  const ctx = fixture(t);
  const pending = computerTool.run(ctx, { action: 'wait', duration_ms: 5000 });
  setImmediate(() => ctx.session.abort());
  await assert.rejects(pending, { name: 'AbortError' });
});

test('密码审批返回时已停止，不再输入文字或填写字段', async t => {
  for (const action of ['type', 'form_input']) {
    const ctx = fixture(t);
    ctx.session.cfg.safety.confirmPassword = true;
    t.mock.method(ctx.session, 'requestApproval', async () => {
      ctx.session.abort();
      return 'allow_once' as const;
    });
    const input: string[] = [];
    t.mock.method(chrome.scripting, 'executeScript', async ({ args }) => {
      if (args[0] === 'form_input') input.push(args[0]);
      return [{ result: { isPassword: true } }];
    });
    t.mock.method(chrome.debugger, 'sendCommand', async (_, method) => {
      if (method === 'Input.insertText') input.push(method);
      return {};
    });
    const tool = action === 'type' ? computerTool : pageTools.find(t => t.name === 'form_input')!;
    await assert.rejects(tool.run(ctx, { action, ref: '1', value: 'abc', text: 'abc' }), { name: 'AbortError' });
    assert.deepEqual(input, []);
  }
});

test('站点审批结束前已接管，不再开始导航', async t => {
  const ctx = fixture(t);
  ctx.session.cfg.safety.confirmNewSite = true;
  t.mock.method(ctx.session, 'requestApproval', async () => {
    ctx.session.abort();
    return 'allow_once' as const;
  });
  const nav = browserTools.find(t => t.name === 'navigate')!;
  await assert.rejects(nav.run(ctx, { url: 'https://example.test' }), { name: 'AbortError' });
});

test('CDP 连接中停止不派发已获批的页面脚本', async t => {
  const ctx = fixture(t);
  ctx.session.cfg.advanced.enableJavascriptTool = true;
  ctx.session.cfg.safety.confirmJavascript = false;
  t.mock.method(chrome.debugger, 'attach', async () => ctx.session.abort());
  const sent = t.mock.method(chrome.debugger, 'sendCommand', async () => ({}));
  const js = devtoolsTools.find(t => t.name === 'javascript_tool')!;
  await assert.rejects(js.run(ctx, { code: 'return document.title' }), { name: 'AbortError' });
  assert.ok(!sent.mock.calls.some(c => c.arguments[1] === 'Runtime.evaluate'));
});

test('导航等待中接管后立即解除标签页更新监听', { timeout: 2500 }, async t => {
  const ctx = fixture(t);
  t.mock.method(chrome.tabs, 'get', async () => ({ status: 'loading' }));
  const remove = t.mock.method(chrome.tabs.onUpdated, 'removeListener', () => {});
  const add = t.mock.method(chrome.tabs.onUpdated, 'addListener', () => ctx.session.abort());
  await assert.rejects(waitForLoad(ctx.tabId, 12000, ctx.session.controller!.signal), { name: 'AbortError' });
  assert.equal(remove.mock.calls[0].arguments[0], add.mock.calls[0].arguments[0]);
});

test('人工介入被停止时不显示验证成功', async t => {
  const ctx = fixture(t);
  const overlays: string[] = [];
  t.mock.method(chrome.scripting, 'executeScript', async ({ args }) => {
    if (args[0] === 'hud_update') overlays.push(args[1].text);
    return [];
  });
  t.mock.method(ctx.session, 'requestHumanIntervention', async () => ctx.session.abort());
  await assert.rejects(humanInterventionTool.run(ctx, { instruction: '请处理验证码' }), { name: 'AbortError' });
  assert.ok(!overlays.some(text => text.includes('验证已完成')));
});

test('文件已下载但接管发生在填入前，不上传到页面', async t => {
  const ctx = fixture(t);
  ctx.session.cfg.safety.confirmUpload = false;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(init.signal, ctx.session.controller!.signal);
    ctx.session.abort();
    return new Response('fixture');
  });
  const inject = t.mock.method(chrome.scripting, 'executeScript', async () => []);
  const upload = pageTools.find(t => t.name === 'file_upload')!;
  await assert.rejects(upload.run(ctx, { url: 'https://example.test/file', ref: '2' }), { name: 'AbortError' });
  assert.equal(inject.mock.callCount(), 0);
});

test('实时协作读取正文不启动无法打断的整页滚动', async t => {
  const ctx = fixture(t);
  const calls = t.mock.method(chrome.scripting, 'executeScript', async () => [
    { result: { title: '标题', url: 'https://example.test/', text: '正文' } },
  ]);
  const read = pageTools.find(t => t.name === 'get_page_text')!;
  await ctx.session.live.start('读取正文', async () => {
    await read.run(ctx, { mode: 'smart_scroll' });
  });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(calls.mock.calls[0].arguments[0].target.allFrames, true);
});
