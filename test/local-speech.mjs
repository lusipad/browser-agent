// 启动 scripts/local-speech.py 后运行 node --test test/local-speech.mjs。仅读取 WAV，不播放声音。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const speak = (input, language, origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop') =>
  fetch('http://127.0.0.1:18182/v1/audio/speech', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ input, language }),
  });

test('合成拒绝网页来源、空白、超长正文和未支持的语言', async () => {
  assert.equal((await speak('你好', 'zh', 'https://example.test')).status, 403);
  for (const [text, lang] of [['', 'zh'], ['   ', 'en'], ['a'.repeat(241), 'en'], ['hello', 'fr']]) {
    assert.equal((await speak(text, lang)).status, 422);
  }
});

for (const [lang, text] of [['zh', '请点击蓝色按钮。'], ['en', 'Please click the blue button.']]) {
  test('已安装的系统音色能生成完整 WAV · ' + lang, async () => {
    const response = await speak(text, lang);
    if (process.platform !== 'win32') return assert.equal(response.status, 503);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const wav = Buffer.from(await response.arrayBuffer());
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(4) + 8, wav.length);
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.ok(wav.length > 4096 && wav.includes('data'));
  });
}
