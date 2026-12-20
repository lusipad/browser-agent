import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SpeechOutput } from '../../src/sidepanel/speechOutput';

function localAudio(t: TestContext) {
  const played: any[] = [];
  const original = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, {
    window: { speechSynthesis: { getVoices: () => [{ lang: 'zh-CN', localService: false }] } },
    Audio: class {
      paused = false;
      play() { played.push(this); return Promise.resolve(); }
      pause() { this.paused = true; }
      removeAttribute() {}
      load() {}
    },
  });
  t.after(() => {
    for (const key of ['window', 'Audio']) {
      if (original[key]) Object.defineProperty(globalThis, key, original[key]);
      else delete (globalThis as any)[key];
    }
  });
  return played;
}

function dialog(t: TestContext) {
  const played = localAudio(t);
  const spoken: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    spoken.push(JSON.parse(init.body).input);
    return new Response('test', { headers: { 'Content-Type': 'audio/wav' } });
  });
  const output = new SpeechOutput('zh-CN', () => {}, () => {}, true);
  t.after(() => output.interrupt());
  const begin = () => output.receive({ type: 'item_upsert', item: {
    kind: 'assistant', id: 'a', text: '', voiceReply: true, done: false,
  } });
  const text = (delta: string) => output.receive({ type: 'text_delta', id: 'a', delta });
  output.receive({ type: 'run_state', running: true });
  begin();
  return { output, played, spoken, begin, text };
}

test('上一句的延迟回声、跨句回声都不应再次触发操作', async t => {
  const { output, text, played } = dialog(t);
  text('点击蓝色按钮。这样就好。');
  await t.waitFor(() => assert.equal(played.length, 1));
  played[0].onended();
  await t.waitFor(() => assert.equal(played.length, 2));
  output.interrupt();
  assert.ok(output.isEcho('点击蓝色按钮'));
  assert.ok(output.isEcho('藍色按鈕，這樣就好。'));
  assert.ok(!output.isEcho('改为点击红色按钮'));
});

test('敏感内容跨分句或换行也不会把值交给语音服务', async t => {
  const { output, begin, text, spoken } = dialog(t);
  for (const input of ['登录验证码是：\n123456。', '访问 https://example.test/?token=demo。', '密码是：\nabc123。']) {
    begin();
    for (const part of input) text(part);
  }
  output.interrupt();
  assert.deepEqual(spoken, []);
});

test('同一回复重试时取消旧语音与未播的尾句', async t => {
  const { output, text, played, spoken, begin } = dialog(t);
  text('旧回复。不要播这句话。');
  await t.waitFor(() => assert.equal(played.length, 1));
  begin();
  text('新的回答。');
  await t.waitFor(() => assert.equal(played.length, 2), { timeout: 800 });
  assert.equal(played[0].paused, true);
  assert.deepEqual(spoken, ['旧回复。', '新的回答。']);
  output.interrupt();
});

test('只有选择本机服务时才可用回环语音，停止后迟到的合成不能播放', async t => {
  const played = localAudio(t);
  const states: boolean[] = [];
  const failed = t.mock.fn();
  const late = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:18182/v1/audio/speech');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.deepEqual(JSON.parse(init.body), { input: '杭州有西湖。', language: 'zh' });
    return late.promise;
  });
  const output = new SpeechOutput('zh-CN', speaking => states.push(speaking), failed, true);
  output.say('杭州有西湖。');
  assert.equal(fetch.mock.callCount(), 1);
  output.interrupt();
  late.resolve(new Response('test', { headers: { 'Content-Type': 'audio/wav' } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(played.length, 0);
  assert.equal(states.at(-1), false);
  assert.equal(failed.mock.callCount(), 0);
  new SpeechOutput('zh-CN', () => {}, failed, false).say('浏览器模式。');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(failed.mock.callCount(), 1);
});
