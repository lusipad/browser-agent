import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runTurn } from '../../src/background/agent';
import { Session } from '../../src/background/session';
import { runScheduledSkill } from '../../src/background/scheduler';
import { attachRecipesToSkill, parseSkillJson } from '../../src/background/skillGen';
import { DEFAULT_CONFIG } from '../../src/shared/settings';
import type { StepRecipe } from '../../src/shared/skill';

function scenario(t: TestContext) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const binding = cfg.bindings.find(b => b.id === cfg.defaultBindingId)!;
  cfg.providers.find(p => p.id === binding.providerId)!.apiKey = 'mock-key';
  cfg.sites.allowed = ['example.com'];
  cfg.uiLang = 'zh';
  Object.assign(cfg.advanced, { planning: false, maxRetries: 0, maxIterations: 4 });
  t.mock.method(chrome.storage.sync, 'get', async () => ({ config: cfg }));
  t.mock.method(chrome.storage.local, 'get', async () => ({}));
  const session = new Session(1, cfg);
  session.currentTabId = 10;
  session.visionOverride = false;
  const tab = { url: 'https://example.com/', status: 'complete' };
  t.mock.method(chrome.tabs, 'get', async () => tab);
  const sent: string[] = [];
  const replies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    sent.push(options.body);
    const content = replies.shift();
    if (content === undefined) throw new Error('unexpected request');
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return { cfg, session, tab, sent, replies };
}

function pageState(pageText: string) {
  return [{ result: { meta: { url: 'https://example.com/' }, pageText, elements: [] } }];
}

for (const [name, response] of [['空响应', ''], ['非布尔值', '{"done":"false"}'], ['无效格式', 'not a success']]) {
  test(`runTurn: 校验器${name}不能判定成功或重新派发操作`, async t => {
    const { session, cfg, replies, sent } = scenario(t);
    cfg.advanced.planning = true;
    replies.push('SUCCESS: 提交成功', '已经提交', response);
    t.mock.method(chrome.scripting, 'executeScript', async () => pageState('订单列表'));
    const ok = await runTurn(session, '提交订单');
    assert.equal(sent.length, 3);
    assert.ok(!session.timeline.some(item => item.kind === 'info' && item.text.includes('自检通过')));
    assert.ok(session.timeline.some(item => item.kind === 'error'));
    assert.equal(ok, false);
  });
}

test('runTurn: 主模型明确判断完成且给出证据后通过', async t => {
  const { session, cfg, replies, sent } = scenario(t);
  cfg.advanced.planning = true;
  replies.push('SUCCESS: 出现订单号', '已提交', '{"done":true,"reason":"订单号 123 已显示"}');
  t.mock.method(chrome.scripting, 'executeScript', async () => pageState('订单号 123'));
  assert.equal(await runTurn(session, '提交订单'), true);
  assert.match(sent[2], /订单号 123/);
});

test('语义技能按验收条件分段，先核验第 1 步再交付下一步，最后独立核验整项', async t => {
  const { session, sent, replies } = scenario(t);
  session.activeSkill = {
    name: '报表', description: '准备报表', resolvedVars: [],
    steps: [
      { intent: '查询明细', expect: { kind: 'text', value: '查询完成' } },
      { intent: '导出月报', expect: { kind: 'text', value: '导出完成' } },
    ],
    expect: { kind: 'visible', value: '#receipt' },
  };
  const checked: string[] = [];
  t.mock.method(chrome.scripting, 'executeScript', async ({ args }) => {
    if (args[0]?.kind) checked.push(args[0].value);
    return [{ result: true }];
  });
  replies.push('已查到', '已导出');
  assert.equal(await runTurn(session, '运行技能'), true);
  assert.deepEqual(checked, ['查询完成', '导出完成', '#receipt']);
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[0], /导出月报/);
  assert.match(sent[1], /导出月报/);
});

test('语义技能的显式验收条件不能被模型的完成声明覆盖', async t => {
  const { session, sent, replies } = scenario(t);
  session.activeSkill = {
    name: '确认', description: '核验', resolvedVars: [],
    steps: [{ intent: '保存订单' }], expect: { kind: 'visible', value: '#receipt' },
  };
  t.mock.method(chrome.scripting, 'executeScript', async () => [{ result: null }]);
  replies.push('已保存订单', '{"done":true,"reason":"已保存"}');
  assert.equal(await runTurn(session, '运行技能'), false);
  assert.equal(sent.length, 1);
  assert.ok(session.timeline.some(i => i.kind === 'error' && i.text.includes('最终结果')));
});

test('runTurn: 校验器网络异常不可误报成功', async t => {
  const { session, cfg, replies, sent } = scenario(t);
  cfg.advanced.planning = true;
  replies.push('SUCCESS: 出现订单号', '已提交');
  t.mock.method(chrome.scripting, 'executeScript', async () => pageState('订单列表'));
  assert.equal(await runTurn(session, '提交订单'), false);
  assert.equal(sent.length, 3);
  assert.ok(session.timeline.some(item => item.kind === 'error'));
});

function replay(t: TestContext, recipe: StepRecipe) {
  const testCase = scenario(t);
  testCase.session.activeSkill = {
    name: '订单', description: '处理订单', resolvedVars: [], steps: [{ intent: '检查订单', recipe }],
  };
  return testCase;
}

test('runTurn: 禁止访问的网站不派发录制动作', async t => {
  const { session, cfg, sent } = replay(t, { action: 'click', selector: '#save' });
  cfg.sites.blocked = ['example.com'];
  const calls = t.mock.method(chrome.scripting, 'executeScript', async () => [{ result: { ok: true } }]);
  assert.equal(await runTurn(session, '运行技能'), false);
  assert.equal(session.activeSkillStepIndex, 0);
  assert.equal(sent.length, 0);
  assert.ok(calls.mock.calls.every(c => !c.arguments[0].args.includes('#save')));
});

test('runTurn: 录制点击已派发但结果未确认时不重放也不推进', async t => {
  const { session, replies } = replay(t, { action: 'click', selector: '#save' });
  replies.push('{"done":false,"reason":"尚无订单号"}');
  let clicks = 0;
  t.mock.method(chrome.scripting, 'executeScript', async ({ args, func }) => {
    if (func.name === 'locateSkillTarget') return [{ result: { selector: '#save', repaired: false } }];
    if (args.includes('#save')) {
      clicks++;
      return [{ result: { ok: true } }];
    }
    return pageState('订单列表');
  });
  assert.equal(await runTurn(session, '运行技能'), false);
  assert.equal(clicks, 1);
  assert.equal(session.activeSkillStepIndex, 0);
  assert.ok(session.timeline.some(item => item.kind === 'error'));
});

test('runTurn: 录制导航落到非目标页不能推进', async t => {
  const { session, tab } = replay(t, { action: 'navigate', urlTemplate: 'https://example.com/orders' });
  const tabs = chrome.tabs as any;
  tabs.update = async () => { tab.url = 'https://example.com/login'; };
  t.after(() => { delete tabs.update; });
  assert.equal(await runTurn(session, '运行技能'), false);
  assert.equal(session.activeSkillStepIndex, 0);
});

test('runTurn: 目标标签已完成导航时可直接确认', async t => {
  const { session, sent } = replay(t, { action: 'navigate', urlTemplate: 'https://example.com' });
  assert.equal(await runTurn(session, '运行技能'), true);
  assert.equal(session.activeSkillStepIndex, 1);
  assert.equal(sent.length, 0);
});

test('runScheduledSkill: 已验证部分步骤但耗尽预算不能报告成功', async t => {
  const { cfg } = scenario(t);
  cfg.advanced.maxIterations = 1;
  const skill = parseSkillJson(JSON.stringify({ name: '订单', steps: [{ intent: '打开首页' }, { intent: '提交订单' }] }));
  skill.steps[0].recipe = { action: 'navigate', urlTemplate: 'https://example.com/' };
  const saved = { config: cfg, ['skill:' + skill.id]: skill };
  t.mock.method(chrome.storage.sync, 'get', async () => saved);
  t.mock.method(chrome.storage.sync, 'set', async obj => { Object.assign(saved, obj); });
  t.mock.method(chrome.storage.local, 'set', async () => {});
  t.mock.method(chrome.tabs, 'create', async () => ({ id: 10 }));
  const windows = chrome.windows as any;
  const originalGetAll = windows.getAll;
  windows.getAll = async () => [{ id: 1 }];
  t.after(() => { windows.getAll = originalGetAll; });
  assert.equal(await runScheduledSkill(skill.id), false);
  assert.equal(saved['skill:' + skill.id].schedule?.lastStatus, 'fail');
});

test('无人值守运行不等待侧边栏审批，也不覆盖窗口聊天记录', async t => {
  const storage = chrome.storage as any;
  const original = storage.session;
  const write = t.mock.fn(async () => {});
  storage.session = { set: write };
  t.after(() => { storage.session = original; });
  const session = new Session(1, DEFAULT_CONFIG, true);
  await session.persist();
  assert.equal(write.mock.callCount(), 0);
  assert.equal(await session.requestApproval({ title: '授权', description: '访问站点' }), 'deny');
  await assert.rejects(session.requestHumanIntervention({ hint: '请输入验证码' }));
});

test('attachRecipesToSkill: 合并步骤后不按错误的下标绑定点击配方', () => {
  const skill = parseSkillJson(JSON.stringify({ name: '保存', steps: [{ intent: '选择文件并保存' }] }));
  const page = { title: '文档', url: 'https://example.com/', timestamp: 1 };
  const result = attachRecipesToSkill(skill, [
    { ...page, type: 'click', target: { tag: 'button', selector: '#choose' } },
    { ...page, type: 'click', target: { tag: 'button', selector: '#save' } },
  ]);
  assert.equal(result.steps[0].recipe, undefined);
});
