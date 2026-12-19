import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../../src/background/session';
import { DEFAULT_CONFIG } from '../../src/shared/settings';
import { runTurn } from '../../src/background/agent';
import { executeToolUse, registerTools } from '../../src/background/tools/registry';
import { browserTools } from '../../src/background/tools/browser';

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
