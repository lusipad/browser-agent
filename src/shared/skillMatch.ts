import type { SkillMeta } from './skill';

const words = new Intl.Segmenter('zh', { granularity: 'word' });
const ignore = new Set('当前 这个 这些 所有 帮忙 帮我 请你 请帮 我想 一下 自动 智能 我的 需要 please this that the of to in me my for and all'.split(' '));
const actions = new Set([
  '导出', '导入', '上传', '下载', '取消', '删除', '提交', '发送', '查询', '搜索', '提取', '总结', '翻译',
  'export', 'import', 'upload', 'download', 'cancel', 'delete', 'submit', 'send', 'check', 'search', 'extract', 'summarize', 'translate',
]);

function terms(text: string): Set<string> {
  const result = new Set<string>();
  const normalized = text.normalize('NFKC').toLowerCase()
    .replace(/抽取|抓取/g, '提取').replace(/摘要|概括/g, '总结').replace(/查找|检索/g, '搜索')
    .replace(/页面|本页|文章/g, '网页');
  let previous = '';
  for (const { segment, isWordLike } of words.segment(normalized)) {
    // 分词器会把“月报”等业务词拆成两个单字。
    const single = /^\p{Script=Han}$/u.test(segment);
    const term = single ? previous + segment : segment;
    previous = single ? segment : '';
    if (!isWordLike || term.length < 2 || ignore.has(term)) continue;
    result.add(/^[a-z]{3,}s$/.test(term) && !term.endsWith('ss') ? term.slice(0, -1) : term);
  }
  return result;
}

/** 只使用本地索引；匹配结果供用户选择，不触发执行。 */
export function matchSkills(text: string, skills: SkillMeta[]): SkillMeta[] {
  const input = text.trim();
  if (!input || !skills.length || input.startsWith('/') ||
      /不要|不用|无需|禁止|^别|\b(?:do not|don['’]t|never)\b/i.test(input)) return [];
  const query = [...terms(input)];
  if (!query.length) return [];
  const intent = query.filter(t => actions.has(t));

  const matches = skills.filter(s => s.stepCount > 0).map(skill => {
    const name = terms(skill.name);
    const description = terms(skill.description);
    // 明确表达操作时，不能仅凭“本月订单”把取消误配为导出。
    if (intent.length && !intent.some(t => name.has(t) || description.has(t))) return { skill, score: 0 };
    const inName = query.filter(t => name.has(t)).length;
    const hits = query.filter(t => name.has(t) || description.has(t)).length;
    // 至少两个独立线索，避免仅凭“订单”推荐导出或取消。完整名称允许直接命中。
    const exact = input.toLowerCase() === skill.name.toLowerCase();
    const relevant = exact || (hits >= 2 && (hits * 2 >= query.length || (inName >= 2 && inName === name.size)));
    const score = relevant ? hits * 2 + inName + (exact ? 2 : 0) : 0;
    return { skill, score };
  }).filter(m => m.score > 0)
    .sort((a, b) => b.score - a.score || Number(!!b.skill.pinned) - Number(!!a.skill.pinned));
  // 匹配词数已差一整词时，不展示次选，避免用户混淆同名技能。
  return matches.slice(0, 2).filter(m => m.score >= matches[0].score - 1).map(m => m.skill);
}
