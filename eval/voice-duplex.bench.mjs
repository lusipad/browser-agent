// 先启动 scripts/local-speech.py，再运行 node eval/voice-duplex.bench.mjs --extension dist。
// 真实 MV3、Whisper 与本机 WAV 播报。仅用合成语音和虚拟输入。加 --model qwen3-vl:2b 可接本机 18181。
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import path from 'node:path';
import assert from 'node:assert/strict';

const { values } = parseArgs({ options: { extension: { type: 'string', default: 'dist' }, model: { type: 'string' } } });
const dir = path.resolve(values.extension);
const speech = 'http://127.0.0.1:18182/v1/audio/';
const questions = ['请用一句话介绍上海。', '请用一句话介绍北京。'];
const first = '上海是一座位于中国东部沿海地区的美丽城市。';
const tail = '这是不应该播放的上一轮尾句。';
const last = '北京有故宫。';
const modelInputs = [];
const recognitions = [];
const synthesis = [];
let cancelled = false;
const chunk = (content, finish = null) => 'data: ' + JSON.stringify({
  choices: [{ delta: { content }, finish_reason: finish }],
}) + '\n\n';

const server = createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end();
  req.resume();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  if (modelInputs.length === 1) {
    // 保持流未结束，确保回复边生成边朗读。插话时应取消第一轮生成及已经排队的尾句。
    res.on('close', () => { cancelled = !res.writableEnded; });
    res.write(chunk(first));
    res.write(chunk(tail));
  } else {
    res.end(chunk(last, 'stop') + 'data: [DONE]\n\n');
  }
});

async function virtualMic({ speech, questions }) {
  const ctx = new AudioContext();
  await ctx.resume();
  const out = ctx.createMediaStreamDestination();
  const [track] = out.stream.getAudioTracks();
  const clips = [];
  for (const input of questions) {
    const response = await fetch(speech + 'speech', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, language: 'zh' }), redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('生成测试语音失败 HTTP ' + response.status);
    clips.push(await ctx.decodeAudioData(await response.arrayBuffer()));
  }
  const stats = window.stats = { streams: 0, playbacks: [], starts: [], ends: [] };
  navigator.mediaDevices.getUserMedia = async () => {
    stats.streams++;
    return out.stream;
  };
  // 强制走待测的 18182 合成服务，避免调用机器上的其他语音服务。
  window.speechSynthesis.getVoices = () => [];
  window.feed = index => {
    const source = ctx.createBufferSource();
    source.buffer = clips[index];
    source.connect(out);
    stats.starts.push(performance.now());
    source.onended = () => { stats.ends[index] = performance.now(); };
    source.start();
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const record = {};
    this.addEventListener('playing', () => {
      record.start = performance.now();
      stats.playbacks.push(record);
      if (stats.playbacks.length === 1) window.feed(1);
    }, { once: true });
    // 清理对象 URL 时 load() 可移除尚未发布的 pause 事件，emptied 也能验证音频已停。
    const stopped = () => { if (this.paused) record.pause ??= performance.now(); };
    this.addEventListener('pause', stopped, { once: true });
    this.addEventListener('emptied', stopped, { once: true });
    this.addEventListener('ended', () => { record.end = performance.now(); }, { once: true });
    return play.call(this);
  };
  window.trackState = () => track.readyState;
}

let browser, panel;
try {
  if (!values.model) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + (values.model ? 18181 : server.address().port) + '/v1';
  browser = await chromium.launchPersistentContext('', {
    headless: true, channel: 'chromium', locale: 'zh-CN',
    args: ['--mute-audio', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--disable-extensions-except=' + dir, '--load-extension=' + dir,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  await browser.route(/^https?:\/\//, route => {
    const url = route.request().url();
    return [speech + 'speech', speech + 'transcriptions', baseUrl + '/chat/completions'].includes(url)
      ? route.continue() : route.abort();
  });
  browser.on('request', req => {
    if (req.url() === baseUrl + '/chat/completions' && req.method() === 'POST') {
      modelInputs.push(req.postDataJSON().messages.findLast(m => m.role === 'user')?.content);
    }
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 10000 });
  panel = browser.pages()[0];
  await panel.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
  await panel.evaluate(async ({ baseUrl, model }) => {
    await chrome.storage.sync.set({ config: {
      uiLang: 'zh', webMcpEnabled: false, localVision: { enabled: false }, system1: { enabled: false },
      providers: [{ id: 'local', name: model ? '本机' : '模拟服务', apiKey: 'local', baseUrl }],
      models: [{ id: 'chat', label: model || 'Chat', vision: false }],
      bindings: [{ id: 'chat', modelId: 'chat', providerId: 'local', apiModelName: model || 'chat', enabled: true }],
      defaultBindingId: 'chat', advanced: { temperature: 0, maxTokens: 160, planning: false, maxRetries: 0, maxIterations: 1, autoScreenshot: false },
    } });
  }, { baseUrl, model: values.model });
  await panel.goto(new URL('/sidepanel.html', worker.url()).href);
  await panel.evaluate(virtualMic, { speech, questions });
  panel.on('request', req => {
    if (req.url() === speech + 'speech') synthesis.push(req.postDataJSON().input);
  });
  panel.on('response', res => {
    if (res.url() === speech + 'transcriptions') recognitions.push(res.json().then(body => body.text).catch(() => null));
  });
  await panel.locator('[data-voice-toggle]').click();
  await panel.locator('[data-voice-source]').selectOption('local');
  await panel.locator('[data-voice-duplex]').check();
  await panel.locator('[data-voice-feedback]').uncheck();
  await panel.locator('[data-voice-start]').click();
  await panel.locator('[data-stage=listening]').waitFor({ timeout: 5000 });
  await panel.evaluate(() => window.feed(0));
  await panel.waitForFunction(() => stats.playbacks[1]?.end || document.querySelector('[data-voice-error],.notice.error'), null, { timeout: 45000 });
  const stats = await panel.evaluate(() => window.stats);
  const transcripts = await Promise.all(recognitions);
  if (values.model) {
    assert.match(synthesis[0], /上海/);
    assert.match(synthesis[1], /北京/);
  } else {
    assert.deepEqual(synthesis, [first, last]);
    assert.ok(cancelled, '插话未取消第一轮生成');
  }
  assert.equal(transcripts.length, 2);
  assert.match(transcripts[0], /上海/);
  assert.match(transcripts[1], /北京/);
  assert.deepEqual(modelInputs, transcripts, '新一轮的最后一条用户消息必须只包含本轮转写');
  assert.equal(stats.streams, 1);
  assert.equal(stats.playbacks.length, 2);
  const [old, reply] = stats.playbacks;
  const interruptMs = Math.round(old.pause - stats.starts[1]);
  assert.ok(!old.end && interruptMs > 0 && interruptMs < 750, '第一轮播放没有及时中止');
  assert.ok(reply.end > reply.start, '第二轮没有自然播完');
  assert.equal(await panel.evaluate(() => trackState()), 'live');
  await panel.locator('[data-voice-stop]').click();
  assert.equal(await panel.evaluate(() => trackState()), 'ended');
  console.log(JSON.stringify({ model: values.model || 'fixture', transcripts, modelInputs, synthesis, interruptMs,
    cancelled: values.model ? undefined : cancelled, streams: stats.streams,
    responseMs: stats.playbacks.map((r, i) => Math.round(r.start - stats.ends[i])),
    playbacks: stats.playbacks.length, turnMs: stats.playbacks.map((r, i) => Math.round(r.start - stats.starts[i])) }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ modelInputs, synthesis, cancelled, state: await panel?.evaluate(() => [window.stats, document.body.innerText.slice(-480)]).catch(() => null) }));
  throw error;
} finally {
  await browser?.close();
  if (server.listening) {
    server.closeAllConnections();
    server.close();
  }
}
