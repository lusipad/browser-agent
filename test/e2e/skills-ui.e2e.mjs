// 在全新的扩展配置中贯通设置页、技能存储、后台和侧栏，不配置模型。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const markdown = `---
name: export-orders
description: 导出订单
schedule:
  enabled: true
allowed-tools: Bash
---
## Steps
1. 打开订单管理
2. 导出订单至 {{format}}
`;

test('SKILL.md 先预览再保存，推荐只打开参数页，导出再导入保留技能语义', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'browser-agent-skills-'));
  let browser;
  t.after(async () => {
    await browser?.close();
    await rm(dir, { recursive: true, force: true });
  });
  await cp('public', dir, { recursive: true });
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  delete manifest.icons;
  delete manifest.action.default_icon;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  await build({
    entryPoints: { background: 'src/background/index.ts', options: 'src/options/main.tsx', sidepanel: 'src/sidepanel/main.tsx' },
    bundle: true, target: 'chrome120', jsx: 'automatic', outdir: dir, define: { 'process.env.NODE_ENV': '"production"' },
  });
  browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, offline: true, acceptDownloads: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  browser.setDefaultTimeout(4000);
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 10000 });
  // 只观察扩展端口，不替换后台。没有模型密钥时同样能检出误发的运行请求。
  await worker.evaluate(() => {
    self.messages = [];
    chrome.runtime.onConnect.addListener(port => port.onMessage.addListener(msg => self.messages.push(msg.type)));
  });
  // 等待首次安装自动打开的设置页，避免它覆盖带技能参数的导航。
  const settings = browser.pages()[0];
  await settings.waitForURL(new URL('/options.html', worker.url()).href, { timeout: 10000 });
  await settings.goto(new URL('/options.html?tab=skills', worker.url()).href);
  const library = () => settings.evaluate(async () => {
    const saved = await chrome.storage.local.get(null);
    return Object.keys(saved).filter(k => k.startsWith('skill:')).map(k => saved[k]);
  });
  const upload = buffer => settings.locator('input[data-skill-import]').setInputFiles({
    name: 'SKILL.md', mimeType: 'text/markdown', buffer,
  });
  const confirm = settings.locator('[data-skill-import-confirm]');
  const row = settings.locator('.skills-nav-name').filter({ hasText: 'export-orders' });
  await Promise.all([
    settings.waitForEvent('dialog').then(dialog => dialog.dismiss()),
    upload(Buffer.from('---\nname: missing-description\n---\nDo not import')),
  ]);
  assert.equal(await confirm.count(), 0);
  assert.deepEqual(await library(), []);
  await upload(Buffer.from(markdown));
  await confirm.waitFor();
  assert.deepEqual(await library(), []);
  await settings.locator('[data-skill-import-cancel]').click();
  await confirm.waitFor({ state: 'hidden' });
  assert.deepEqual(await library(), []);
  await upload(Buffer.from(markdown));
  await confirm.click();
  await row.waitFor();
  const [skill] = await library();
  assert.equal(skill.description, '导出订单');
  assert.deepEqual(skill.steps.map(s => s.intent), ['打开订单管理', '导出订单至 {{format}}']);
  assert.deepEqual(skill.variables.map(v => v.name), ['format']);
  assert.ok(!skill.schedule?.enabled);
  assert.ok(!('allowed-tools' in skill));

  const panel = await browser.newPage();
  await panel.goto(new URL('/sidepanel.html', worker.url()).href);
  const input = panel.locator('textarea.input');
  const suggestion = panel.locator(`button[data-skill-match="${skill.id}"]`);
  await input.fill('帮我导出订单');
  await suggestion.waitFor();
  await panel.locator('[data-dismiss-matches]').click();
  await suggestion.waitFor({ state: 'hidden' });
  assert.ok(await panel.locator('.send-btn').isEnabled());
  await input.fill('请导出订单');
  await suggestion.waitFor();
  await input.fill('天气如何');
  await suggestion.waitFor({ state: 'hidden' });
  await input.fill('帮我导出订单');
  await suggestion.click();
  await panel.locator('.skill-run-view .skill-var-input').waitFor();
  assert.equal(await panel.locator('.skill-hero-name').innerText(), skill.name);
  assert.equal(await panel.locator('.skill-run-btn').isDisabled(), true);
  await panel.locator('.skill-run-view .skill-var-input').fill('CSV');
  assert.equal(await panel.locator('.skill-run-btn').isEnabled(), true);
  assert.match(await panel.locator('.skill-steps-preview').innerText(), /导出订单至 CSV/);
  assert.equal(await input.inputValue(), '帮我导出订单');
  const messages = await worker.evaluate(() => self.messages);
  assert.ok(messages.includes('hello'));
  assert.ok(!messages.includes('run_skill') && !messages.includes('send'));

  await settings.bringToFront();
  const save = settings.locator('.skills-editor-footer .btn.primary');
  await settings.locator('[data-check-kind="skill"]').selectOption('text');
  assert.ok(await save.isDisabled());
  await settings.locator('[data-check-value="skill"]').fill('导出成功');
  await settings.locator('[data-check-kind="step"]').first().selectOption('text');
  await settings.locator('[data-check-value="step"]').first().fill('订单管理');
  await save.click();
  await settings.locator('.saved-badge').waitFor();
  const download = settings.waitForEvent('download');
  await settings.locator('[data-skill-export-md]').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'SKILL.md');
  const bytes = await readFile(await file.path());
  const text = bytes.toString('utf8');
  assert.match(text, /^---\r?\n[\s\S]*?\n---\r?\n/);
  assert.match(text, /^name: export-orders$/m);
  assert.match(text, /^description: .*导出订单/m);
  assert.match(text, /导出订单至 \{\{format\}\}/);
  assert.doesNotMatch(text, /allowed-tools|schedule:/);
  assert.ok(!text.includes(skill.id));
  await upload(bytes);
  await confirm.click();
  await row.nth(1).waitFor();
  const copy = (await library()).find(item => item.id !== skill.id);
  assert.equal(copy.name, skill.name);
  assert.deepEqual(copy.expect, { kind: 'text', value: '导出成功' });
  assert.deepEqual(copy.steps[0], { ...skill.steps[0], expect: { kind: 'text', value: '订单管理' } });
  assert.deepEqual(copy.steps[1], skill.steps[1]);
  assert.deepEqual(copy.variables, skill.variables);
});
