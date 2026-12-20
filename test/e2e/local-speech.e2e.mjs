// 用 Web Audio 生成音源，测试不申请麦克风权限，也不访问真实识别服务。
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const endpoint = 'http://127.0.0.1:18182/v1/audio/transcriptions';
let browser, page, bundle;

before(async () => {
  const result = await build({
    entryPoints: ['src/sidepanel/localSpeech.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'speech', target: 'chrome120',
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
});
after(async () => browser?.close());
beforeEach(async () => {
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => route.request().url() === 'http://127.0.0.1:18182/test'
    ? route.fulfill({ contentType: 'text/html', body: '<title>Local speech</title>' }) : route.abort());
  await page.goto('http://127.0.0.1:18182/test');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(async () => {
    const audio = new AudioContext();
    await audio.resume();
    const source = audio.createOscillator();
    const output = audio.createMediaStreamDestination();
    const gain = audio.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(output);
    source.start();
    window.track = output.stream.getAudioTracks()[0];
    window.heard = [];
    window.errors = [];
    window.starts = 0;
    window.speak = () => { gain.gain.value = 0.3; };
    window.shortPhrase = () => {
      // 先静音，再用强音起头、弱音收尾，检查转写文件实际保留了哪些采样。
      const start = audio.currentTime + 1.4;
      gain.gain.setValueAtTime(0.35, start);
      gain.gain.setValueAtTime(0.08, start + 0.09);
      gain.gain.setValueAtTime(0, start + 0.32);
    };
    window.clicks = () => {
      const start = audio.currentTime + 0.05;
      for (let i = 0; i < 7; i++) {
        const at = start + i * 0.13;
        gain.gain.setValueAtTime(0.3, at);
        gain.gain.setValueAtTime(0, at + 0.012);
      }
      window.noiseOver = () => audio.currentTime > start + 1.5;
    };
    navigator.mediaDevices.getUserMedia = async () => output.stream;
    window.listen = (overrides = {}) => {
      window.stopListening = speech.startLocalSpeech({
        lang: 'zh-CN', onReady: () => { window.ready = true; },
        onSpeechStart: () => { window.starts++; gain.gain.value = 0; },
        onFinal: text => heard.push(text), onError: error => errors.push(error),
        ...overrides,
      });
    };
  });
});
afterEach(async () => page?.close());

test('零散的短脉冲不会累计为插话或发送语音', async () => {
  let requests = 0;
  await page.route(endpoint, route => {
    requests++;
    return route.fulfill({ json: { text: '误识别' } });
  });
  await page.evaluate(() => listen());
  await page.waitForFunction(() => window.ready);
  await page.evaluate(() => clicks());
  await page.waitForFunction(() => noiseOver());
  assert.deepEqual(await page.evaluate(() => { stopListening(); return [starts, heard, errors]; }), [0, [], []]);
  assert.equal(requests, 0);
});

test('静音后只发送短句，WebM 中保留首音和末尾的弱音', async () => {
  await page.route(endpoint, route => route.fulfill({ json: { text: '接管' } }));
  await page.evaluate(() => listen({ onSpeechStart: () => { window.starts++; } }));
  await page.waitForFunction(() => window.ready);
  const request = page.waitForRequest(endpoint);
  await page.evaluate(() => shortPhrase());
  const received = await request;
  const body = new Response(received.postDataBuffer(), { headers: { 'content-type': received.headers()['content-type'] } });
  const webm = (await body.formData()).get('file');
  const result = await page.evaluate(async data => {
    const context = new AudioContext();
    const clip = await context.decodeAudioData(Uint8Array.from(atob(data), ch => ch.charCodeAt(0)).buffer);
    await context.close();
    const samples = clip.getChannelData(0);
    const first = samples.findIndex(v => Math.abs(v) > 0.03);
    const high = samples.findLastIndex(v => Math.abs(v) > 0.17);
    const last = samples.findLastIndex(v => Math.abs(v) > 0.03);
    return { lead: first / clip.sampleRate, strong: (high - first) / clip.sampleRate, total: (last - first) / clip.sampleRate };
  }, Buffer.from(await webm.arrayBuffer()).toString('base64'));
  assert.ok(result.lead >= 0 && result.lead < 0.25, JSON.stringify(result));
  assert.ok(result.strong > 0.045 && result.strong < 0.13, JSON.stringify(result));
  assert.ok(result.total > 0.27 && result.total < 0.36, JSON.stringify(result));
  await page.waitForFunction(() => heard.length === 1);
  assert.deepEqual(await page.evaluate(() => { stopListening(); return [starts, heard, errors]; }), [1, ['接管'], []]);
});

test('本地语音仅按有声分句发送 WebM，收到终稿后可继续下一句', async () => {
  const requests = [];
  await page.route(endpoint, async route => {
    requests.push(route.request().postDataBuffer().toString('latin1'));
    await route.fulfill({ json: { text: requests.length === 1 ? '  蓝色  ' : '暂停' } });
  });
  await page.evaluate(() => listen());
  await page.waitForFunction(() => window.ready);
  for (let n = 1; n <= 2; n++) {
    await page.evaluate(() => speak());
    await page.waitForFunction(n => heard.length === n, n);
    assert.equal(await page.evaluate(() => starts), n);
  }
  assert.deepEqual(await page.evaluate(() => { stopListening(); return [heard, errors, track.readyState]; }),
    [['蓝色', '暂停'], [], 'ended']);
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.match(body, /name="file"; filename="[^"]+\.webm"/);
    assert.match(body, /name="language"\r\n\r\nzh\r\n/);
    assert.match(body, /name="model"\r\n\r\nSystran\/faster-whisper-small/);
  }
});

test('只把识别为空的片段标记为无语音，原麦克风仍可立即识别下一句', async () => {
  let count = 0;
  await page.route(endpoint, route => route.fulfill({ json: { text: ++count === 1 ? '  ' : '继续' } }));
  await page.evaluate(() => {
    window.states = [];
    listen({ onTranscribing: () => states.push('transcribing'), onSilence: () => states.push('silence') });
  });
  await page.waitForFunction(() => window.ready);
  await page.evaluate(() => speak());
  await page.waitForFunction(() => states.includes('silence') || heard.length);
  assert.deepEqual(await page.evaluate(() => [states, heard, track.readyState]), [['transcribing', 'silence'], [], 'live']);
  await page.evaluate(() => speak());
  await page.waitForFunction(() => heard.length === 1);
  assert.deepEqual(await page.evaluate(() => { stopListening(); return [states, heard, errors]; }),
    [['transcribing', 'silence', 'transcribing'], ['继续'], []]);
});

test('关闭后释放迟到的麦克风流，不启动新录音', async () => {
  await page.evaluate(() => {
    const capture = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { window.grant = () => resolve(capture()); });
    listen();
    stopListening();
    grant();
  });
  await page.waitForFunction(() => track.readyState === 'ended');
  assert.deepEqual(await page.evaluate(() => [!!window.ready, heard, errors]), [false, [], []]);
});

for (const callback of ['onSpeechStart', 'onTranscribing']) {
  test(`${callback} 中关闭聆听立即释放麦克风，不转写剩余录音`, async () => {
    const requests = [];
    page.on('request', req => requests.push(req.url()));
    await page.evaluate(name => listen({ [name]: () => stopListening() }), callback);
    await page.waitForFunction(() => window.ready);
    await page.evaluate(() => speak());
    await page.waitForFunction(() => track.readyState === 'ended');
    assert.deepEqual(await page.evaluate(() => [heard, errors]), [[], []]);
    assert.deepEqual(requests, []);
  });
}

test('停止时取消识别请求，迟到结果不能触发任务', async () => {
  const pending = Promise.withResolvers();
  await page.route(endpoint, async route => {
    await pending.promise;
    await route.fulfill({ json: { text: '旧指令' } });
  });
  await page.evaluate(() => listen());
  await page.waitForFunction(() => window.ready);
  const cancelled = page.waitForEvent('requestfailed', req => req.url() === endpoint);
  const started = page.waitForRequest(endpoint);
  await page.evaluate(() => speak());
  await started;
  await page.evaluate(() => stopListening());
  pending.resolve();
  await cancelled;
  assert.deepEqual(await page.evaluate(() => [track.readyState, heard, errors]), ['ended', [], []]);
});

test('旧识别未返回时继续改口，不排队执行过时指令', async () => {
  let count = 0;
  const pending = Promise.withResolvers();
  await page.route(endpoint, async route => {
    const first = ++count === 1;
    if (first) await pending.promise;
    await route.fulfill({ json: { text: first ? '旧指令' : '暂停' } });
  });
  await page.evaluate(() => listen());
  await page.waitForFunction(() => window.ready);
  const started = page.waitForRequest(endpoint);
  await page.evaluate(() => speak());
  await started;
  try {
    await page.evaluate(() => speak());
    await page.waitForFunction(() => heard.length);
  } finally {
    pending.resolve();
  }
  assert.deepEqual(await page.evaluate(() => { stopListening(); return [heard, errors]; }), [['暂停'], []]);
});

test('用户拒绝麦克风时不启动录制，不发音频请求', async () => {
  const calls = [];
  page.on('request', req => calls.push(req.url()));
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError'); };
    listen();
  });
  await page.waitForFunction(() => errors.length);
  assert.deepEqual(await page.evaluate(() => [!!window.ready, heard, errors]), [false, [], ['not-allowed']]);
  assert.deepEqual(calls, []);
});

test('回环端点的重定向不得转发音频，错误时结束音轨', async () => {
  const urls = [];
  page.on('request', req => urls.push(req.url()));
  await page.route(endpoint, route => route.fulfill({ status: 307, headers: { Location: 'https://invalid.test/' } }));
  await page.evaluate(() => listen());
  await page.waitForFunction(() => window.ready);
  await page.evaluate(() => speak());
  await page.waitForFunction(() => errors.length);
  assert.deepEqual(urls, [endpoint]);
  assert.deepEqual(await page.evaluate(() => [track.readyState, heard, errors]), ['ended', [], ['network']]);
});
