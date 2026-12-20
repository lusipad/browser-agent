// 真实 MV3 后台、原生 WebMCP 和 CDP，模型接口由本地服务器控制。
import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright';

let dir, browser, panel, page, origin, behavior;
const calls = [];
const server = createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(`<!doctype html><style>canvas{position:absolute;left:60vw;top:30vh;width:20vw;height:20vh;background:blue}</style>
      <button>打开订单</button><canvas></canvas><output></output>
      <script>window.events=[];document.addEventListener('click', e => events.push([e.target.tagName,e.isTrusted]));</script>`);
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (req.url.endsWith('/systemone')) {
    calls.push({ route: 'dom', body });
    const open = behavior === 'mixed' && body.state.includes('展开详情');
    const confidence = open || ['dom', 'chooser-failed'].includes(behavior) ? 0.95 : 0.18;
    const action = behavior === 'blocked' ? 'BLOCKED'
      : /^Visible text: .*详情已展开/m.test(body.state) ? 'DONE' : 'CLICK';
    const button = Object.entries(body.questions.click_target.criteria).find(([, label]) => label.includes('打开订单'))?.[0];
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ answers: { action: { choice: action, confidence }, click_target: { choice: button, confidence } } }));
  }
  if (!body.stream) {
    calls.push({ route: 'vision', body });
    if (behavior === 'offline') { res.writeHead(503); return res.end(); }
    const response = behavior === 'read' ? { kind: 'answer', text: 'A102' }
      : behavior === 'bad' ? { kind: 'point', point_2d: [1100, 400], label: '蓝色区域' }
      : behavior === 'point' ? { kind: 'point', point_2d: [700, 400] }
      : { kind: 'point', point_2d: [700, 400], label: '蓝色区域' };
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }] }));
  }
  const web = body.tools?.find(t => t.function.name.startsWith('webmcp_'));
  calls.push({ route: web ? 'webmcp' : 'primary', body });
  if (behavior === 'interrupted' && calls.length === 1) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '上海位于' } }] }) + '\n\n');
    return;
  }
  if (web && behavior === 'chooser-failed') { res.writeHead(400); return res.end('Unsupported tools'); }
  const matched = behavior !== 'mixed' || JSON.stringify(body.messages.at(-1)).includes('查发货状态');
  const delta = behavior.startsWith('batch') ? { tool_calls: [0, 1].map(index => ({
    index, id: 'click' + index, type: 'function',
    function: { name: 'computer', arguments: JSON.stringify(behavior === 'batch-key'
      ? { action: 'key', text: 'Enter' } : { action: 'left_click', coordinate: [20, 14] }) },
  })) } : web && behavior !== 'decline' && matched ? { tool_calls: [{ index: 0, id: 'lookup1', type: 'function',
    function: { name: web.function.name, arguments: JSON.stringify({ code: 'A102' }) } }] }
    : { content: web ? 'NO_MATCH' : '结果为 A102' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
});

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-routing-'));
  await cp('public', dir, { recursive: true });
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  delete manifest.icons;
  delete manifest.action.default_icon;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(dir, 'options.html'), '<title>Test panel</title>');
  await build({ entryPoints: ['src/background/index.ts'], bundle: true, target: 'chrome120', outfile: path.join(dir, 'background.js') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, viewport: null,
    args: ['--enable-blink-features=WebMCP,WebMCPTesting', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  panel = browser.pages()[0];
  await panel.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
  await panel.evaluate(async () => {
    const port = window.port = chrome.runtime.connect({ name: 'panel' });
    window.items = [];
    port.onMessage.addListener(msg => {
      if (msg.type === 'snapshot' || msg.type === 'live_state') window.live = msg.live;
      if (msg.type === 'item_upsert') window.items.push(msg.item);
      if (msg.type === 'text_delta') window.latestDelta = msg.delta;
    });
    port.postMessage({ type: 'hello', windowId: (await chrome.windows.getCurrent()).id });
  });
  await panel.waitForFunction(() => window.live?.phase === 'idle');
});

// 独立标签隔离 CDP 的尺寸覆盖、调试提示条和悬停位置。单个用例内仍可连续多轮。
beforeEach(async () => {
  page = await browser.newPage();
});

const events = () => page.evaluate(() => window.events);
const routes = () => calls.map(c => c.route);
const control = action => panel.evaluate(action => port.postMessage({ type: 'live_control', action, previewId: live.previewId }), action);
async function phase(expected) {
  await panel.waitForFunction(expected => window.items.length && live.phase === expected, expected, { timeout: 6500 }).catch(async () => {
    assert.fail(JSON.stringify(await panel.evaluate(() => [live, items.map(i => i.text || i.summary)])) + ' ' + routes());
  });
}
afterEach(async () => {
  try {
    if (await panel.evaluate(() => live?.phase !== 'idle')) {
      await control('stop');
      await phase('idle');
    }
  } finally {
    await page.close();
  }
});
after(async () => {
  await browser?.close();
  server.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start({ mode = 'auto', site = false, scenario = 'lookup', dom = true, vision = true, planning = false,
                       main = true, text = '点击蓝色区域', region = false, sensitive = false, defer = false } = {}) {
  calls.length = 0;
  behavior = scenario;
  await page.goto(origin + '/test');
  await page.bringToFront();
  if (sensitive) await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type="password" value="secret">'));
  if (site) await page.evaluate(async fail => {
    const ctx = document.modelContext ?? navigator.modelContext;
    await ctx.registerTool({
      name: 'lookup', description: '查询订单编号', annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
      execute: ({ code }) => {
        events.push(['lookup', code]);
        if (fail) throw new Error('lost reply');
        document.querySelector('output').value = '已发货 ' + code;
        return { status: 'shipped', code };
      },
    });
  }, scenario === 'fail');
  await panel.evaluate(async ({ origin, mode, dom, vision, main, text, region, defer, planning }) => {
    const config = {
      uiLang: 'zh', webMcpEnabled: true,
      system1: { enabled: dom, provider: 'typesafe', baseUrl: origin + '/v1', apiKey: 'mock' },
      localVision: { enabled: vision, baseUrl: origin + '/v1', model: 'local-vlm' },
      providers: [{ id: 'mock', name: 'mock', baseUrl: origin + '/v1', apiKey: main ? 'mock' : '' }],
      models: [{ id: 'main', label: 'Main', vision: true }],
      bindings: [{ id: 'main', modelId: 'main', providerId: 'mock', apiModelName: 'main', enabled: true }],
      sites: { allowed: ['127.0.0.1'] },
      advanced: { planning, autoScreenshot: false, maxIterations: 1, maxRetries: 0 },
    };
    await chrome.storage.sync.set({ config });
    window.items = [];
    port.postMessage({ type: 'live_mode', mode });
    if (!defer) port.postMessage({ type: 'send', text, region: region ? { data: 'AQIDBA==', mediaType: 'image/png', w: 80, h: 40, x: 1, y: 1, localOnly: true } : undefined });
  }, { origin, mode, dom, vision, main, text, region, defer, planning });
}

test('打断生成后旧问题不能拼进新指令，保留中断前的回答作为上下文', async () => {
  await start({ dom: false, vision: false, scenario: 'interrupted', text: '介绍上海' });
  await panel.waitForFunction(() => window.latestDelta === '上海位于', null, { timeout: 4000 });
  await control('pause');
  await phase('paused');
  await panel.evaluate(() => port.postMessage({ type: 'steer', text: '改讲北京' }));
  await phase('idle');
  assert.deepEqual(routes(), ['primary', 'primary']);
  const messages = calls[1].body.messages;
  assert.deepEqual(messages.at(-1), { role: 'user', content: '改讲北京' });
  assert.equal(messages.at(-2).role, 'assistant');
  assert.match(messages.at(-2).content, /上海位于[\s\S]*中断/);
});

test('语音闲聊只发精简的对话，不采集页面、不调用工具或校验器', async () => {
  await start({ defer: true, planning: true, site: true });
  await panel.evaluate(() => port.postMessage({ type: 'send', text: '请用一句话介绍上海。', voiceChat: true }));
  await phase('idle');
  assert.deepEqual(routes(), ['primary']);
  assert.equal(calls[0].body.tools, undefined);
  assert.ok(calls[0].body.messages[0].content.length < 800);
  assert.deepEqual(await events(), []);
});

test('有主模型和规划开关时，本机单击仍先定位，用户拒绝后不向主模型发送请求', async () => {
  await start({ dom: false, planning: true });
  await phase('preview');
  await control('stop');
  await phase('idle');
  assert.deepEqual(routes(), ['vision']);
  assert.deepEqual(await events(), []);
});

for (const repeated of [false, true]) {
  test(repeated ? '连续两次截图改变尺寸时暂停，不继续派发' : '首次截图中视口尺寸变化时重新采集一次，不把任务转给主模型', async () => {
    const worker = browser.serviceWorkers()[0];
    await worker.evaluate(repeated => {
      const send = chrome.debugger.sendCommand;
      let resized;
      let width = 812;
      chrome.debugger.sendCommand = async (...args) => {
        const result = await send.apply(chrome.debugger, args);
        if (args[1] === 'Page.captureScreenshot' && (!resized || repeated)) {
          resized = args[0];
          await send.call(chrome.debugger, resized, 'Emulation.setDeviceMetricsOverride',
            { width: width++, height: 520, deviceScaleFactor: 1, mobile: false });
        }
        return result;
      };
      self.restoreViewport = async () => {
        chrome.debugger.sendCommand = send;
        if (resized) await send.call(chrome.debugger, resized, 'Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
      };
    }, repeated);
    try {
      await start({ dom: false, planning: true });
      await phase(repeated ? 'paused' : 'preview');
      assert.deepEqual(routes(), repeated ? [] : ['vision']);
      assert.deepEqual(await events(), []);
    } finally {
      await worker.evaluate(() => self.restoreViewport());
    }
  });
}

test('本机语音转写的繁体点按指令也可以定位', async () => {
  await start({ main: false, dom: false, text: '請點擊藍色按鈕。' });
  await phase('preview');
  await control('stop');
  await phase('idle');
  assert.deepEqual(routes(), ['vision']);
});

test('原生 WebMCP 优先，自动模式也须确认，回包只供总结', async () => {
  await start({ site: true, text: '查询订单 A102' });
  await phase('preview');
  assert.equal(await panel.evaluate(() => live.requiresConfirm), true);
  assert.match(await panel.evaluate(() => live.label), /lookup/);
  assert.deepEqual(await events(), []);
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await events(), [['lookup', 'A102']]);
  assert.deepEqual(routes(), ['webmcp', 'primary']);
  assert.equal(calls[1].body.tools, undefined);
  assert.match(JSON.stringify(calls[1].body.messages), /shipped/);
});

test('网页工具确认期间只改变视口尺寸，按原文档与参数调用一次', async () => {
  await start({ site: true, text: '查询订单 A102' });
  await phase('preview');
  const initial = await page.evaluate(() => innerHeight);
  await page.setViewportSize({ width: 850, height: initial + 60 });
  await page.waitForFunction(h => innerHeight !== h, initial, { timeout: 2500 });
  assert.deepEqual(await events(), []);
  await control('confirm');
  await panel.waitForFunction(() => ['paused', 'idle'].includes(live.phase), null, { timeout: 5000 });
  assert.deepEqual(await events(), [['lookup', 'A102']]);
  assert.deepEqual(routes(), ['webmcp', 'primary']);
});

test('同一技能按验收点依次使用录制、WebMCP、DOM 和视觉，不重复派发', async () => {
  await start({ site: true, scenario: 'mixed', defer: true, mode: 'confirm' });
  await page.evaluate(() => {
    const field = document.body.appendChild(document.createElement('input'));
    field.id = 'code';
    field.oninput = () => events.push(['input', field.value]);
    document.querySelector('button').onclick = () => { document.querySelector('output').value = '详情已展开'; };
    document.querySelector('canvas').onclick = () => { document.querySelector('output').value = '已选蓝色'; };
  });
  await panel.evaluate(async origin => {
    const { config } = await chrome.storage.sync.get('config');
    config.advanced.maxIterations = 10;
    const skill = {
      id: 'mixed', name: '核对物流', description: '核对物流', variables: [],
      steps: [
        { intent: '填写编号', recipe: { action: 'input', valueTemplate: 'A102', selector: '#code', urlTemplate: origin + '/test' } },
        { intent: '查发货状态 A102', expect: { kind: 'text', value: '已发货 A102' } },
        { intent: '展开详情', expect: { kind: 'text', value: '详情已展开' } },
        { intent: '点击蓝色区域', expect: { kind: 'text', value: '已选蓝色' } },
      ],
      expect: { kind: 'text', value: '已选蓝色' },
    };
    await chrome.storage.sync.set({ config, 'skill:mixed': skill });
    port.postMessage({ type: 'run_skill', skillId: 'mixed', variables: {} });
  }, origin);
  for (const pattern of [/填写/, /lookup/, /打开订单/, /视觉/]) {
    await panel.waitForFunction(re => live.phase === 'preview' && new RegExp(re).test(live.label),
      pattern.source, { timeout: 6000 }).catch(async () => {
      assert.fail(JSON.stringify(await panel.evaluate(() => [live, items.map(i => i.text || i.summary)])) + ' ' + routes());
    });
    if (pattern.source === '填写') assert.deepEqual(calls, []);
    await control('confirm');
  }
  await phase('idle');
  assert.deepEqual(await events(), [['input', 'A102'], ['lookup', 'A102'], ['BUTTON', true], ['CANVAS', true]]);
  assert.deepEqual(routes(), ['webmcp', 'primary', 'webmcp', 'dom', 'dom', 'webmcp', 'dom', 'vision']);
  assert.ok(await panel.evaluate(() => items.some(i => i.text?.includes('最终结果校验通过'))));
});

test('页面工具已经调用但未返回时，不再按 DOM 或视觉重试', async () => {
  await start({ site: true, scenario: 'fail', text: '查询订单 A102' });
  await phase('preview');
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await events(), [['lookup', 'A102']]);
  assert.deepEqual(routes(), ['webmcp']);
  assert.equal(await panel.evaluate(() => items.some(i => i.kind === 'error')), true);
});

for (const [withCheck, switchTab] of [[false, false], [true, false], [true, true]]) {
  const expected = switchTab ? '其他标签的同名回执不能充当证据' : withCheck ? '只读验收技能结果' : '没有验收证据必须停止';
  test('网页写入后接管再恢复，' + expected, async t => {
    await start({ scenario: 'dom', defer: true });
    await page.evaluate(async () => {
      const ctx = document.modelContext ?? navigator.modelContext;
      const registration = window.registration = new AbortController();
      await ctx.registerTool({
        name: 'submit_order', description: '提交订单',
        inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
        execute: ({ code }) => {
          events.push(['submit', code]);
          document.querySelector('output').value = '已提交 ' + code;
          return new Promise(resolve => { window.finishSubmission = resolve; });
        },
      }, { signal: registration.signal });
    });
    await panel.evaluate(async withCheck => {
      const text = '提交订单 A102';
      if (!withCheck) return port.postMessage({ type: 'send', text });
      const skill = { id: 'submit', name: text, description: text, variables: [],
        steps: [{ intent: text, expect: { kind: 'text', value: '已提交 A102' } }] };
      await chrome.storage.sync.set({ 'skill:submit': skill });
      port.postMessage({ type: 'run_skill', skillId: 'submit', variables: {} });
    }, withCheck);
    await phase('preview');
    await control('confirm');
    await page.waitForFunction(() => !!window.finishSubmission, null, { timeout: 3000 });
    await control('takeover');
    await phase('takeover');
    await page.evaluate(() => { registration.abort(); finishSubmission({ ok: true }); });
    if (switchTab) {
      const other = await browser.newPage();
      t.after(() => other.close());
      await other.goto(origin + '/other');
      await other.evaluate(() => { document.querySelector('output').value = '已提交 A102'; });
      await other.bringToFront();
    }
    await control('resume');
    await phase('idle');
    assert.deepEqual(await events(), [['submit', 'A102']]);
    assert.deepEqual(routes(), ['webmcp']);
    assert.equal(await panel.evaluate(() => items.some(i => i.text?.includes('校验通过'))), withCheck && !switchTab);
    if (!withCheck || switchTab) {
      assert.ok(await panel.evaluate(() => items.some(i => i.kind === 'error' && i.text.includes('避免重复'))));
    }
  });
}

test('录制动作等待回执期间接管，不得在另一标签验收或重放', async t => {
  await start({ defer: true, mode: 'confirm' });
  await panel.evaluate(async origin => {
    const skill = { id: 'recorded', name: '打开订单', description: '打开订单', variables: [],
      steps: [{ intent: '打开订单', recipe: { action: 'click', selector: 'button', urlTemplate: origin + '/test' },
        expect: { kind: 'text', value: '订单已打开' } }] };
    await chrome.storage.sync.set({ 'skill:recorded': skill });
    port.postMessage({ type: 'run_skill', skillId: 'recorded', variables: {} });
  }, origin);
  await phase('preview');
  await control('confirm');
  await page.waitForFunction(() => events.length, null, { timeout: 3000 });
  await control('takeover');
  await phase('takeover');
  const other = await browser.newPage();
  t.after(() => other.close());
  await other.goto(origin + '/other');
  await other.evaluate(() => { document.querySelector('output').value = '订单已打开'; });
  await other.bringToFront();
  await control('resume');
  await phase('idle');
  assert.equal(await panel.evaluate(() => items.some(i => i.text?.includes('校验通过'))), false);
  assert.ok(await panel.evaluate(() => items.some(i => i.kind === 'error')));
  assert.deepEqual(await events(), [['BUTTON', false]]);
  assert.deepEqual(await other.evaluate(() => events), []);
  assert.deepEqual(calls, []);
});

test('工具选择请求失败且未派发时，保留可用的 DOM 路径', async () => {
  await start({ site: true, scenario: 'chooser-failed', text: '打开订单' });
  await phase('idle');
  assert.deepEqual(routes(), ['webmcp', 'dom']);
  assert.deepEqual(await events(), [['BUTTON', true]]);
});

test('主模型明确拒绝网页工具后，同一任务的 URL 变化不能重复询问', async () => {
  await start({ site: true, scenario: 'chooser-failed', defer: true });
  await page.evaluate(() => {
    document.querySelector('button').onclick = () => {
      history.replaceState({}, '', '#detail');
      document.querySelector('output').value = '详情已展开';
    };
  });
  await panel.evaluate(async () => {
    const { config } = await chrome.storage.sync.get('config');
    config.advanced.maxIterations = 3;
    const skill = { id: 'detail', name: '展开订单', description: '打开订单', variables: [],
      steps: [{ intent: '展开详情', expect: { kind: 'text', value: '详情已展开' } }] };
    await chrome.storage.sync.set({ config, 'skill:detail': skill });
    port.postMessage({ type: 'run_skill', skillId: 'detail', variables: {} });
  });
  await phase('idle');
  assert.deepEqual(routes(), ['webmcp', 'dom', 'dom']);
  assert.deepEqual(await events(), [['BUTTON', true]]);
  assert.ok(await panel.evaluate(() => items.some(i => i.text?.includes('校验通过'))));
});

for (const finalCheck of [false, true]) {
  test(finalCheck ? '最终核验中暂停后不能使用新标签的同名回执' : '步骤核验中暂停后只读回执，不再发出点击', { timeout: 12000 }, async t => {
    await start({ scenario: 'dom', defer: true });
    await page.evaluate(() => {
      document.querySelector('button').onclick = () => { document.querySelector('output').value = '详情已展开'; };
    });
    const worker = browser.serviceWorkers()[0];
    await worker.evaluate(() => {
      const execute = chrome.scripting.executeScript;
      const wait = new Promise(resolve => { self.releaseCheck = resolve; });
      self.atCheck = new Promise(done => {
        chrome.scripting.executeScript = async options => {
          if (options.args?.[0]?.value === '业务回执') {
            done();
            await wait;
          }
          return execute.call(chrome.scripting, options);
        };
      });
      self.restoreCheck = () => { chrome.scripting.executeScript = execute; self.releaseCheck(); };
    });
    try {
      await panel.evaluate(async finalCheck => {
        const { config } = await chrome.storage.sync.get('config');
        config.advanced.maxIterations = 3;
        const receipt = { kind: 'text', value: '业务回执' };
        const skill = { id: 'receipt', name: '打开详情', description: '打开详情', variables: [],
          steps: [{ intent: '展开详情', expect: finalCheck ? { kind: 'text', value: '详情已展开' } : receipt }],
          expect: finalCheck ? receipt : undefined };
        await chrome.storage.sync.set({ config, 'skill:receipt': skill });
        port.postMessage({ type: 'run_skill', skillId: 'receipt', variables: {} });
      }, finalCheck);
      await worker.evaluate(() => self.atCheck);
      await control('pause');
      await phase('paused');
    } finally {
      await worker.evaluate(() => self.restoreCheck());
    }
    const target = finalCheck ? await browser.newPage() : page;
    if (finalCheck) {
      t.after(() => target.close());
      await target.goto(origin + '/other');
      await target.bringToFront();
    }
    await target.evaluate(() => { document.querySelector('output').value = '业务回执'; });
    await control('resume');
    await phase('idle');
    assert.deepEqual(await events(), [['BUTTON', true]]);
    assert.deepEqual(routes(), ['dom', 'dom']);
    assert.equal(await panel.evaluate(() => items.some(i => i.kind === 'error')), finalCheck);
    if (finalCheck) assert.equal(await panel.evaluate(() => items.some(i => i.text?.includes('最终结果校验通过'))), false);
  });
}

test('只引导不调用网页工具，过期确认不能放行', async () => {
  await start({ mode: 'guide', site: true, text: '查订单 A102' });
  await phase('guiding');
  await control('confirm');
  await control('stop');
  await phase('idle');
  assert.deepEqual(await events(), []);
  assert.deepEqual(routes(), ['webmcp']);
});

test('已标记本机的选区在关闭本地视觉后不准改投主模型', async () => {
  await start({ region: true, vision: false, text: '读图' });
  await phase('idle');
  assert.deepEqual(routes(), []);
  assert.ok(await panel.evaluate(() => items.some(i => i.kind === 'error')));
});

test('用户框选真实区域，读图前无需交给云模型或 DOM 判断', async () => {
  await start({ defer: true, scenario: 'read' });
  await panel.evaluate(() => {
    window.region = null;
    port.onMessage.addListener(msg => { if (msg.type === 'region_selected') window.region = msg.region; });
    port.postMessage({ type: 'start_region_select' });
  });
  await page.locator('#__ba_region_overlay').waitFor({ timeout: 4000 });
  await page.mouse.move(80, 120);
  await page.mouse.down();
  await page.mouse.move(280, 230);
  await page.mouse.up();
  await panel.waitForFunction(() => !!window.region, null, { timeout: 4000 });
  assert.equal(await panel.evaluate(() => region.localOnly), true);
  const rgb = await panel.evaluate(async () => {
    const img = new Image();
    img.src = 'data:image/jpeg;base64,' + region.data;
    await img.decode();
    const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
    ctx.drawImage(img, 0, 0);
    return [...ctx.getImageData(70, 45, 1, 1).data].slice(0, 3);
  });
  assert.ok(rgb.every(v => v > 245), '白色背景不能残留框选遮罩：' + rgb);
  await panel.evaluate(() => port.postMessage({ type: 'send', text: '识别编号', region: window.region }));
  await phase('idle');
  assert.deepEqual(routes(), ['vision']);
  assert.match(calls[0].body.messages.at(-1).content[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(await panel.evaluate(() => items.some(i => i.kind === 'assistant' && i.localOnly && i.text === 'A102')), true);
});

test('WebMCP 无匹配且 DOM 低分才启用本机视觉，点位必须确认', async () => {
  await start({ site: true, scenario: 'decline', main: true });
  await phase('preview');
  assert.deepEqual(routes(), ['webmcp', 'dom', 'vision']);
  assert.equal(await panel.evaluate(() => live.requiresConfirm), true);
  assert.deepEqual(await events(), []);
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await events(), [['CANVAS', true]]);
});

test('低分但明确的 BLOCKED 直接交还主模型，不改用坐标点击', async () => {
  await start({ scenario: 'blocked' });
  await panel.waitForFunction(() => live.phase === 'preview' || items.some(i => i.kind === 'assistant' && i.done));
  assert.deepEqual(routes(), ['dom', 'primary']);
  assert.deepEqual(await events(), []);
});

test('视觉模型只给坐标时，预览与实际点击的页面坐标一致', async () => {
  await start({ scenario: 'point', dom: false, main: false });
  await phase('preview');
  await page.evaluate(() => document.addEventListener('click', e => { window.clicked = [e.clientX, e.clientY]; }, { once: true }));
  const label = await panel.evaluate(() => live.label);
  const coords = label.match(/\((\d+), (\d+)\)/);
  assert.ok(coords, label);
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await page.evaluate(() => window.clicked), coords.slice(1).map(Number));
  assert.deepEqual(await events(), [['CANVAS', true]]);
});

test('没有站点工具时 DOM 命中，不采集本机图片', async () => {
  await start({ scenario: 'dom', text: '打开订单' });
  await phase('idle');
  assert.deepEqual(routes(), ['dom']);
  assert.deepEqual(await events(), [['BUTTON', true]]);
});

test('采集期间切走标签，已读取的内容不能再发送给决策服务', { timeout: 10000 }, async () => {
  const worker = browser.serviceWorkers()[0];
  await worker.evaluate(() => {
    const execute = chrome.scripting.executeScript;
    const hold = new Promise(resolve => { self.releaseCollection = resolve; });
    self.collection = new Promise(resolve => {
      chrome.scripting.executeScript = async options => {
        const result = await execute.call(chrome.scripting, options);
        if (options.args?.[0] === 'collect') {
          resolve();
          await hold;
        }
        return result;
      };
    });
    self.restoreCollection = () => { chrome.scripting.executeScript = execute; self.releaseCollection(); };
  });
  try {
    await start({ scenario: 'dom' });
    await worker.evaluate(() => self.collection);
    await panel.bringToFront();
  } finally {
    await worker.evaluate(() => self.restoreCollection());
  }
  await panel.waitForFunction(() => ['paused', 'takeover', 'idle'].includes(live.phase), null, { timeout: 4000 });
  assert.deepEqual(routes(), []);
  assert.deepEqual(await events(), []);
  assert.equal(await panel.evaluate(() => live.phase), 'takeover');
});

for (const moved of [false, true]) {
  test('DOM 决策返回时视口高度改变，' + (moved ? '拒绝已经移位的目标' : '仍可点击原位置的同一控件'), async () => {
    const worker = browser.serviceWorkers()[0];
    await worker.evaluate(() => {
      const original = chrome.scripting.executeScript;
      const wait = new Promise(resolve => { self.releaseGuard = resolve; });
      self.checking = new Promise(done => {
        chrome.scripting.executeScript = async options => {
          if (options.args?.[0] === 'decision_guard' && options.args[1].target) {
            done();
            await wait;
          }
          return original.call(chrome.scripting, options);
        };
      });
      self.restoreGuard = () => { chrome.scripting.executeScript = original; self.releaseGuard(); };
    });
    try {
      await start({ scenario: 'dom', text: '打开订单', vision: false, main: false });
      await worker.evaluate(() => self.checking);
      const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight + 60 }));
      await page.setViewportSize(size);
      if (moved) await page.locator('button').evaluate(b => { b.style.marginTop = '60px'; });
    } finally {
      await worker.evaluate(() => self.restoreGuard());
    }
    await phase('idle');
    assert.deepEqual(routes(), ['dom']);
    assert.deepEqual(await events(), moved ? [] : [['BUTTON', true]]);
  });
}

test('相同页面连续收到相同 DOM 点击决定，第二次必须手动确认', async () => {
  await start({ scenario: 'dom', text: '打开订单', defer: true });
  // 首次连接调试器会改变视口，网页自己的状态文字也会变化。两者都不是新的操作目标。
  await page.evaluate(() => {
    document.querySelector('button').onclick = () => { document.querySelector('output').value = '处理中'; };
  });
  await panel.evaluate(async () => {
    const { config } = await chrome.storage.sync.get('config');
    config.advanced.maxIterations = 2;
    await chrome.storage.sync.set({ config });
    port.postMessage({ type: 'send', text: '打开订单' });
  });
  await panel.waitForFunction(() => items.length && (live.requiresConfirm || live.phase === 'idle'), null, { timeout: 6500 });
  assert.deepEqual(routes(), ['dom', 'dom']);
  assert.deepEqual(await events(), [['BUTTON', true]]);
  assert.equal(await panel.evaluate(() => live.requiresConfirm), true);
  await control('stop');
  await phase('idle');
  assert.deepEqual(await events(), [['BUTTON', true]]);
});

async function lostAcknowledgement(options, route) {
  const worker = browser.serviceWorkers()[0];
  await worker.evaluate(() => {
    const send = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = async (...args) => {
      const result = await send.apply(chrome.debugger, args);
      if ((args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseReleased') ||
          (args[1] === 'Input.dispatchKeyEvent' && args[2].type === 'keyUp')) {
        throw new Error('Lost browser acknowledgement');
      }
      return result;
    };
    self.restoreClick = () => { chrome.debugger.sendCommand = send; };
  });
  try {
    await start({ ...options, defer: true });
    await page.locator('button').focus();
    await panel.evaluate(() => port.postMessage({ type: 'send', text: '打开订单' }));
    await phase('idle');
    assert.deepEqual(await events(), [['BUTTON', true]]);
    assert.deepEqual(routes(), [route]);
    assert.ok(await panel.evaluate(() => items.some(i => i.kind === 'error')));
    assert.ok(await panel.evaluate(() => !items.some(i => i.action === 'continue')));
  } finally {
    await worker.evaluate(() => self.restoreClick());
  }
}

test('DOM 点击已发出但确认回包丢失，不得换下一层重复执行', () => lostAcknowledgement({ scenario: 'dom' }, 'dom'));

test('主模型批量点击失去首个回执，停止整批并禁止继续', () =>
  lostAcknowledgement({ scenario: 'batch', dom: false, vision: false }, 'primary'));

test('回车提交后丢失回执，不能重复按键', () =>
  lostAcknowledgement({ scenario: 'batch-key', dom: false, vision: false }, 'primary'));

test('本地视觉可以独立工作，接管或画面变化时不点击', async () => {
  await start({ main: false, dom: false });
  await phase('preview');
  await page.locator('canvas').evaluate(c => { c.style.background = 'red'; });
  await control('confirm');
  await phase('paused');
  assert.deepEqual(await events(), []);
  assert.deepEqual(routes(), ['vision']);
});

for (const layer of ['vision', 'dom']) {
  test(layer + ' 点击已生效但回执被接管中断时，恢复原任务不得重放', async () => {
    const worker = browser.serviceWorkers()[0];
    await worker.evaluate(() => {
      const send = chrome.debugger.sendCommand;
      const hold = new Promise(resolve => { self.releaseClick = resolve; });
      chrome.debugger.sendCommand = async (...args) => {
        const result = await send.apply(chrome.debugger, args);
        if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseReleased') {
          await hold;
        }
        return result;
      };
      self.restoreClick = () => { chrome.debugger.sendCommand = send; self.releaseClick?.(); };
    });
    try {
      await start({ scenario: 'dom', mode: 'confirm', dom: layer === 'dom', main: false });
      await phase('preview');
      await control('confirm');
      await page.waitForFunction(() => window.events.length === 1, null, { timeout: 4000 });
      await control('pause');
      await phase('paused');
    } finally {
      await worker.evaluate(() => self.restoreClick());
    }
    await control('resume');
    await phase('idle');
    assert.deepEqual(routes(), [layer]);
    assert.equal((await events()).length, 1);
    assert.ok(await panel.evaluate(() => items.some(i => i.kind === 'error' && i.text.includes('避免重复'))));
  });
}

test('拒绝越界坐标，交主模型时不转发本机截图', async () => {
  await start({ scenario: 'bad', dom: false });
  await phase('idle');
  assert.deepEqual(routes(), ['vision', 'primary']);
  assert.doesNotMatch(JSON.stringify(calls[1].body), /base64,/);
  assert.deepEqual(await events(), []);
});

test('有密码框时跳过整页本机截图', async () => {
  await start({ sensitive: true, dom: false });
  await phase('idle');
  assert.deepEqual(routes(), ['primary']);
  assert.doesNotMatch(JSON.stringify(calls), /secret/);
});

test('选区读图只发本机，无论成功或失败都不将图片带入后续主模型请求', async () => {
  for (const scenario of ['read', 'offline']) {
    await start({ region: true, text: '识别选区', scenario });
    await phase('idle');
    assert.deepEqual(routes(), ['vision']);
    assert.match(JSON.stringify(calls[0].body), /AQIDBA==/);
    assert.equal(await panel.evaluate(() => items.some(i => i.kind === 'error')), scenario === 'offline');
  }
  await start({ dom: false, vision: false });
  await phase('idle');
  assert.deepEqual(routes(), ['primary']);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /AQIDBA==/);
});

test('本机按完整名称匹配唯一可见按钮，无需模型也必须确认且只能点击原目标', async () => {
  await start({ defer: true, dom: false, main: false });
  await page.evaluate(() => {
    document.body.innerHTML = '<button>导出旧报表</button><button id="wanted">导出报表</button>';
    document.addEventListener('click', e => { window.clicked = e.target.id; });
  });
  await panel.evaluate(() => port.postMessage({ type: 'send', text: '请点击“导出报表”按钮。' }));
  await phase('preview');
  assert.deepEqual(routes(), []);
  assert.equal(await panel.evaluate(() => live.requiresConfirm), true);
  assert.deepEqual(await events(), []);
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await events(), [['BUTTON', true]]);
  assert.equal(await page.evaluate(() => window.clicked), 'wanted');
});

test('确认后复查控件时切走标签，不在后台页点击', { timeout: 10000 }, async () => {
  await start({ text: '点击打开订单', dom: false, main: false });
  await phase('preview');
  const worker = browser.serviceWorkers()[0];
  await worker.evaluate(() => {
    const original = chrome.scripting.executeScript;
    const wait = new Promise(resolve => { self.unblock = resolve; });
    self.recheck = new Promise(done => {
      chrome.scripting.executeScript = async options => {
        const result = await original.call(chrome.scripting, options);
        if (options.args?.[0] === 'decision_guard') {
          done();
          await wait;
        }
        return result;
      };
    });
    self.restoreRecheck = () => { chrome.scripting.executeScript = original; self.unblock(); };
  });
  try {
    await control('confirm');
    await worker.evaluate(() => self.recheck);
    await panel.bringToFront();
  } finally {
    await worker.evaluate(() => self.restoreRecheck());
  }
  await panel.waitForFunction(() => ['takeover', 'idle'].includes(live.phase), null, { timeout: 4000 });
  assert.deepEqual(await events(), []);
  assert.equal(await panel.evaluate(() => live.phase), 'takeover');
});

test('鼠标移动触发遮罩时，不把已批准的点击落到新弹层', async () => {
  await start({ defer: true, dom: false, main: false });
  await page.evaluate(() => {
    document.querySelector('button').onmouseenter = () => {
      const mask = document.body.appendChild(document.createElement('aside'));
      mask.style.cssText = 'position:fixed;inset:0;background:gray;z-index:10';
    };
  });
  await panel.evaluate(() => port.postMessage({ type: 'send', text: '点击打开订单' }));
  await phase('preview');
  await control('confirm');
  await panel.waitForFunction(() => ['paused', 'idle'].includes(live.phase));
  assert.deepEqual(await events(), []);
  assert.equal(await panel.evaluate(() => live.phase), 'paused');
  await page.evaluate(() => {
    document.querySelector('button').onmouseenter = null;
    document.querySelector('aside').remove();
  });
  await control('resume');
  await panel.waitForFunction(() => ['preview', 'idle'].includes(live.phase));
  assert.equal(await panel.evaluate(() => live.phase), 'preview');
  await control('confirm');
  await phase('idle');
  assert.deepEqual(await events(), [['BUTTON', true]]);
});

for (const asSkill of [false, true]) {
  test((asSkill ? '单步技能' : '普通任务') + '遇到重名按钮必须澄清，不能让模型任选', async () => {
    await start({ defer: true, dom: false });
    await page.evaluate(() => { document.body.innerHTML = '<button>查看</button><button>查看</button>'; });
    await panel.evaluate(async asSkill => {
      if (!asSkill) return port.postMessage({ type: 'send', text: '点击查看' });
      const skill = { id: 'ambiguous', name: '查看记录', description: '查看记录', variables: [], steps: [{ intent: '点击查看' }] };
      await chrome.storage.sync.set({ 'skill:ambiguous': skill });
      port.postMessage({ type: 'run_skill', skillId: 'ambiguous', variables: {} });
    }, asSkill);
    await panel.waitForFunction(() => items.length && ['idle', 'preview'].includes(live.phase));
    assert.deepEqual(routes(), []);
    assert.deepEqual(await events(), []);
    assert.equal(await panel.evaluate(() => live.phase), 'idle');
    assert.match(await panel.evaluate(() => items.map(i => i.text).join(' ')), /多个同名/);
  });
}

test('等待确认时同名节点被替换或新增，旧的本机匹配结果不再生效', async () => {
  for (const replace of [true, false]) {
    await start({ defer: true, main: false, dom: false });
    await page.evaluate(() => { document.body.innerHTML = '<button>Save</button>'; });
    await panel.evaluate(() => port.postMessage({ type: 'send', text: 'Click the Save button.' }));
    await phase('preview');
    await page.evaluate(replace => {
      const button = document.querySelector('button');
      if (replace) button.replaceWith(button.cloneNode(true));
      else button.after(button.cloneNode(true));
    }, replace);
    await control('confirm');
    await panel.waitForFunction(() => ['paused', 'idle'].includes(live.phase));
    assert.deepEqual(await events(), []);
    assert.deepEqual(routes(), []);
    await control('stop');
    await phase('idle');
  }
});

test('明确指向唯一画布时只发送该区域，坐标还原到视口后点击', async () => {
  await start({ dom: false, main: false, text: '点击画布中的蓝色按钮', scenario: 'point' });
  await phase('preview');
  const src = calls[0].body.messages.at(-1).content[0].image_url.url;
  const size = await panel.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return [image.width, image.height];
  }, src);
  assert.ok(size[0] < 250 && size[1] < 180, '画布未裁剪 ' + size);
  const bounds = await page.locator('canvas').boundingBox();
  await page.evaluate(() => document.addEventListener('click', e => { window.clicked = [e.clientX, e.clientY]; }, { once: true }));
  await control('confirm');
  await phase('idle');
  const [x, y] = await page.evaluate(() => window.clicked);
  assert.ok(Math.abs(x - bounds.x - bounds.width * .7) <= 3);
  assert.ok(Math.abs(y - bounds.y - bounds.height * .4) <= 3);
  assert.deepEqual(await events(), [['CANVAS', true]]);
});

for (const large of [true, false]) {
  test(large ? '大按钮定位缩小图片以减少推理时间' : '小按钮保留完整定位分辨率', async () => {
    await start({ defer: true, dom: false, main: false });
    await page.evaluate(large => {
      document.body.innerHTML = '<button>取消</button><button>继续</button>';
      for (const b of document.querySelectorAll('button')) {
        b.style.cssText = large ? 'width:25vw;height:12vw' : 'width:78px;height:34px';
      }
    }, large);
    await panel.evaluate(() => port.postMessage({ type: 'send', text: '点击蓝色按钮' }));
    await phase('preview');
    const image = calls[0].body.messages.at(-1).content[0].image_url.url;
    const width = await panel.evaluate(async url => {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img.width;
    }, image);
    assert.equal(width, large ? 512 : 640);
    await control('stop');
    await phase('idle');
    assert.deepEqual(await events(), []);
  });
}
