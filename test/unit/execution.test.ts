import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeStep } from '../../src/background/execution';

test('执行顺序：配方命中不发请求，逐层回退直到第一项执行', async () => {
  for (const found of ['recipe', 'webmcp', 'dom', 'vision', 'primary']) {
    const visited: string[] = [];
    const attempt = (layer: string) => {
      visited.push(layer);
      return layer === found;
    };
    const result = await routeStep(new AbortController().signal, {
      recipe: async () => attempt('recipe'),
      webmcp: async () => attempt('webmcp') ? { name: 'lookup', readOnly: true } : null,
      dom: async () => attempt('dom') ? { executed: true, action: 'WAIT', summary: 'ok', needsSystem2: false } : null,
      vision: async () => attempt('vision'),
    });
    const order = ['recipe', 'webmcp', 'dom', 'vision'];
    assert.deepEqual(visited, found === 'primary' ? order : order.slice(0, order.indexOf(found) + 1));
    assert.equal(result.layer, found);
  }
});

test('执行层之间收到取消，旧结果不能派发或触发降级', async t => {
  const c = new AbortController();
  const vision = t.mock.fn(async () => true);
  await assert.rejects(routeStep(c.signal, {
    dom: async () => { c.abort(); return null; }, vision,
  }), { name: 'AbortError' });
  assert.equal(vision.mock.callCount(), 0);
});

test('结果未知时停止，禁止下一层重复提交', async t => {
  const dom = t.mock.fn(async () => null);
  await assert.rejects(routeStep(new AbortController().signal, {
    webmcp: async () => { throw new Error('dispatched'); }, dom,
  }), /dispatched/);
  assert.equal(dom.mock.callCount(), 0);
});

test('DOM 明确要求交还主模型，不能通过视觉强行操作', async t => {
  const vision = t.mock.fn(async () => true);
  const result = await routeStep(new AbortController().signal, {
    dom: async () => ({ action: 'BLOCKED', executed: false, summary: '', needsSystem2: true }),
    vision,
  });
  assert.equal(result.layer, 'primary');
  assert.equal(vision.mock.callCount(), 0);
});
