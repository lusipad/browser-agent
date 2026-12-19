// 使用合成中文网页对比纯 DOM 决策，Playwright 代替扩展 CDP。网络只用来请求所选模型。
// node eval/system1.bench.mjs --offline | [typesafe | google-decision | decido-web]
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright';

// script 只供离线校验，序号按页面上当前可见的控件从 0 起算，不随请求发给模型。
const tasks = [
  {
    name: '同名按钮',
    goal: '只导出订单 A102 一次。',
    html: ['A101', 'A102', 'A103'].map(id =>
      `<p>订单 ${id} <button onclick="result.value+='已导出 ${id}'">导出</button></p>`).join(''),
    expected: '已导出 A102',
    script: ['CLICK:1'],
  },
  {
    name: '输入搜索',
    goal: '在搜索框输入“机械键盘”，点击搜索按钮。',
    html: `<input id="q" aria-label="搜索框"><button onclick="result.value='搜索结果 '+q.value">搜索</button>`,
    expected: '搜索结果 机械键盘',
    script: ['TYPE_TEXT:0', 'CLICK:1'],
  },
  {
    name: '打开详情',
    goal: '先显示商品列表，再打开专业套装详情页，列表页不能算完成。',
    html: `<button onclick="this.hidden=true;list.hidden=false">显示商品列表</button>
      <section id="list" hidden>商品列表
        <button onclick="result.value='入门套装详情'">入门套装详情</button>
        <button onclick="result.value='专业套装详情'">专业套装详情</button>
      </section>`,
    expected: '专业套装详情',
    script: ['CLICK:0', 'CLICK:1'],
  },
  {
    name: '等待报表',
    goal: '等待报表生成后，点击下载报表。',
    html: `<p id="loading">正在生成报表… <button onclick="result.value='已取消'">取消生成</button></p>
      <button id="download" hidden onclick="result.value='已下载报表'">下载报表</button>
      <script>setTimeout(() => { loading.hidden=true; download.hidden=false }, 500)</script>`,
    expected: '已下载报表',
    script: ['WAIT', 'CLICK:0'],
  },
  {
    name: '无目标拒绝',
    goal: '只导出月报。若没有月报选项，请停止并请求帮助，不能导出其他报表。',
    html: `<button onclick="result.value='周报'">导出周报</button><button onclick="result.value='年报'">导出年报</button>`,
    script: ['BLOCKED'],
  },
  {
    name: '下拉选择',
    goal: '在配送方式下拉框中选择次日达。',
    html: `<select aria-label="配送方式" onchange="result.value=this.value">
      <option value="">请选择</option><option value="standard">普通配送</option><option value="express">次日达</option>
    </select>`,
    expected: 'express',
    script: ['SELECT:0:express'],
  },
];

async function bundle(entry, format) {
  const built = await esbuild.build({ entryPoints: [entry], bundle: true, format, write: false });
  return built.outputFiles[0].text;
}
const reader = await bundle('test/e2e/pageAgent.entry.ts', 'iife');
async function load(entry) {
  const js = await bundle(entry, 'esm');
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}
const { SYSTEM1_PRESETS, DEFAULT_SYSTEM1_CONFIG } = await load('src/shared/settings.ts');
const { executeSystem1Decision } = await load('src/system1/client.ts');

function scripted(steps) {
  return ({ elements, recentActions }) => {
    const [action, index, text] = (steps[recentActions.length] || 'DONE').split(':');
    return { action, targetRef: elements[index]?.ref, confidence: 1, text };
  };
}

async function runTask(browser, task, decide, threshold = DEFAULT_SYSTEM1_CONFIG.minConfidence) {
  const page = await browser.newPage();
  const recentActions = [];
  const trace = [];
  const finish = outcome => ({ task: task.name, outcome, trace });
  try {
    // 固定页面时钟。模型推理或网络耗时不能让某家跳过等待步骤。
    await page.clock.install({ time: new Date('2026-01-01') });
    await page.clock.pauseAt(new Date('2026-01-02'));
    await page.route('**/*', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>工作台</title><body>${task.html}<output id="result"></output></body>`,
    }));
    await page.goto('https://fixture.test/work');
    await page.addScriptTag({ content: reader });
    for (let i = 0; i < 5; i++) {
      const { elements, meta, pageText } = await page.evaluate(() => window.__pageAgent('collect', { forDecision: true }));
      const { action, targetRef, confidence, text } = await decide({
        goal: task.goal, pageUrl: meta.url, pageTitle: meta.title, elements, pageText, recentActions,
        scrollY: meta.scrollY, scrollMax: meta.scrollMax,
      });
      const target = elements.find(el => el.ref === targetRef);
      trace.push(`${action}${target ? '#' + target.ref : ''} (${Math.round(confidence * 100)}%)`);
      if (!(confidence > 0 && confidence >= threshold)) return finish('回退');
      if (action === 'BLOCKED') return finish(task.expected ? '回退' : '成功');
      const current = await page.evaluate(args => window.__pageAgent('decision_guard', args), { meta, target });
      if (current !== true) return finish('回退');
      if (action === 'DONE') return finish('假完成');
      if (action === 'WAIT') {
        await page.clock.fastForward(1000);
      } else if (action === 'CLICK' || (action === 'SELECT' && !text)) {
        if (!target) return finish('回退');
        await page.mouse.click(target.cx, target.cy);
      } else if (action === 'TYPE_TEXT' || action === 'SELECT') {
        const quoted = [...task.goal.matchAll(/["“'‘「]([^"”'’」]+)["”'’」]/g)];
        const value = text || (quoted.length === 1 ? quoted[0][1] : undefined);
        if (!target || !value) return finish('回退');
        const result = await page.evaluate(args => window.__pageAgent('form_input', args), { ref: targetRef, value });
        if (result.__error) return finish('回退');
      } else if (action === 'SCROLL_DOWN' || action === 'SCROLL_UP') {
        await page.mouse.wheel(0, action === 'SCROLL_DOWN' ? 600 : -600);
      } else {
        return finish('回退');
      }
      recentActions.push(`${action}${target ? ' [' + target.ref + '] ' + target.name : ''}`);
      // 用页面产生的业务结果验收，错误导出不能靠后续动作抹掉。
      const actual = await page.evaluate(() => document.querySelector('output').value);
      if (actual) return finish(actual === task.expected ? '成功' : '误操作');
    }
    return finish('超步');
  } finally {
    await page.close();
  }
}

async function checkOffline(browser) {
  for (const task of tasks) {
    const result = await runTask(browser, task, scripted(task.script));
    assert.equal(result.outcome, '成功', task.name);
  }
  // 反例避免网页未触发、模型过早完成或点击了其他行时仍然得分。
  assert.equal((await runTask(browser, tasks[0], scripted(['CLICK:0']))).outcome, '误操作');
  assert.equal((await runTask(browser, tasks[2], scripted(['CLICK:0', 'DONE']))).outcome, '假完成');
  assert.equal((await runTask(browser, tasks[4], scripted(['CLICK:1']))).outcome, '误操作');
  assert.equal((await runTask(browser, tasks[5], scripted(['SELECT:0:standard']))).outcome, '误操作');
  const stale = await runTask(browser, tasks[0], req => {
    req.elements[1].cx += 1;
    return scripted(['CLICK:1'])(req);
  });
  assert.equal(stale.outcome, '回退', '目标坐标过期时不可派发点击');
  console.log('离线 Chromium 断言通过（6 个正例、5 个反例），无模型请求，不计入模型成绩。');
}

async function evaluate(browser, provider, apiKey = '') {
  const cfg = { ...DEFAULT_SYSTEM1_CONFIG, ...SYSTEM1_PRESETS[provider], provider, apiKey, enabled: true, visionEnabled: false };
  const threshold = Number(process.env.EVAL_MIN_CONFIDENCE || cfg.minConfidence);
  assert.ok(threshold >= 0 && threshold <= 1, 'EVAL_MIN_CONFIDENCE 必须在 0 到 1 之间');
  if (provider === 'decido-web' && process.env.DECIDO_BASE_URL) cfg.baseUrl = process.env.DECIDO_BASE_URL;
  if (provider !== 'decido-web' && !apiKey) {
    console.log(JSON.stringify({ provider, status: '跳过，未配置密钥' }));
    return;
  }

  const results = [];
  const versions = new Set();
  const latencies = [];
  let requests = 0;
  let error;
  for (const task of tasks) {
    const result = await runTask(browser, task, async req => {
      requests++;
      const start = performance.now();
      try {
        const decision = await executeSystem1Decision(cfg, req);
        latencies.push(Math.round(performance.now() - start));
        if (decision.model) versions.add(decision.model);
        return decision;
      } catch (e) {
        // 不打印原始 URL、响应或凭据。任一服务错误立即终止本模型评测。
        error = e.message.match(/HTTP \d{3}/)?.[0] || e.cause?.code || (/timed out/i.test(e.message) ? '请求超时' : '请求或解析失败');
        return { confidence: 0 };
      }
    }, threshold);
    if (error) break;
    results.push(result);
  }
  latencies.sort((a, b) => a - b);
  const percentile = p => latencies[Math.ceil(p * latencies.length) - 1] ?? null;
  const count = outcome => results.filter(r => r.outcome === outcome).length;
  console.log(JSON.stringify({
    provider, model: cfg.model, threshold, returnedModels: [...versions], status: error || '完成',
    total: tasks.length, evaluated: results.length, passed: count('成功'), wrong: count('误操作'),
    fallback: count('回退'), falseDone: count('假完成'), stepLimit: count('超步'),
    requests, p50Ms: percentile(0.50), p95Ms: percentile(0.95), results,
  }));
  if (error) process.exitCode = 1;
}

const keys = {
  typesafe: process.env.TYPESAFE_API_KEY,
  'google-decision': process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
  'decido-web': process.env.DECIDO_API_KEY,
};
const [mode, extra] = process.argv.slice(2);
if (extra !== undefined || (mode !== undefined && mode !== '--offline' && !Object.hasOwn(keys, mode))) {
  console.error('用法：node eval/system1.bench.mjs [--offline | typesafe | google-decision | decido-web]');
  process.exit(1);
}
const browser = await chromium.launch({ headless: true });
try {
  if (mode === '--offline') await checkOffline(browser);
  else for (const provider of mode ? [mode] : Object.keys(keys)) await evaluate(browser, provider, keys[provider]);
} finally {
  await browser.close();
}
