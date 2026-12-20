import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVisionEndpoint, requestLocalVision } from '../../src/shared/localVision';

const config = { enabled: true, baseUrl: 'http://127.0.0.1:18181/v1', model: 'qwen3-vl:2b' };
const frame = { goal: '点击蓝色按钮', data: 'AA==', mediaType: 'image/jpeg', width: 1000, height: 800 };
const completion = (result: unknown) => Response.json({
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(result) } }],
});

test('本地视觉只接受显式回环主机和 OpenAI 兼容路径', () => {
  for (const origin of ['http://127.0.0.1:18181', 'https://localhost:11434', 'http://[::1]']) {
    for (const suffix of ['', '/', '/v1/', '/v1/chat/completions']) {
      assert.equal(normalizeVisionEndpoint(origin + suffix), origin + '/v1/chat/completions');
    }
  }
  for (const invalid of [
    '', 'localhost:8080', 'ftp://localhost', 'http://localhost.test', 'https://192.168.1.2:12000',
    'http://127.0.0.2', 'http://127.1', 'http://2130706433', 'http://[::ffff:127.0.0.1]',
    'http://u:p@localhost', 'http://@localhost', 'http://localhost@external.test', 'http://localhost:70000',
    'http://localhost/custom', 'http://localhost/v1?token=123', 'https://localhost/#', 'http://localhost/?',
  ]) assert.throws(() => normalizeVisionEndpoint(invalid), invalid);
});

test('本地视觉只向回环服务发送图文，按当前图片尺寸换算 Qwen 归一化坐标', async t => {
  const send = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:18181/v1/chat/completions');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'qwen3-vl:2b');
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages[1].content[0], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA==' } });
    assert.match(body.messages[1].content[1].text, /点击蓝色按钮/);
    assert.match(body.messages[1].content[1].text, /SCROLL_DOWN/);
    return completion({ kind: 'point', point_2d: [640, 535], label: '蓝色' });
  });
  assert.deepEqual(await requestLocalVision(config, { ...frame, recentActions: ['SCROLL_DOWN'] }),
    { kind: 'point', coordinate: [640, 428], label: '蓝色' });
  assert.equal(send.mock.callCount(), 1);
});

test('只读选区只接受文本，定位请求不能用自报完成或多动作放行', async t => {
  const point = { kind: 'point', point_2d: [500, 500], label: '确认' };
  const answer = { kind: 'answer', text: 'A102' };
  let reply: unknown = answer;
  t.mock.method(globalThis, 'fetch', async () => completion(reply));
  const read = { ...frame, readOnly: true };
  assert.deepEqual(await requestLocalVision(config, read), answer);
  reply = point;
  assert.deepEqual(await requestLocalVision(config, read), { kind: 'blocked' });
  for (reply of [answer, null, [point], [point, point], { kind: 'DONE' }, { ...point, action: 'submit' },
    { ...point, kind: 'execute' }, { ...point, label: '' }, { kind: 'blocked' }]) {
    assert.deepEqual(await requestLocalVision(config, frame), { kind: 'blocked' });
  }
});

test('坐标必须是一对 0–1000 整数，边界映射不能超出最后一个像素', async t => {
  let coords: unknown = [1000, 1000];
  t.mock.method(globalThis, 'fetch', async () => completion({ kind: 'point', label: '目标', point_2d: coords }));
  assert.deepEqual(await requestLocalVision(config, frame), { kind: 'point', label: '目标', coordinate: [999, 799] });
  for (coords of [[0.6, 0.5], [1001, 12], [50, -3], ['100', 10], [150, 200, 300], [[100, 100], [200, 200]], [null, null], {}]) {
    assert.deepEqual(await requestLocalVision(config, frame), { kind: 'blocked' });
  }
});

test('Qwen 可以省略标签，标签缺失仍不允许夹带其他指令', async t => {
  const point = { kind: 'point', point_2d: [604, 634] };
  let output: unknown = point;
  t.mock.method(globalThis, 'fetch', async () => completion(output));
  assert.deepEqual(await requestLocalVision(config, frame), { kind: 'point', coordinate: [604, 507], label: undefined });
  output = { ...point, action: 'click' };
  assert.deepEqual(await requestLocalVision(config, frame), { kind: 'blocked' });
});

test('截断、多候选、夹带工具调用或非 JSON 输出都不能变成点击', async t => {
  const content = JSON.stringify({ kind: 'point', label: '目标', point_2d: [100, 200] });
  const ok = { message: { content }, finish_reason: 'stop' };
  let choices: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices }));
  for (choices of [undefined, [], [ok, ok], [{ ...ok, finish_reason: 'length' }], [{ message: { role: 'user', content } }],
    [{ message: { content, tool_calls: { name: 'click' } } }],
    [{ message: { content, tool_calls: [{ name: 'click' }] } }], [{ message: { content: content + content } }]]) {
    assert.deepEqual(await requestLocalVision(config, frame), { kind: 'blocked' });
  }
});

test('禁用、本地配置错误或输入不是有效截图时零请求', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => completion({ kind: 'blocked' }));
  for (const invalid of [{ enabled: false }, { model: ' ' }, { baseUrl: 'https://external.test/v1' }]) {
    await assert.rejects(requestLocalVision({ ...config, ...invalid }, frame));
  }
  for (const invalid of [{ width: 0 }, { height: NaN }, { data: '' }, { data: 'https://external.test' }, { mediaType: 'text/html' }]) {
    await assert.rejects(requestLocalVision(config, { ...frame, ...invalid }));
  }
  assert.equal(send.mock.callCount(), 0);
});

test('本地视觉取消和超时覆盖响应体读取，迟到的结果不能恢复点击', async t => {
  const stop = new AbortController();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const send = t.mock.method(globalThis, 'fetch', async (_, init) => {
    // 服务忽略取消并返回有效 JSON，客户端仍须丢弃这个已过期的决定。
    const res = completion({ kind: 'point', point_2d: [10, 20], label: '下一步' });
    const read = res.json.bind(res);
    res.json = async () => {
      if (!stop.signal.aborted) stop.abort();
      else timeout.abort(new DOMException('Timed out', 'TimeoutError'));
      assert.ok(init.signal.aborted);
      return read();
    };
    return res;
  });
  await assert.rejects(requestLocalVision(config, frame, stop.signal), { name: 'AbortError' });
  await assert.rejects(requestLocalVision(config, frame, stop.signal), { name: 'AbortError' });
  await assert.rejects(requestLocalVision(config, frame), { name: 'TimeoutError' });
  assert.equal(send.mock.callCount(), 2);
});

test('模型失败不重试，不在错误中回显服务端内容', async t => {
  const send = t.mock.method(globalThis, 'fetch', async () => new Response('private', { status: 503 }));
  await assert.rejects(requestLocalVision(config, frame), { message: 'Local vision HTTP 503' });
  assert.equal(send.mock.callCount(), 1);
});

test('本地服务返回格式不是 JSON 时拒绝并避免回显内容', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('private data'));
  await assert.rejects(requestLocalVision(config, frame), { message: 'Invalid local vision response.' });
});
