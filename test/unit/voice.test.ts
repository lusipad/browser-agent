import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVoiceChat, startBrowserSpeech, voiceAction } from '../../src/sidepanel/voice';

test('语音只把完整中英文控制词当成命令，暂停与接管后可继续', () => {
  assert.equal(voiceAction(' 请暂停！', 'running'), 'pause');
  assert.equal(voiceAction('我来接管。', 'preview'), 'takeover');
  assert.equal(voiceAction('Stop.', 'running'), 'stop');
  assert.equal(voiceAction('請停止執行', 'running'), 'stop');
  assert.equal(voiceAction('别点了！', 'preview'), 'stop');
  assert.equal(voiceAction('別點了。', 'running'), 'stop');
  assert.equal(voiceAction('暫停任務', 'preview'), 'pause');
  assert.equal(voiceAction('繼續', 'takeover'), 'resume');
  assert.equal(voiceAction('Resume', 'takeover'), 'resume');
  assert.equal(voiceAction('继续任务。', 'paused'), 'resume');
  assert.equal(voiceAction('继续', 'preview'), 'ignore');
  assert.equal(voiceAction('暂停', 'idle'), 'ignore');
  assert.equal(voiceAction('找到暂停按钮', 'running'), 'send');
  assert.equal(voiceAction('关闭麦克风', 'running'), 'close');
  assert.equal(voiceAction('停止朗读。', 'idle'), 'quiet');
  assert.equal(voiceAction('Stop talking.', 'running'), 'quiet');
});

test('普通对话不需要浏览器，网页操作和实时查询仍按浏览器任务执行', () => {
  for (const q of ['你好', '你是谁？', '请用一句话介绍上海', '那下一句呢', '那它在哪裏', 'Can you tell me a story?', 'What is a neuron?']) {
    assert.ok(isVoiceChat(q), q);
  }
  for (const q of ['这个页面上有什么', '今天天气怎么样', '请点击保存按钮', '打开这个链接', 'How much is it on this site?', 'What is the latest stock price?']) {
    assert.ok(!isVoiceChat(q), q);
  }
});

test('语音无法确认预览或授权，敏感指令和斜杠命令不能直接执行', () => {
  for (const text of ['确认执行', '是的', '批准', '允许访问', '確認執行', 'Yes!', 'Go ahead.', 'Approve', 'Confirm', 'Confirm execution', '允许一次']) {
    assert.equal(voiceAction(text, 'preview'), 'ignore', text);
  }
  for (const text of ['点击付款', '删除文件', '提交订单', '发送消息', 'Confirm the purchase', 'Delete all files', '/compact']) {
    assert.equal(voiceAction(text, 'idle'), 'review', text);
  }
  assert.equal(voiceAction('查询明天的天气', 'idle'), 'send');
  assert.equal(voiceAction('Select the blue option.', 'preview'), 'send');
});

test('浏览器失败与无声重连不会泄漏迟到回调', async t => {
  const starts: any[] = [];
  const original = globalThis.window;
  const final = t.mock.fn();
  const onError = t.mock.fn();
  (globalThis as any).window = { setTimeout, SpeechRecognition: class {
    start() { starts.push(this); }
    abort() {}
  } };
  t.after(() => {
    if (original) (globalThis as any).window = original;
    else delete (globalThis as any).window;
  });
  const options = { lang: 'en-US', onReady() {}, onError, onFinal: final };
  const stop = startBrowserSpeech(options, false);
  assert.equal(starts[0].continuous, true);
  assert.equal(starts[0].interimResults, true);
  starts[0].onend();
  stop();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(starts.length, 1);
  startBrowserSpeech(options, false);
  starts[1].onerror({error: 'not-allowed'});
  starts[1].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'stale' } }] });
  assert.equal(onError.mock.callCount(), 1);
  assert.equal(final.mock.callCount(), 0);
});

test('取消等待中的端侧能力检查后不启动录音，也不回退到浏览器网络模式', async t => {
  const result = Promise.withResolvers<string>();
  const start = t.mock.fn();
  const onError = t.mock.fn();
  const original = globalThis.window;
  (globalThis as any).window = { SpeechRecognition: class {
    processLocally = false;
    static available = () => result.promise;
    start = start;
    abort() {}
  } };
  t.after(() => {
    if (original) (globalThis as any).window = original;
    else delete (globalThis as any).window;
  });
  const stop = startBrowserSpeech({lang:'zh-CN', onReady() {}, onFinal() {}, onError}, true);
  stop();
  result.resolve('available');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(start.mock.callCount(), 0);
  assert.equal(onError.mock.callCount(), 0);
});
