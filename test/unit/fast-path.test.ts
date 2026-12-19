import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runTurn } from '../../src/background/agent';
import { Session } from '../../src/background/session';
import { DEFAULT_CONFIG } from '../../src/shared/settings';

function fastSession(t: TestContext) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg.system1!, { enabled: true, apiKey: 'mock', model: 'jev-1.16.0' });
  Object.assign(cfg.advanced, { planning: false, maxIterations: 2 });
  cfg.sites.allowed = ['shop.test'];
  const session = new Session(1, cfg);
  session.currentTabId = 7;
  const tab = { id: 7, url: 'https://shop.test/orders?token=private', status: 'complete' };
  t.mock.method(chrome.storage.sync, 'get', async () => ({ config: cfg }));
  t.mock.method(chrome.storage.local, 'get', async () => ({}));
  t.mock.method(chrome.tabs, 'get', async () => tab);
  const calls: string[] = [];
  const bodies: string[] = [];
  const meta = { url: tab.url, title: '订单' };
  t.mock.method(chrome.scripting, 'executeScript', async ({ args }) => {
    calls.push(args[0]);
    return [{ result: { meta, elements: [{ ref: '1', role: 'button', name: '详情', inView: true }] } }];
  });
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    bodies.push(init.body);
    return Response.json({ action: 'BLOCKED', confidence: 1, model: 'jev-1.16.0' });
  });
  return { cfg, session, calls, bodies, meta };
}

test('runTurn: 未获站点许可时，快路径不采集页面、不发出模型请求', async t => {
  const { cfg, session, calls, bodies } = fastSession(t);
  cfg.sites.allowed = [];
  cfg.safety.confirmNewSite = true;
  const approval = t.mock.method(session, 'requestApproval', async () => 'deny' as const);
  await runTurn(session, '查看详情');
  assert.equal(approval.mock.callCount(), 1);
  assert.ok(!calls.includes('collect'));
  assert.equal(bodies.length, 0);
});

test('runTurn: 采集结果与授权页面不一致时不发送', async t => {
  const { session, bodies, meta } = fastSession(t);
  meta.url = 'https://another.test/';
  await runTurn(session, '查看详情');
  assert.equal(bodies.length, 0);
});

test('runTurn: 决策请求去除 URL 查询参数并在时间线标明实际模型', async t => {
  const { session, bodies } = fastSession(t);
  await runTurn(session, '查看详情');
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0].includes('private'));
  assert.ok(session.timeline.some(i => i.kind === 'tool' && i.name.includes('jev-1.16.0')));
});
