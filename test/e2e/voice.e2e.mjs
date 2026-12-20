// 侧栏用真实浏览器渲染，明确替换语音引擎与后台端口，不申请麦克风权限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

async function voicePanel(t) {
  const app = await build({
    entryPoints: ['src/sidepanel/main.tsx'], write: false, bundle: true, jsx: 'automatic',
    target: 'chrome120', define: { 'process.env.NODE_ENV': '"production"' },
  });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 680 }, locale: 'zh-CN', offline: true });
  page.setDefaultTimeout(4000);
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ path: 'public/sidepanel.css' });
  await page.evaluate(() => {
    window.calls = [];
    window.engines = [];
    window.spoken = [];
    window.SpeechRecognition = class {
      processLocally = false;
      static available = async () => 'unavailable';
      start() { engines.push(this); this.onstart(); }
      abort() { this.aborted = true; }
      hear(text, final = true, index = 0) {
        const results = [];
        results[index] = Object.assign([{ transcript: text }], { isFinal: final });
        this.onresult?.({ resultIndex: index, results });
      }
    };
    Object.defineProperty(window, 'speechSynthesis', { value: {
      cancel() { window.cancelCount = (window.cancelCount || 0) + 1; },
      getVoices() { return [{ localService: true, lang: 'zh-CN' }, { localService: true, lang: 'en-US' }]; },
      speak(u) { spoken.push(u.text); window.lastUtterance = u; },
    } });
    window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    Object.assign(window.chrome ??= {}, {
      windows: { getCurrent: async () => ({ id: 1 }) },
      storage: {
        local: { get: async () => ({}) },
        sync: { get: async () => ({ config: { uiLang: 'zh', system1: { enabled: true } } }) },
        onChanged: { addListener() {} },
      },
      runtime: { connect: () => ({
        onDisconnect: { addListener(f) { window.disconnect = f; } },
        onMessage: { addListener(f) { window.receive = f; } },
        postMessage(m) {
          if (m.type === 'hello') receive({
            type: 'snapshot', items: [], running: false, bindings: [], bindingId: '',
            live: { phase: 'idle', mode: 'auto' },
          });
          else calls.push(JSON.parse(JSON.stringify(m)));
        },
      }) },
    });
  });
  await page.addScriptTag({ content: app.outputFiles[0].text });
  const click = name => page.locator('[data-voice-' + name + ']').click();
  const choose = source => page.locator('[data-voice-source]').selectOption(source);
  const hear = (text, index, final = true) => page.evaluate(
    ([text, final, index]) => engines.at(-1).hear(text, final, index), [text, final, index]);
  const phase = value => page.evaluate(value => receive({ type: 'live_state', live: {
    phase: value, mode: 'auto', requiresConfirm: true, previewId: 'step1', label: '保密的订单号',
  } }), value);
  return { page, click, choose, hear, phase };
}

test('全双工只读新回复，首句完成即播，插话清空后续句子且麦克风不中断', async t => {
  const { page, click, choose, hear, phase } = await voicePanel(t);
  await click('toggle');
  await choose('browser');
  const duplex = page.locator('[data-voice-duplex]');
  assert.equal(await duplex.isChecked(), false);
  await duplex.check();
  await click('start');
  await page.locator('[data-voice-stop]').waitFor();
  await hear('介绍一下这两个城市', 0);
  await phase('running');
  await page.evaluate(() => {
    receive({ type: 'run_state', running: true });
    receive({ type: 'item_upsert', item: { kind: 'assistant', id: 'plan', done: false, text: '' } });
    receive({ type: 'text_delta', id: 'plan', delta: '不应朗读的计划。' });
    receive({ type: 'item_upsert', item: { kind: 'assistant', id: 'a', voiceReply: true, done: false, text: '' } });
    receive({ type: 'text_delta', id: 'a', reasoningDelta: '不应播报的推理。', delta: '杭州' });
  });
  assert.deepEqual(await page.evaluate(() => spoken), []);
  await page.evaluate(() => receive({ type: 'text_delta', id: 'a', delta: '有西湖。苏州有园林。' }));
  await page.waitForFunction(() => spoken.length === 1);
  assert.deepEqual(await page.evaluate(() => [spoken, !!engines[0].aborted]), [['杭州有西湖。'], false]);
  await page.evaluate(() => {
    engines[0].onspeechstart();
    lastUtterance.onend?.();
    receive({ type: 'text_delta', id: 'a', delta: '旧的尾句。' });
    receive({ type: 'item_upsert', item: { kind: 'assistant', id: 'a', done: true, text: '杭州有西湖。苏州有园林。旧的尾句。' } });
  });
  await phase('paused');
  await page.locator('[data-live-action=resume]').waitFor();
  await hear('那苏州有哪些园林', 1);
  assert.deepEqual(await page.evaluate(() => [spoken, engines.length, cancelCount, calls]), [
    ['杭州有西湖。'], 1, 1, [
      { type: 'send', text: '介绍一下这两个城市', voiceChat: true }, { type: 'live_control', action: 'pause' },
      { type: 'steer', text: '那苏州有哪些园林', voiceChat: true },
    ],
  ]);
  await click('stop');
});

test('全双工中的网页操作仍交给原有浏览器流程', async t => {
  const { page, click, choose, hear } = await voicePanel(t);
  await click('toggle');
  await choose('browser');
  await page.locator('[data-voice-duplex]').check();
  await click('start');
  await page.locator('[data-voice-stop]').waitFor();
  for (const [index, text] of ['请点击蓝色按钮', '请介绍一下这个网页', 'Summarize the current tab', 'Please click the link'].entries()) {
    await hear(text, index);
    assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'send', text });
  }
  await click('stop');
});

test('手动停止时关闭当前语音，迟到的识别和排队的尾句均失效', async t => {
  const { page, click, choose, hear, phase } = await voicePanel(t);
  await click('toggle');
  await choose('browser');
  await page.locator('[data-voice-duplex]').check();
  await click('start');
  await phase('running');
  await page.evaluate(() => {
    receive({ type: 'run_state', running: true });
    receive({ type: 'item_upsert', item: { kind: 'assistant', id: 'reply', voiceReply: true, done: false, text: '' } });
    receive({ type: 'text_delta', id: 'reply', delta: '第一句。第二句。' });
  });
  await page.locator('[data-voice-interrupt]').waitFor();
  await page.locator('[data-live-action=stop]').click();
  await page.evaluate(() => receive({ type: 'live_stopped' }));
  await page.evaluate(() => receive({ type: 'run_state', running: false }));
  await phase('idle');
  await page.locator('[data-live-mode=auto]').waitFor();
  await page.evaluate(() => lastUtterance.onend?.());
  await hear('点击蓝色按钮', 0);
  assert.deepEqual(await page.evaluate(() => [calls, !!engines[0].aborted, spoken]), [
    [{ type: 'live_control', action: 'stop' }], true, ['第一句。'],
  ]);
});

test('语音须手动开启，只发终稿，改口和接管不授权，关闭或重连不再监听', async t => {
  const { page, click, choose, hear, phase } = await voicePanel(t);

  await click('toggle');
  assert.equal(await page.locator('[data-voice-source]').inputValue(), 'local');
  await choose('device');
  await click('start');
  await page.locator('[data-voice-error]').waitFor();
  assert.equal(await page.evaluate(() => engines.length), 0);
  await choose('browser');
  await click('start');
  await page.locator('[data-voice-stop]').waitFor();
  await hear('寻找', 0, false);
  await page.getByText('寻找', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => calls), []);
  await hear('寻找蓝色按钮', 0);
  await hear('寻找蓝色按钮', 0);
  await phase('preview');
  await page.locator('[data-live-action=confirm]').waitFor();
  await hear('确认执行', 1);
  await hear('改选红色按钮', 2);
  await hear('暂停', 3);
  await phase('paused');
  await page.locator('[data-live-action=resume]').waitFor();
  await hear('继续', 4);
  await hear('接管', 5);
  await hear('停止', 6);
  assert.deepEqual(await page.evaluate(() => calls), [
    { type: 'send', text: '寻找蓝色按钮' }, { type: 'steer', text: '改选红色按钮' },
    ...['pause', 'resume', 'takeover'].map(action => ({ type: 'live_control', action })),
    { type: 'live_control', action: 'stop', spokenStop: true },
  ]);
  await click('stop');
  await page.evaluate(() => receive({ type: 'item_upsert', item: {
    kind: 'info', id: 'old-turn', action: 'continue', text: '上一轮达到步数上限',
  } }));
  await page.evaluate(() => receive({ type: 'item_upsert', item: {
    kind: 'assistant', id: 'ocr', text: '![票据](https://example.test/screenshot)', done: true, localOnly: true,
  } }));
  await page.locator('.row.assistant').last().waitFor();
  const ocr = page.locator('.row.assistant').last();
  assert.match(await ocr.innerText(), /https:\/\/example.test\/screenshot/);
  assert.equal(await ocr.locator('img').count(), 0);
  await phase('idle');
  await page.locator('[data-live-mode=auto]').waitFor();
  assert.equal(await page.locator('.continue-btn').count(), 0);
  await hear('迟到的指令', 7);
  assert.equal(await page.evaluate(() => engines[0].aborted && calls.length), 6);

  await click('toggle');
  await choose('browser');
  await page.locator('[data-voice-language]').selectOption('en-US');
  await page.locator('[data-voice-feedback]').check();
  await click('start');
  await phase('preview');
  await page.waitForFunction(() => !!window.lastUtterance);
  assert.equal(await page.evaluate(() => !!engines.at(-1).aborted), false);
  assert.equal(await page.evaluate(() => lastUtterance.text), 'Ready to confirm');
  assert.equal(await page.evaluate(() => lastUtterance.voice.lang), 'en-US');
  assert.doesNotMatch(await page.evaluate(() => spoken.join(' ')), /保密的订单号/);
  await page.evaluate(() => engines.at(-1).onspeechstart());
  assert.equal(await page.evaluate(() => window.cancelCount), 1);
  await page.evaluate(() => window.lastUtterance.onend?.());
  assert.equal(await page.evaluate(() => engines.length), 2);
  await hear('Ready to confirm.', 0);
  assert.equal(await page.evaluate(() => calls.length), 6);
  await page.evaluate(() => disconnect());
  await page.waitForFunction(() => engines.at(-1).aborted);
  await page.locator('[data-voice-toggle]').waitFor();
  await hear('重连后的旧指令', 0);
  assert.equal(await page.evaluate(() => calls.length), 6);
  assert.equal(await page.locator('[data-voice-stop]').count(), 0);
  await click('toggle');
  await choose('browser');
  await click('start');
  await hear('删除所有订单', 0);
  await page.locator('[data-voice-review]').waitFor();
  assert.equal(await page.evaluate(() => engines.at(-1).aborted && calls.length), 6);
  await click('toggle');
  await click('toggle');
  await click('start');
  await page.evaluate(() => engines.at(-1).onerror({ error: 'not-allowed' }));
  await page.locator('[data-voice-error]').waitFor();
  assert.match(await page.locator('[data-voice-error]').textContent(), /权限/);
  assert.equal(await page.evaluate(() => calls.length), 6);

  await page.locator('[data-voice-feedback]').uncheck();
  await click('start');
  await phase('running');
  await page.evaluate(() => receive({ type: 'item_upsert', item: {
    kind: 'approval', id: 'approve', title: '请求授权', description: '允许访问吗？',
  } }));
  await page.getByText('请求授权').waitFor();
  await hear('我同意', 0);
  await hear('执行刚才的操作', 1);
  assert.equal(await page.evaluate(() => calls.length), 6);
  await hear('别点了', 2);
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'live_control', action: 'stop', spokenStop: true });
  await page.evaluate(() => receive({ type: 'item_upsert', item: {
    kind: 'approval', id: 'approve', title: '请求授权', description: '允许访问吗？', decision: 'deny',
  } }));
  await phase('idle');
  await page.locator('textarea.input').fill('原有文字草稿');
  await hear('查询明日车次', 3);
  await page.locator('[data-voice-review]').waitFor();
  assert.equal(await page.locator('textarea.input').inputValue(), '原有文字草稿');
  assert.equal(await page.evaluate(() => calls.length), 7);

  await click('toggle');
  await page.evaluate(() => {
    window.installs = [];
    window.SpeechRecognition.available = async () => installs.length ? 'available' : 'downloadable';
    window.SpeechRecognition.install = async config => { installs.push(config); return true; };
  });
  await click('toggle');
  await choose('device');
  await click('start');
  await page.locator('[data-voice-install]').waitFor();
  const beforeInstall = await page.evaluate(() => engines.length);
  assert.deepEqual(await page.evaluate(() => installs), []);
  await click('install');
  await page.locator('[data-voice-start]').waitFor();
  assert.deepEqual(await page.evaluate(() => installs), [{ langs: ['zh-CN'], processLocally: true }]);
  assert.equal(await page.evaluate(() => engines.length), beforeInstall);
  await click('start');
  await page.locator('[data-voice-stop]').waitFor();
  assert.equal(await page.evaluate(() => engines.at(-1).processLocally), true);
  await page.locator('textarea.input').fill('');
  await page.evaluate(() => receive({ type: 'live_state', live: {
    phase: 'preview', mode: 'auto', previewId: 'pending', label: '点击',
  } }));
  await page.locator('[data-phase=preview]').waitFor();
  await page.evaluate(() => engines.at(-1).onspeechstart?.());
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'live_control', action: 'pause' });
  await phase('paused');
  await page.locator('[data-live-action=resume]').waitFor();
  await hear('改选蓝色按钮', 0);
  assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'steer', text: '改选蓝色按钮' });
  await click('stop');
});
