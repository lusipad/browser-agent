import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDemonstratedTrajectory } from '../../src/background/recorder';
import { attachRecipesToSkill, parseSkillJson } from '../../src/background/skillGen';
import { resolveSkillSteps, type Skill } from '../../src/shared/skill';
import { WebBridgeClient } from '../../src/background/webbridge';
import type { DemonstratedAction, AppConfig } from '../../src/shared/types';
import { Session } from '../../src/background/session';

function mockConfig(): AppConfig {
  return {
    version: 2,
    providers: [{ id: 'p', name: 'P', baseUrl: 'http://p/v1', apiKey: 'k' }],
    models: [{ id: 'm', label: 'M', vision: true }],
    bindings: [{ id: 'p/m', modelId: 'm', providerId: 'p', apiModelName: 'm' }],
    defaultBindingId: 'p/m',
    safety: { allowAllSites: false, confirmNewSite: true, confirmPassword: true, confirmJavascript: true, confirmUpload: true },
    advanced: {
      maxIterations: 100,
      maxImagesKept: 4,
      maxContextTokens: 96000,
      screenshotMaxWidth: 1366,
      jpegQuality: 80,
      temperature: null,
      maxTokens: 4096,
      autoScreenshot: true,
      requestTimeoutMs: 180000,
      maxRetries: 2,
      setOfMarks: true,
      planning: true,
      enableJavascriptTool: false,
    },
    webbridge: {
      enabled: false,
      url: 'ws://127.0.0.1:10086/ws',
    },
    uiLang: 'auto',
    sites: { allowed: [], blocked: [] },
  };
}

test('formatDemonstratedTrajectory: 包含 selector 与多层定位信息', () => {
  const actions: DemonstratedAction[] = [
    {
      type: 'click',
      url: 'https://example.com',
      title: 'Example',
      timestamp: Date.now(),
      target: {
        tag: 'button',
        text: 'Submit Order',
        selector: '#submit-btn',
        rect: { x: 100, y: 200, w: 80, h: 32 },
        point: [140, 216],
      },
    },
  ];

  const traj = formatDemonstratedTrajectory(actions);
  assert.ok(traj.includes('#submit-btn'));
  assert.ok(traj.includes('Submit Order'));
  assert.ok(traj.includes('Click button'));
});

test('attachRecipesToSkill: 将录制动作与技能步骤关联生成 StepRecipe', () => {
  const rawSkillJson = JSON.stringify({
    name: 'Search Product',
    description: 'Search product in store',
    icon: '🔍',
    variables: [{ name: 'keyword', label: '关键词', default: 'laptop' }],
    steps: [
      { intent: 'Navigate to store', url: 'https://store.example.com' },
      { intent: 'Type {{keyword}} into search box' },
      { intent: 'Click search button' },
    ],
  });

  const parsed = parseSkillJson(rawSkillJson);
  const actions: DemonstratedAction[] = [
    {
      type: 'navigate',
      url: 'https://store.example.com',
      title: 'Store',
      timestamp: 1,
    },
    {
      type: 'input',
      url: 'https://store.example.com',
      title: 'Store',
      timestamp: 2,
      target: { tag: 'input', selector: 'input[name="q"]', point: [200, 50] },
      value: '{{keyword}}',
    },
    {
      type: 'click',
      url: 'https://store.example.com',
      title: 'Store',
      timestamp: 3,
      target: { tag: 'button', selector: '#search-submit-btn', point: [250, 50] },
    },
  ];

  const equipped = attachRecipesToSkill(parsed, actions);
  assert.equal(equipped.steps.length, 3);
  assert.equal(equipped.steps[0].recipe?.action, 'navigate');
  assert.equal(equipped.steps[1].recipe?.action, 'input');
  assert.equal(equipped.steps[1].recipe?.selector, 'input[name="q"]');
  assert.deepEqual(equipped.steps[1].recipe?.point, [200, 50]);
  assert.equal(equipped.steps[2].recipe?.action, 'click');
  assert.equal(equipped.steps[2].recipe?.selector, '#search-submit-btn');
});

test('示教输入绑定当前步骤使用的变量，重放时替换实参而非重复录制值', () => {
  const skill = parseSkillJson(JSON.stringify({
    variables: [{ name: 'other', default: '耳机' }, { name: 'query', default: '耳机' }],
    steps: [{ intent: '搜索 {{query}}' }, { intent: '点击查询' }],
  }));
  const page = { title: '检索', url: 'https://shop.test/', timestamp: 1 };
  attachRecipesToSkill(skill, [
    { ...page, type: 'input', target: { tag: 'input', selector: '#old', placeholder: '关键词' }, value: '耳机' },
    { ...page, type: 'click', target: { tag: 'button', text: '查询', selector: '#go' } },
  ]);
  assert.equal(skill.steps[0].recipe?.valueTemplate, '{{query}}');
  assert.equal(resolveSkillSteps(skill, { query: '键盘' })[0].recipe?.valueTemplate, '键盘');
  assert.equal(skill.steps[0].recipe?.target?.placeholder, '关键词');
  assert.equal(skill.steps[1].recipe?.target?.text, '查询');
});

test('示教不把未绑定的输入、密码或验证码固化成配方', () => {
  const page = { title: '登录', url: 'https://shop.test/', timestamp: 1 };
  const skill = parseSkillJson(JSON.stringify({
    variables: [{ name: 'code', default: '012345' }],
    steps: [{ intent: '输入帐号' }, { intent: '输入密码' }, { intent: '输入 {{code}}' }],
  }));
  attachRecipesToSkill(skill, [
    { ...page, type: 'input', target: { tag: 'input', selector: '#login' }, value: 'private' },
    { ...page, type: 'input', target: { tag: 'input', selector: '#password', isPassword: true }, value: '{{password}}' },
    { ...page, type: 'input', target: { tag: 'input', selector: '#otp', label: '验证码' }, value: '012345' },
  ]);
  assert.ok(skill.steps.every(step => !step.recipe));
});

test('导航配方只采纳能还原录制地址的变量模板', () => {
  const skill = parseSkillJson(JSON.stringify({
    variables: [{ name: 'id', default: '12' }],
    steps: [
      { intent: '打开订单', url: 'https://shop.test/{{id}}' },
      { intent: '查看明细', url: 'https://other.test/' },
    ],
  }));
  attachRecipesToSkill(skill, [
    { type: 'navigate', url: 'https://shop.test/12', title: '订单', timestamp: 1 },
    { type: 'navigate', url: 'https://shop.test/12/details', title: '明细', timestamp: 2 },
  ]);
  assert.equal(skill.steps[0].recipe?.urlTemplate, 'https://shop.test/{{id}}');
  assert.equal(skill.steps[1].recipe?.urlTemplate, 'https://shop.test/12/details');
});

test('技能生成只保留工具或导航已观察到的步骤及最终结果', () => {
  const raw = JSON.stringify({
    variables: [{ name: 'id', default: '12' }],
    steps: [
      { intent: '打开订单', expect: { kind: 'url', value: 'https://shop.test/orders/{{id}}' } },
      { intent: '确认提交', expect: { kind: 'text', value: '已收到邮件' } },
    ],
    expect: { kind: 'text', value: '订单提交完成' },
  });
  const skill = parseSkillJson(raw, undefined, ['https://shop.test/orders/12', '页面确认订单提交完成']);
  assert.equal(skill.steps[0].expect?.value, 'https://shop.test/orders/{{id}}');
  assert.equal(skill.steps[1].expect, undefined);
  assert.deepEqual(skill.expect, { kind: 'text', value: '订单提交完成' });
  const other = parseSkillJson(raw, undefined, ['https://shop.test/orders/123']);
  assert.equal(other.steps[0].expect, undefined, 'URL 前缀无法证明已访问对应订单');
});

test('生成模型不能配置空条件、任意页面选择器或非网页 URL', () => {
  for (const expect of [{ kind: 'text', value: ' ' }, { kind: 'visible', value: 'body' }, { kind: 'url', value: 'about:blank' }]) {
    assert.throws(() => parseSkillJson(JSON.stringify({ steps: [{ intent: '保存', expect }] })));
    assert.throws(() => parseSkillJson(JSON.stringify({ expect })));
  }
});

test('resolveSkillSteps: 变量插值时完整保留并替换 StepRecipe 模板', () => {
  const skill: Skill = {
    id: 's1',
    name: 'Test',
    description: 'desc',
    icon: '⚡',
    version: 1,
    variables: [{ name: 'query', label: '查询词', type: 'string', required: true }],
    steps: [
      {
        intent: '输入 {{query}}',
        recipe: {
          action: 'input',
          selector: '#search-input',
          valueTemplate: 'search for {{query}}',
          point: [100, 20],
        },
      },
    ],
    createdAt: 1,
    updatedAt: 1,
  };

  const resolved = resolveSkillSteps(skill, { query: 'mechanical keyboard' });
  assert.equal(resolved[0].intent, '输入 mechanical keyboard');
  assert.equal(resolved[0].recipe?.valueTemplate, 'search for mechanical keyboard');
  assert.equal(resolved[0].recipe?.selector, '#search-input');
});

test('WebBridgeClient: 状态查询与初始配置更新', () => {
  const cfg = mockConfig();
  const client = new WebBridgeClient(async () => new Session(1, cfg));
  const status = client.getStatus();

  assert.equal(status.status, 'disconnected');
  assert.equal(status.connected, false);
  assert.ok(status.clientId.startsWith('wb_'));
  assert.equal(status.url, 'ws://127.0.0.1:10086/ws');
});

test('WebBridgeClient: 收到 4409 实例冲突时置为 conflict 并触发安全等待', () => {
  const cfg = mockConfig();
  const client = new WebBridgeClient(async () => new Session(1, cfg));
  client.updateConfig(cfg);

  // 模拟触发 handleClose 4409
  (client as any).handleClose(4409, 'daemon is driven by another browser');
  const status = client.getStatus();

  assert.equal(status.status, 'conflict');
  assert.equal(status.connected, false);
  assert.ok(status.lastError?.includes('4409'));

  client.disconnect();
  assert.equal(client.getStatus().status, 'disconnected');
});
