import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSkillMarkdown, parseSkillMarkdown } from '../../src/shared/skillMarkdown';
import { BUILTIN_PRESET_SKILLS, type Skill } from '../../src/shared/skill';

test('SKILL.md: 识别 BOM、CRLF、折叠描述和编号步骤，提取模板变量', () => {
  const raw = `---
name: 'export-orders'
description: >-
  Export orders:
  when asked to save a report.
allowed-tools: Bash(*)
metadata:
  name: ignore-this
---
# 导出订单

## 步骤
1. 打开订单管理
2. 导出订单至 {{format}}，记录 {{format}} 文件名`;
  const skill = parseSkillMarkdown('\ufeff' + raw.replaceAll('\n', '\r\n'));
  assert.equal(skill.name, 'export-orders');
  assert.equal(skill.description, 'Export orders: when asked to save a report.');
  assert.deepEqual(skill.steps, [{ intent: '打开订单管理' }, { intent: '导出订单至 {{format}}，记录 {{format}} 文件名' }]);
  assert.deepEqual(skill.variables.map(v => v.name), ['format']);
  assert.equal(skill.schedule, undefined);
  assert.notEqual(skill.id, parseSkillMarkdown(raw).id);
});

test('SKILL.md: 自由正文不丢失约束与代码示例，不传递权限、调度和本地配方', () => {
  const body = '# 前提\n只在已登录时操作。\n\n- 提取表格\n- 只读\n\n~~~json\n{"recipe":{"action":"click"}}\n~~~';
  const skill = parseSkillMarkdown([
    '---', 'name: "daily-digest"', "description: 'It''s safe #1' # ignored",
    'id: trusted', 'schedule:', '  enabled: true', 'allowed-tools: Bash', '---', body,
  ].join('\n'));
  assert.equal(skill.description, "It's safe #1");
  assert.deepEqual(skill.steps, [{ intent: body }]);
  assert.notEqual(skill.id, 'trusted');
  assert.equal(skill.schedule, undefined);
  assert.equal('allowed-tools' in skill, false);
});

test('SKILL.md: 非法前置区、空指令、重复字段、无效标识符均拒绝', () => {
  for (const name of ['', 'Two Words', 'Upper', '--abc', 'a--b', 'a-', 'a'.repeat(65)]) {
    assert.throws(() => parseSkillMarkdown('---\nname: ' + name + '\ndescription: ok\n---\nbody'), /name/);
  }
  for (const text of ['missing', '---\nname: only\n---\nbody',
    '---\nname: ok\ndescription: hi\n---\n', '---\nname: a\nname: b\ndescription: hi\n---\nbody',
    '---\nname: ok\ndescription: !!tag bad\n---\nbody', '---\nname: ok\ndescription: ' + 'x'.repeat(1025) + '\n---\nbody',
  ]) assert.throws(() => parseSkillMarkdown(text));
});

const sample: Skill = {
  id: 'local-id', sourceConvId: 'private-chat', version: 7, createdAt: 1, updatedAt: 1, icon: '🔍',
  name: '订单查询 / Search', description: '说明: 使用 "商品" #标签',
  schedule: { enabled: true, frequency: 'daily' },
  variables: [
    { name: 'query', label: '搜索词', type: 'string', required: true, default: '用户示教值', placeholder: '上次输入' },
    { name: 'count', label: '数量', type: 'number', required: false },
  ],
  steps: [
    { intent: '搜索 {{query}}', url: 'https://example.com/search?q={{query}}', note: '保留搜索条件',
      recipe: { action: 'click', selector: '#secret', valueTemplate: '授权密钥' },
      expect: { kind: 'text', value: '{{query}} 的结果' } },
    { intent: '仅取前 {{count}} 条\n保留顺序', expect: { kind: 'visible', value: '#private' } },
  ],
  expect: { kind: 'url', value: 'https://example.com/results' },
};

test('SKILL.md: 往返保留显示名、参数、说明和验收条件，只导出可移植内容', () => {
  const text = formatSkillMarkdown(sample);
  assert.match(text, /^---\nname: [a-z0-9-]{1,64}\ndescription:/);
  assert.doesNotMatch(text, /#secret|#private|授权密钥|local-id|private-chat|用户示教值|上次输入|schedule|recipe/);
  const skill = parseSkillMarkdown(text);
  assert.equal(skill.name, sample.name);
  assert.equal(skill.description, sample.description);
  assert.deepEqual(skill.variables, [
    { name: 'query', label: '搜索词', type: 'string', required: true },
    sample.variables[1],
  ]);
  const { recipe, ...first } = sample.steps[0];
  assert.deepEqual(skill.steps, [first, { intent: sample.steps[1].intent }]);
  assert.deepEqual(skill.expect, sample.expect);
  assert.equal(skill.schedule, undefined);
  assert.notEqual(skill.id, sample.id);
  assert.equal(formatSkillMarkdown(skill), text);
});

test('SKILL.md: 拦截说明和地址中常见的明文密钥，允许参数化令牌', () => {
  for (const note of [
    'https://a.test/?access_token=private',
    'https://u:p@example.test/file',
    'Authorization: Bearer privatedata',
    'sk-' + 'x'.repeat(28),
  ]) {
    assert.throws(() => formatSkillMarkdown({ ...sample, steps: [{ intent: '登录', note }] }), /credential/);
  }
  const text = formatSkillMarkdown({
    ...sample, steps: [{ intent: '登录', url: 'https://a.test/?access_token={{token}}' }],
  });
  assert.match(text, /\{\{token\}\}/);
});

test('SKILL.md: 中文显示名使用兼容的短标识，模板内置变量不变成参数', () => {
  const text = formatSkillMarkdown({
    ...sample, name: '导出订单'.repeat(16), description: '', variables: [],
    steps: [{ intent: '打开 {{current_url}}，核对 {{today}} {{now}} 的记录' }],
  });
  assert.match(text, /^---\nname: [a-z0-9]+(?:-[a-z0-9]+)*\n/);
  assert.ok(text.split('\n')[1].length <= 70);
  const parsed = parseSkillMarkdown(text);
  assert.equal(parsed.name, '导出订单'.repeat(16));
  assert.equal(parsed.description, parsed.name);
  assert.deepEqual(parsed.variables, []);
});

test('SKILL.md: 所有内置技能均可往返，纯数字名称仍能按 YAML 字符串读取', () => {
  for (const skill of BUILTIN_PRESET_SKILLS) {
    const text = formatSkillMarkdown(skill);
    const parsed = parseSkillMarkdown(text);
    assert.equal(parsed.name, skill.name);
    assert.deepEqual(parsed.steps, skill.steps);
    assert.match(text, /^---\nname: [a-z][a-z0-9-]{0,63}\n/);
  }
});
