import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_PRESET_SKILLS, toSkillMeta, type SkillMeta } from '../../src/shared/skill';
import { matchSkills } from '../../src/shared/skillMatch';

function skill(id: string, name: string, description = '', pinned = false): SkillMeta {
  return { id, name, description, pinned, stepCount: 1, variableCount: 0, updatedAt: 1, icon: '⚡' };
}

const exportOrders = skill('orders', '导出订单', '将订单另存为 CSV 文件');
const available = [exportOrders, skill('cancel', '取消订单', '取消未发货订单', true)];

test('自然语言按意图推荐，单独出现同一对象或同一动作不算匹配', () => {
  assert.deepEqual(matchSkills('请帮我把本月的订单导出成 CSV', available), [exportOrders]);
  assert.deepEqual(matchSkills('查看订单', available), []);
  assert.deepEqual(matchSkills('导出客户清单', available), []);
});

test('对象与时间相同但操作冲突时不推荐', () => {
  const orders = skill('orders', '导出订单', '生成本月订单报表');
  const invoices = skill('invoices', 'Export invoices', 'Export monthly invoices');
  assert.deepEqual(matchSkills('请取消本月订单', [orders]), []);
  assert.deepEqual(matchSkills('请查询本月订单', [orders]), []);
  assert.deepEqual(matchSkills('delete monthly invoices', [invoices]), []);
  assert.deepEqual(matchSkills('check monthly invoices', [invoices]), []);
});

test('内置技能按中文近义表达和关键词顺序匹配', () => {
  const presets = BUILTIN_PRESET_SKILLS.map(toSkillMeta);
  assert.equal(matchSkills('帮我抽取页面上的表格', presets)[0]?.id, 'preset_table_extract');
  assert.deepEqual(matchSkills('请提取网页表格', presets).map(m => m.id), ['preset_table_extract']);
  assert.equal(matchSkills('总结这个页面', presets)[0]?.id, 'preset_page_summary');
  assert.equal(matchSkills('帮我概括这篇文章', presets)[0]?.id, 'preset_page_summary');
  assert.equal(matchSkills('概括这个网页的核心要点', presets)[0]?.id, 'preset_page_summary');
  assert.equal(matchSkills('github 热门仓库有哪些？', presets)[0]?.id, 'preset_github_trending');
});

test('匹配英文名称与中文描述，忽略大小写、标点、全半角和常见复数', () => {
  const imported = skill('imported', 'export-orders', '导出订单');
  for (const query of ['帮我导出订单', 'Please EXPORT this order', 'ＥＸＰＯＲＴ-orders']) {
    assert.deepEqual(matchSkills(query, [imported]), [imported], query);
  }
});

test('空输入、常用虚词、否定和斜杠指令不会推荐，空技能不参与', () => {
  for (const text of ['', '  ', '这个页面', '订单', '不要导出订单', '/导出订单', '没关系']) {
    assert.deepEqual(matchSkills(text, available), [], text);
  }
  assert.deepEqual(matchSkills("Don't export orders", [skill('en', 'export-orders')]), []);
  assert.deepEqual(matchSkills('导出订单', [{ ...exportOrders, stepCount: 0 }]), []);
});

test('同名技能按描述区分；置顶只能打破平局，并列最多显示两个，不更改原列表', () => {
  const monthly = skill('monthly', '导出订单', '生成月报');
  const weekly = skill('weekly', '导出订单', '生成周报', true);
  const daily = skill('daily', '导出订单', '生成日报');
  const list = [monthly, weekly, daily];
  assert.deepEqual(matchSkills('导出订单月报', list), [monthly]);
  assert.deepEqual(matchSkills('导出订单', list), [weekly, monthly]);
  assert.deepEqual(list, [monthly, weekly, daily]);
});
