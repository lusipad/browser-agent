import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../../src/background/session';
import { DEFAULT_CONFIG } from '../../src/shared/settings';
import { runTurn } from '../../src/background/agent';
import { executeToolUse, registerTools } from '../../src/background/tools/registry';
import { browserTools } from '../../src/background/tools/browser';

test('手动停止会要求侧栏丢弃在途语音，语音停止任务时保持聆听', async t => {
  const session = new Session(1, DEFAULT_CONFIG);
  const events = t.mock.method(session, 'emit', () => {});
  for (const spoken of [true, false]) {
    await session.live.start('查询进度', async () => session.live.control('pause'));
    session.live.control('stop', undefined, spoken);
    const endings = events.mock.calls.filter(call => call.arguments[0].type === 'live_stopped');
    assert.equal(endings.length, spoken ? 0 : 1);
    assert.equal(session.live.state.phase, 'idle');
  }
});

test('WebMCP 与本地视觉在自动模式下仍需当前预览的明确确认', async t => {
  const s = new Session(1, DEFAULT_CONFIG);
  let clicked = 0;
  const task = s.live.start('测试页面工具', async () => {
    s.controller = new AbortController();
    await s.live.preview(null, '调用网页工具', {}, true);
    clicked++;
  });
  await t.waitFor(() => assert.equal(s.live.state.phase, 'preview'));
  const pending = s.live.state;
  s.live.control('confirm', 'stale');
  assert.equal(clicked, 0);
  s.live.control('confirm', pending.previewId);
  await task;
  assert.equal(pending.requiresConfirm, true);
  assert.equal(clicked, 1);
  assert.equal(s.live.state.mode, 'auto');
  assert.equal(s.live.state.phase, 'idle');
});

test('只有本次预览能放行，取消后迟到的确认不生效', async t => {
  const session = new Session(1, DEFAULT_CONFIG);
  const live = session.live;
  live.setMode('confirm');
  let executed = 0;
  const task = live.start('关闭标签', async () => {
    session.controller = new AbortController();
    await live.preview(null, '关闭标签');
    executed++;
  });
  await t.waitFor(() => assert.equal(live.state.phase, 'preview'));
  const id = live.state.previewId;
  assert.ok(id);
  live.control('confirm', 'other');
  live.control('stop');
  live.control('confirm', id);
  await task;
  assert.equal(live.state.phase, 'idle');
  assert.equal(executed, 0);
});

test('改口等待旧轮次退出，仅执行最后一条新指令', async () => {
  const live = new Session(1, DEFAULT_CONFIG).live;
  const tasks: string[] = [];
  const end = Promise.withResolvers<void>();
  const task = live.start('原指令', async goal => {
    tasks.push(goal);
    await end.promise;
  });
  live.steer('先选红色');
  live.steer('改选蓝色');
  assert.deepEqual(tasks, ['原指令']);
  end.resolve();
  await task;
  assert.deepEqual(tasks, ['原指令', '改选蓝色']);
  assert.equal(live.state.phase, 'idle');
});

test('只引导拦住不依赖标签页的主模型工具，确认消息不能新建标签页', async t => {
  registerTools(browserTools);
  const session = new Session(1, DEFAULT_CONFIG);
  const create = t.mock.method(chrome.tabs, 'create', async () => ({ id: 1 }));
  session.live.setMode('guide');
  const task = session.live.start('打开空白页', async () => {
    session.controller = new AbortController();
    await executeToolUse(session, { type: 'tool_use', id: 'call', name: 'tabs_create', input: {} });
  });
  await t.waitFor(() => assert.equal(session.live.state.phase, 'guiding'));
  session.live.control('confirm', session.live.state.previewId);
  session.live.control('takeover');
  await task;
  assert.equal(create.mock.callCount(), 0);
  assert.equal(session.live.state.phase, 'takeover');
});

test('只引导也拦住技能重放，不写入表单', async t => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.system1!.enabled = true;
  cfg.sites.allowed = ['shop.test'];
  const session = new Session(1, cfg);
  session.currentTabId = 5;
  session.activeSkill = { name: '订单', description: '查订单', resolvedVars: [],
    steps: [{ intent: '输入单号', recipe: { action: 'input', selector: '#order', valueTemplate: 'A101' } }] };
  const url = 'https://shop.test/';
  t.mock.method(chrome.storage.sync, 'get', async () => ({ config: cfg }));
  t.mock.method(chrome.tabs, 'get', async () => ({ id: 5, windowId: 1, url, active: true }));
  const commands: string[] = [];
  t.mock.method(chrome.scripting, 'executeScript', async ({ args, func }) => {
    if (func.name === 'locateSkillTarget') return [{ result: { selector: '#order', repaired: false } }];
    commands.push(args[0]);
    return [{ result: args[0] === 'live_target' ? { valid: true, meta: { url }, label: '单号' } : { ok: true } }];
  });
  session.live.setMode('guide');
  const task = session.live.start('查订单', async goal => { await runTurn(session, goal); });
  await t.waitFor(() => assert.equal(session.live.state.phase, 'guiding'));
  session.live.control('stop');
  await task;
  assert.equal(session.activeSkillStepIndex, 0);
  assert.deepEqual(commands, ['live_target', 'live_show', 'live_hide']);
});

test('已派发且未核实的任务不能跨后台重启重放，改口的新目标仍能执行', async () => {
  const { live } = new Session(1, DEFAULT_CONFIG);
  const tasks: [string, boolean][] = [];
  await live.start('提交一次', async goal => {
    tasks.push([goal, live.pendingTabId != null]);
    if (tasks.length === 1) {
      live.pendingTabId = 5;
      live.control('takeover');
    }
  });
  assert.deepEqual(live.checkpoint(), { mode: 'auto' });
  live.steer('读取回执');
  assert.deepEqual(tasks, [['提交一次', false], ['读取回执', false]]);
});

test('后台回收后无法还原框选上下文，不把本机问题恢复为普通任务', async t => {
  const s = new Session(1, DEFAULT_CONFIG);
  await s.live.start('读取本机编号', async () => s.live.control('pause'), false);
  assert.equal(s.live.state.phase, 'paused');
  const saved = s.live.checkpoint();
  assert.deepEqual(saved, { mode: 'auto' });
  const restored = new Session(1, DEFAULT_CONFIG);
  const restart = t.mock.fn(async () => {});
  restored.live.restore(saved, restart);
  restored.live.control('resume');
  assert.equal(restart.mock.callCount(), 0);
});

test('后台恢复只保留暂停的目标与模式，不恢复旧确认和动作', async t => {
  const storage = chrome.storage as any;
  const original = storage.session;
  let saved = {};
  storage.session = { set: async data => { saved = data; }, get: async () => saved };
  t.after(() => { storage.session = original; });
  const s = new Session(1, DEFAULT_CONFIG);
  s.live.setMode('confirm');
  await s.live.start('查订单', async () => s.live.control('pause'));
  await s.persist();
  const restart = t.mock.fn(async () => {});
  const restored = await Session.restore(1, DEFAULT_CONFIG, restart);
  assert.equal(restored.live.state.mode, 'confirm');
  assert.equal(restored.live.state.phase, 'paused');
  assert.equal(restored.live.state.previewId, undefined);
  assert.equal(restart.mock.callCount(), 0);
  restored.live.control('resume');
  assert.equal(restart.mock.calls[0].arguments[1], '查订单');
});
