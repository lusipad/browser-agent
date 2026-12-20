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
    navigator.mediaDevices.getUserMedia = async () => output.stream;
    window.listen = () => {
      window.stopListening = speech.startLocalSpeech({
        lang: 'zh-CN', onReady: () => { window.ready = true; },
        onSpeechStart: () => { window.starts++; gain.gain.value = 0; },
        onFinal: text => heard.push(text), onError: error => errors.push(error),
      });
    };
  });
});
afterEach(async () => page?.close());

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
