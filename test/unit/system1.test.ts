import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatStateForSystem1,
  parseSystem1Response,
  executeSystem1Decision,
  executeFastAction,
  type System1Element,
} from '../../src/system1';
import { DEFAULT_CONFIG, mergeConfig } from '../../src/shared/settings';
import { extractLocalSecrets, mergeLocalSecrets } from '../../src/shared/syncStorage';

const mockElements: System1Element[] = [
  { ref: '1', role: 'button', name: 'Submit', inView: true },
  { ref: '2', role: 'textbox', name: 'Search', inView: true },
  { ref: '3', role: 'link', name: 'Next Page', inView: false },
];

test('快决策只允许页面当前可滚动的方向，拒绝未提供的动作', async t => {
  const actions: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const { questions } = JSON.parse(init.body as string);
    actions.push(Object.keys((questions.operation ?? questions.action).criteria).filter(k => k.startsWith('SCROLL')));
    return Response.json({ answers: { operation: { choice: 'SCROLL_DOWN', confidence: 0.99 } } });
  });
  for (const provider of ['decido-web', 'google-decision', 'typesafe'] as const) {
    const cfg = { ...DEFAULT_CONFIG.system1!, provider };
    for (const [scrollY, scrollMax] of [[0, 0], [0, 100], [100, 100]]) {
      const result = await executeSystem1Decision(cfg, { goal: '查找筛选项', elements: mockElements, scrollY, scrollMax });
      assert.equal(result.action, scrollY === scrollMax ? 'BLOCKED' : 'SCROLL_DOWN');
    }
    assert.deepEqual(actions.splice(0), [[], ['SCROLL_DOWN'], ['SCROLL_UP']]);
  }
});

test('formatStateForSystem1: 完整拼接目标、页面元信息与元素索引表', () => {
  const formatted = formatStateForSystem1({
    goal: 'Click Submit button',
    elements: mockElements,
    pageUrl: 'https://example.com/form',
    pageTitle: 'Example Form',
    stepContext: 'Step 1: fill and submit',
  });

  assert.ok(formatted.includes('Goal: Click Submit button'));
  assert.ok(formatted.includes('URL: https://example.com/form'));
  assert.ok(formatted.includes('Title: Example Form'));
  assert.ok(formatted.includes('Context: Step 1: fill and submit'));
  assert.ok(formatted.includes('[1] <button> "Submit"'));
  assert.ok(formatted.includes('[2] <textbox> "Search"'));
  assert.ok(formatted.includes('[3] <link> "Next Page" (offscreen)'));
});

test('parseSystem1Response: 解析 TypeSafe Jev 格式 (decisions)', () => {
  const raw = {
    decisions: {
      action: { choice: 'CLICK', score: 0.95 },
      target: { choice: '1', score: 0.91 },
    },
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'CLICK');
  assert.equal(parsed.targetRef, '1');
  assert.equal(parsed.confidence, 0.91);
});

test('parseSystem1Response: 解析扁平结构 (Laya / jev-ultrafast)', () => {
  const raw = {
    action: 'SCROLL_DOWN',
    confidence: 0.88,
    rationale: 'Content below viewport',
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'SCROLL_DOWN');
  assert.equal(parsed.confidence, 0.88);
  assert.equal(parsed.rationale, 'Content below viewport');
});

test('parseSystem1Response: 解析 TYPE_TEXT 与指定输入内容', () => {
  const raw = {
    action: 'TYPE_TEXT',
    ref: '2',
    text: 'DeepSeek',
    confidence: 0.94,
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'TYPE_TEXT');
  assert.equal(parsed.targetRef, '2');
  assert.equal(parsed.text, 'DeepSeek');
  assert.equal(parsed.confidence, 0.94);
});

test('parseSystem1Response: 未知引用或目标不支持对应操作时拒绝执行', () => {
  const raw = {
    action: 'CLICK',
    ref: '999', // 不在 mockElements 中
    confidence: 0.95,
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'BLOCKED');
  assert.equal(parsed.confidence, 0);
  assert.equal(parseSystem1Response({ ...raw, action: 'TYPE_TEXT', ref: '1' }, mockElements).action, 'BLOCKED');
  assert.equal(parseSystem1Response({ ...raw, action: 'SELECT', ref: '2' }, mockElements).action, 'BLOCKED');
});

test('parseSystem1Response: WAIT 和 DONE 不引用无关的目标得分', () => {
  for (const action of ['WAIT', 'DONE']) {
    const res = parseSystem1Response({ answers: {
      action: { choice: action, confidence: 0.99 },
      target: { choice: '999', confidence: 0.1 },
    } }, mockElements);
    assert.equal(res.confidence, 0.99);
    assert.equal(res.targetRef, undefined);
  }
});

test('parseSystem1Response: 缺失或非法分数拒绝执行，低分不因坐标或概率而抬升', () => {
  for (const confidence of [undefined, NaN, Infinity, -1, 1.2]) {
    const res = parseSystem1Response({ answers: {
      action: { choice: 'CLICK', confidence: 0.95 },
      target: { choice: '1', confidence },
    } }, mockElements);
    assert.equal(res.action, 'BLOCKED');
    assert.equal(res.confidence, 0);
  }
  const res = parseSystem1Response({ action: 'CLICK', coordinate: [20, 30], confidence: 0.1 }, mockElements);
  assert.equal(res.confidence, 0.1);
  const low = parseSystem1Response({ answers: {
    action: { choice: 'CLICK', confidence: 0.1, probabilities: { CLICK: 0.98 } },
    click_target: { choice: '1', confidence: 0.9 },
  } }, mockElements);
  assert.equal(low.confidence, 0.1);
});

test('parseSystem1Response: 未知动作回退至 BLOCKED', () => {
  const raw = {
    action: 'UNKNOWN_OP',
    confidence: 0.99,
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'BLOCKED');
});

test('executeSystem1Decision: 请求 TypeSafe 端点并携带 API Key', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: any;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        decisions: {
          action: { choice: 'CLICK', score: 0.93 },
          target: { choice: '1', score: 0.9 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    const res = await executeSystem1Decision(
      {
        enabled: true,
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai/v1',
        apiKey: 'test-ts-key',
        model: 'jev',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      {
        goal: 'Submit the form',
        elements: mockElements,
        pageUrl: 'https://example.com',
      },
    );

    assert.equal(capturedUrl, 'https://api.typesafe.ai/v1/systemone');
    assert.equal(capturedHeaders['Authorization'], 'Bearer test-ts-key');
    assert.equal(capturedBody.model, 'jev-1.16.0');
    assert.equal(res.model, undefined, '服务端未回传模型版本时不使用请求值冒充');
    assert.deepEqual(Object.keys(capturedBody.questions.type_target.criteria), ['2', 'none']);
    assert.equal(capturedBody.questions.select_target, undefined);
    assert.equal(capturedBody.questions.action.criteria.SELECT, undefined);
    assert.equal(res.action, 'CLICK');
    assert.equal(res.targetRef, '1');
    assert.equal(res.confidence, 0.9);
    assert.ok(typeof res.latencyMs === 'number');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executeSystem1Decision: 请求 Laya 本地端点 (无需 API Key)', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    return new Response(
      JSON.stringify({
        action: 'SCROLL_DOWN',
        confidence: 0.85,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    const res = await executeSystem1Decision(
      {
        enabled: true,
        provider: 'laya-local',
        baseUrl: 'http://localhost:8000/v1',
        apiKey: '',
        model: 'laya-modernbert-large',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      {
        goal: 'Scroll to find reviews',
        elements: mockElements,
      },
    );

    assert.equal(capturedUrl, 'http://localhost:8000/v1/decision');
    assert.equal(capturedHeaders['Authorization'], undefined);
    assert.equal(res.action, 'SCROLL_DOWN');
    assert.equal(res.confidence, 0.85);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('settings: mergeConfig 正确载入与默认合并 system1 配置', () => {
  const merged = mergeConfig({
    system1: {
      enabled: true,
      provider: 'laya-local',
      minConfidence: 0.75,
    },
  });

  assert.equal(merged.system1?.enabled, true);
  assert.equal(merged.system1?.provider, 'laya-local');
  assert.equal(merged.system1?.minConfidence, 0.75);
  // 未覆写的字段回退默认
  assert.equal(merged.system1?.model, 'laya-modernbert-large');
  assert.equal(merged.system1?.maxConsecutiveFastSteps, 8);
});

test('syncStorage: extractLocalSecrets 隔离 system1 API Key 并成功合并还原', () => {
  const config = mergeConfig({
    system1: {
      enabled: true,
      provider: 'typesafe',
      apiKey: 'secret-typesafe-key-123',
    },
    sync: {
      enabled: true,
      syncApiKeys: false,
    },
  });

  const { sanitized, secrets } = extractLocalSecrets(config);
  // 云同步配置中应被脱敏隔离
  assert.equal(sanitized.system1?.apiKey, '');
  assert.equal(secrets['__system1__'], 'secret-typesafe-key-123');

  // 本地还原应重新合并回原密钥
  const restored = mergeLocalSecrets(sanitized, secrets);
  assert.equal(restored.system1?.apiKey, 'secret-typesafe-key-123');
});

test('executeSystem1Decision: 空或裸写 "jev" 时固定为 1.16.0，保留明确的旧版本', async () => {
  let capturedBody: any;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init?.body as string);
    return new Response(
      JSON.stringify({
        action: 'CLICK',
        target: '1',
        confidence: 0.9,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    // 1. 测试裸写 "jev"
    await executeSystem1Decision(
      {
        enabled: true,
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai/v1',
        apiKey: 'ts-key',
        model: 'jev',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      { goal: 'Submit', elements: mockElements },
    );
    assert.equal(capturedBody.model, 'jev-1.16.0');

    // 2. 测试留空 ""
    await executeSystem1Decision(
      {
        enabled: true,
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai/v1',
        apiKey: 'ts-key',
        model: '',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      { goal: 'Submit', elements: mockElements },
    );
    assert.equal(capturedBody.model, 'jev-1.16.0');

    // 3. 测试明确版本 "jev-1.13.0"
    await executeSystem1Decision(
      {
        enabled: true,
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai/v1',
        apiKey: 'ts-key',
        model: 'jev-1.13.0',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      { goal: 'Submit', elements: mockElements },
    );
    assert.equal(capturedBody.model, 'jev-1.13.0');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executeSystem1Decision: 外部 signal 中断时及时中止请求', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }) as any;

  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('User Cancel')), 50);

    await assert.rejects(
      () =>
        executeSystem1Decision(
          {
            enabled: true,
            provider: 'typesafe',
            baseUrl: 'https://api.typesafe.ai/v1',
            apiKey: 'ts-key',
            model: 'jev-latest',
            minConfidence: 0.6,
            maxConsecutiveFastSteps: 8,
          },
          { goal: 'Abort test', elements: mockElements },
          controller.signal,
        ),
      /Abort/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test('formatStateForSystem1: 支持附加 screenshot 标识', () => {
  const formatted = formatStateForSystem1({
    goal: 'Click Submit button',
    elements: mockElements,
    screenshot: 'data:image/jpeg;base64,dummy...',
  });
  assert.ok(formatted.includes('Goal: Click Submit button'));
  assert.ok(formatted.includes('Screenshot: page_screenshot'));
});

test('executeSystem1Decision: Jev 图片为非 Data URL 的资产对象，按明确视觉目标提问', async () => {
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: any;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        decisions: {
          action: { choice: 'CLICK', score: 0.95 },
          target: { choice: '1', score: 0.91 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    const res = await executeSystem1Decision(
      {
        enabled: true,
        provider: 'typesafe',
        baseUrl: 'https://api.typesafe.ai/v1',
        apiKey: 'test-ts-key',
        model: 'jev-latest',
        visionEnabled: true,
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      {
        goal: 'Submit the form',
        elements: mockElements,
        screenshot: 'data:image/jpeg;base64,AA==',
        screenshotWidth: 1000,
        screenshotHeight: 800,
      },
    );

    assert.equal(capturedHeaders['TypeSafe-Danger-Zone-Images'], 'true');
    assert.deepEqual(capturedBody.assets?.page_screenshot, { type: 'image', format: 'jpeg', data_base64: 'AA==' });
    assert.equal(capturedBody.questions.box.type, 'box');
    assert.ok(capturedBody.questions.click_target.criteria.visual);
    assert.ok(capturedBody.state.includes('Screenshot: page_screenshot'));
    assert.equal(res.action, 'CLICK');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executeSystem1Decision: 仅 Jev 明确选择视觉目标时使用当前截图归一化边框和置信度', async (t) => {
  const box = { top: 0.25, bottom: 0.82, left: 0.44, right: 0.84 };
  const answers = {
    action: { choice: 'CLICK', confidence: 0.92 },
    click_target: { choice: 'visual', confidence: 0.91 },
    box: { type: 'box', confidence: 0.84, box },
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ model: 'jev-1.16.0', answers }));
  const cfg = { ...DEFAULT_CONFIG.system1!, visionEnabled: true, model: 'jev-preview' };
  const req = { goal: 'Click the logo', elements: [], screenshot: 'data:image/jpeg;base64,AA==', screenshotWidth: 1000, screenshotHeight: 800 };
  const result = await executeSystem1Decision(cfg, req);
  assert.equal(result.model, 'jev-1.16.0');
  assert.deepEqual(result.coordinate, [640, 428]);
  assert.equal(result.confidence, 0.84);
  assert.equal((await executeSystem1Decision(cfg, { ...req, screenshotWidth: undefined })).action, 'BLOCKED');
  answers.box.confidence = 0.1;
  assert.equal((await executeSystem1Decision(cfg, req)).confidence, 0.1);
  answers.box.box.right = 1.4;
  assert.equal((await executeSystem1Decision(cfg, req)).action, 'BLOCKED');
  answers.box.box.right = 0.84;
  answers.click_target.choice = 'none';
  assert.equal((await executeSystem1Decision(cfg, req)).action, 'BLOCKED');
});

test('executeSystem1Decision: Decido-Web 发送结构化页面和分动作选择题，忽略其他目标', async (t) => {
  const cfg = { ...DEFAULT_CONFIG.system1!, provider: 'decido-web' as const, model: '', baseUrl: 'http://127.0.0.1:8146/v1' };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8146/v1/systemone');
    const { state, model, questions, assets } = JSON.parse(init.body as string);
    assert.equal(model, 'decido-ai/decido-web-3-fast');
    assert.equal(assets, undefined);
    assert.deepEqual(state.page, { url: 'https://example.com', title: '商品页', text: '搜索商品' });
    assert.equal(state.recent_actions[0].action, '首页');
    assert.deepEqual(state.elements[0], { index: '1', label: 'Submit', role: 'button', value: '', operations: ['CLICK'] });
    assert.equal(questions.operation.instructions.goal, '搜索商品');
    assert.ok(questions.type_text_target.criteria['2'].element.includes('Search'));
    assert.equal(questions.type_text_target.criteria['1'], undefined);
    assert.equal(questions.type_text_target.instructions.operation, 'TYPE_TEXT');
    assert.equal(questions.type_text_target.instructions.goal, '搜索商品');
    assert.ok(questions.type_text_target.criteria.none, 'Decido 内层计算至少需要两个候选项');
    assert.ok(state.elements[1].operations.includes('TYPE_TEXT'));
    return Response.json({ text: '忽略模型附赠的未授权输入', answers: {
      operation: { choice: 'TYPE_TEXT', confidence: 0.93 },
      type_text_target: { choice: '2', confidence: 0.91 },
      click_target: { choice: '1', confidence: 0.1 },
    } });
  });
  const result = await executeSystem1Decision(cfg, {
    goal: '搜索商品', elements: mockElements, pageUrl: 'https://example.com', pageTitle: '商品页',
    pageText: '搜索商品', recentActions: ['首页'], screenshot: 'data:image/png;base64,AA==',
  });
  assert.equal(result.action, 'TYPE_TEXT');
  assert.equal(result.targetRef, '2');
  assert.equal(result.text, undefined);
  assert.equal(result.confidence, 0.91);
});

test('executeSystem1Decision: 三家仅接受已提供的下拉选项，保留独立 option 的点击', async (t) => {
  const elements = [
    { ref: '7', role: 'select', name: '颜色', options: [{ value: '', label: '请选择' }, { value: 'B', label: '蓝色' }] },
    { ref: '8', role: 'option', name: '展开的独立选项' },
  ];
  let choice = '7:2';
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const { state, questions } = JSON.parse(init.body as string);
    const decido = !!questions.operation;
    assert.ok(questions.select_target.criteria['7:2']);
    assert.equal(questions.select_target.criteria['7:1'], undefined);
    assert.equal(questions.click_target.criteria['7'], undefined);
    if (decido) {
      assert.deepEqual(state.elements[0].operations, ['SELECT']);
      assert.equal(state.elements[0].options[0].index, '7:2');
    }
    return Response.json({ answers: {
      [decido ? 'operation' : 'action']: { choice: 'SELECT', confidence: 0.94 },
      select_target: { choice, confidence: 0.9 },
    }, text: '伪造的值' });
  });
  for (const provider of ['typesafe', 'google-decision', 'decido-web'] as const) {
    const cfg = { ...DEFAULT_CONFIG.system1!, provider, model: '' };
    const req = { goal: '选择蓝色', elements };
    choice = '7:2';
    const res = await executeSystem1Decision(cfg, req);
    assert.deepEqual([res.action, res.targetRef, res.text], ['SELECT', '7', 'B']);
    for (choice of ['7', '7:1', '7:3', '8:2']) {
      assert.equal((await executeSystem1Decision(cfg, req)).action, 'BLOCKED');
    }
  }
  assert.equal(parseSystem1Response({ action: 'CLICK', ref: '8', confidence: 0.9 }, elements).action, 'CLICK');
});

test('executeSystem1Decision: 显式 combobox 的原生下拉按选项执行，截断后的值不可选', async (t) => {
  const options = Array.from({ length: 255 }, (_, i) => ({ value: String(i), label: '选项' + i }));
  const elements = [{ ref: '1', role: 'combobox', name: '选项', options }];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8146/v1/systemone');
    const { questions, state } = JSON.parse(init.body as string);
    assert.equal(Object.keys(questions.select_target.criteria).length, 255);
    assert.equal(questions.select_target.criteria['1:255'], undefined);
    assert.deepEqual(state.elements[0].operations, ['SELECT']);
    return Response.json({ answers: {
      operation: { choice: 'SELECT', confidence: 1 },
      select_target: { choice: '1:255', confidence: 1 },
    } });
  });
  const cfg = { ...DEFAULT_CONFIG.system1!, provider: 'decido-web' as const, model: '', baseUrl: 'http://127.0.0.1:8146' };
  const res = await executeSystem1Decision(cfg, { elements, goal: '选项254' });
  assert.equal(res.action, 'BLOCKED');
  assert.equal(res.text, undefined);
});

test('parseSystem1Response: 兼容传统像素坐标边框与点击中心', () => {
  // 测试数组 [ymin, xmin, ymax, xmax] 格式
  const raw1 = {
    decisions: {
      action: { choice: 'CLICK', score: 0.92 },
      box: { choice: [100, 200, 200, 400] },
    },
  };
  const parsed1 = parseSystem1Response(raw1, mockElements);
  assert.equal(parsed1.action, 'CLICK');
  assert.deepEqual(parsed1.coordinate, [300, 150]); // x = (200+400)/2, y = (100+200)/2
  assert.deepEqual(parsed1.box, { x: 300, y: 150, w: 200, h: 100 });
  assert.ok(parsed1.confidence >= 0.7);

  // 测试对象 { left, top, right, bottom } 格式
  const raw2 = {
    action: 'CLICK',
    box: { left: 50, top: 100, right: 150, bottom: 300 },
    confidence: 0.9,
  };
  const parsed2 = parseSystem1Response(raw2, mockElements);
  assert.deepEqual(parsed2.coordinate, [100, 200]);
});

test('parseSystem1Response: 解析 Google Decisions API 格式 (answers, choice, probabilities, confidence: high)', () => {
  const raw = {
    answers: {
      action: {
        type: 'choice',
        choice: 'CLICK',
        confidence: 'high',
        probabilities: { CLICK: 0.96, SCROLL_DOWN: 0.04 },
      },
      target: {
        type: 'choice',
        choice: '1',
        confidence: 'high',
        probabilities: { '1': 0.94, '2': 0.06 },
      },
    },
  };
  const parsed = parseSystem1Response(raw, mockElements);
  assert.equal(parsed.action, 'CLICK');
  assert.equal(parsed.targetRef, '1');
  assert.equal(parsed.confidence, 0.94);
});

test('executeSystem1Decision: Google API Key 只放在 x-goog-api-key，保留一代模型', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: any;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        answers: {
          action: { choice: 'CLICK', confidence: 'high', probabilities: { CLICK: 0.95 } },
          target: { choice: '1', confidence: 'high', probabilities: { '1': 0.92 } },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    const res = await executeSystem1Decision(
      {
        enabled: true,
        provider: 'google-decision',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeKey',
        model: 'gemini-decision-1',
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      {
        goal: 'Click Submit',
        elements: mockElements,
        pageUrl: 'https://example.com',
      },
    );

    assert.ok(capturedUrl.startsWith('https://generativelanguage.googleapis.com/v1beta/decisions'));
    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(capturedHeaders['x-goog-api-key'], 'AIzaSyFakeKey');
    assert.equal(capturedBody.model, 'gemini-decision-1');
    assert.ok(capturedBody.questions.action);
    assert.ok(capturedBody.questions.click_target);
    assert.equal(typeof capturedBody.input, 'string');
    assert.equal(res.action, 'CLICK');
    assert.equal(res.targetRef, '1');
    assert.equal(res.confidence, 0.92);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executeSystem1Decision: Google Decision 2 图文输入和单按钮的拒绝选项', async () => {
  let capturedBody: any;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        answers: {
          action: { choice: 'CLICK', confidence: 0.99 },
          click_target: { choice: '1', confidence: 0.96 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as any;

  try {
    const res = await executeSystem1Decision(
      {
        enabled: true,
        provider: 'google-decision',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeKey',
        model: '',
        visionEnabled: true,
        minConfidence: 0.6,
        maxConsecutiveFastSteps: 8,
      },
      {
        goal: 'Click Submit',
        elements: [mockElements[0]],
        screenshot: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      },
    );

    assert.ok(Array.isArray(capturedBody.input));
    assert.equal(capturedBody.input.length, 2);
    assert.equal(capturedBody.model, 'gemini-decision-2');
    assert.deepEqual(Object.keys(capturedBody.questions.click_target.criteria), ['1', 'none']);
    assert.equal(capturedBody.input[0].type, 'text');
    assert.ok(capturedBody.input[0].text.includes('Click Submit'));
    assert.equal(capturedBody.input[1].type, 'image');
    assert.equal(capturedBody.input[1].mime_type, 'image/png');
    assert.ok(capturedBody.input[1].data.startsWith('iVBORw0K'));
    assert.equal(res.action, 'CLICK');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
