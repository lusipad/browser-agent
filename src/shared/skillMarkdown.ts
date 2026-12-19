import type { Skill, SkillCheck, SkillStep, SkillVariable } from './skill';
import { uid } from './util';

// 只读取顶层文本字段。其余 YAML（包括 allowed-tools）不会变成浏览器权限或执行配方。
function headerFields(header: string) {
  const fields = new Map<string, string>();
  const lines = header.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = /^(name|description):[ \t]*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const key = match[1];
    if (fields.has(key)) throw new Error('Duplicate ' + key);
    let value = match[2].trim();
    if (/^[>|][-+]?(?:\s+#.*)?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(value[0] === '>' ? ' ' : '\n');
    } else if (value.startsWith('"')) {
      try {
        const quoted = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(value);
        if (!quoted) throw new Error();
        value = JSON.parse(quoted[1]);
      } catch {
        throw new Error('Invalid quoted ' + key);
      }
    } else if (value.startsWith("'")) {
      const quoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
      if (!quoted) throw new Error('Invalid quoted ' + key);
      value = quoted[1].replaceAll("''", "'");
    } else {
      if (/^[!&*[\]{}#]/.test(value)) throw new Error('Expected text for ' + key);
      value = value.replace(/\s+#.*$/, '');
    }
    fields.set(key, value.trim());
  }
  const name = fields.get('name') ?? '';
  const description = fields.get('description') ?? '';
  if ([...name].length > 64 || !/^[\p{Ll}\p{Lo}\p{N}]+(?:-[\p{Ll}\p{Lo}\p{N}]+)*$/u.test(name)) {
    throw new Error('Invalid SKILL.md name');
  }
  if (!description || [...description].length > 1024) throw new Error('Invalid SKILL.md description');
  return { name, description };
}

function plainSteps(body: string): SkillStep[] {
  // 只拆分独立列表。含前言、约束、代码示例的自由格式文档保留完整正文。
  const list = body.replace(/^(?:# .+\n\s*)?#{1,3} (?:steps|instructions|步骤|操作步骤)\s*\n/i, '');
  const lines = list.split('\n').filter(s => s.trim());
  const marker = /^(?:\d+[.)]|[-*+])\s+(?=\S)/;
  if (!lines.length || !lines.every(s => marker.test(s))) return [{ intent: body }];
  return lines.map(line => ({ intent: line.replace(marker, '') }));
}

function readWorkflow(body: string, skill: Skill) {
  let current: SkillStep | undefined;
  for (const line of body.split('\n')) {
    if (line.startsWith('    ') && current) {
      current.intent += '\n' + line.slice(4);
      continue;
    }
    if (!line.trim() || line === '## Inputs' || line === '## Steps') continue;
    const variable = /^- \{\{([a-zA-Z_]\w*)\}\} \((string|number|boolean), (required|optional)\) (.+)$/.exec(line);
    const step = /^\d+\. (.+)/.exec(line);
    const field = /^   - (URL|Note): (.+)$/.exec(line);
    const check = /^(   - Expect|Result) (text|url): (.+)$/.exec(line);
    if (line.startsWith('# ') && !current) {
      skill.name = line.slice(2).trim() || skill.name;
    } else if (variable && !Object.hasOwn(Object.prototype, variable[1])) {
      skill.variables.push({ name: variable[1], label: variable[4], type: variable[2] as SkillVariable['type'], required: variable[3] === 'required' });
    } else if (step) {
      current = { intent: step[1] };
      skill.steps.push(current);
    } else if (field && current) {
      if (field[1] === 'URL') current.url = field[2];
      else current.note = field[2];
    } else if (check && current) {
      const target = check[1] === 'Result' ? skill : current;
      target.expect = { kind: check[2] as 'url' | 'text', value: check[3] };
    } else {
      throw new Error('Invalid Browser Agent instruction');
    }
  }
  if (!skill.steps.length) throw new Error('Missing SKILL.md steps');
}

export function parseSkillMarkdown(text: string): Skill {
  const document = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(document);
  if (!header) throw new Error('Missing SKILL.md frontmatter');
  const { name, description } = headerFields(header[1]);
  const body = document.slice(header[0].length).trim();
  if (!body) throw new Error('Missing SKILL.md instructions');
  const now = Date.now();
  const skill: Skill = {
    id: uid('skill'), name, description, icon: '⚡', version: 1, createdAt: now, updatedAt: now,
    variables: [], steps: [],
  };
  if (/^metadata:\n  browser-agent: "1"$/m.test(header[1])) readWorkflow(body, skill);
  else skill.steps = plainSteps(body);
  const seen = new Set(['current_url', 'current_title', 'today', 'now', ...skill.variables.map(v => v.name)]);
  for (const [, key] of body.matchAll(/\{\{([a-zA-Z_]\w*)\}\}/g)) {
    if (!seen.has(key) && !Object.hasOwn(Object.prototype, key)) {
      seen.add(key);
      skill.variables.push({ name: key, label: key, type: 'string', required: true });
    }
  }
  return skill;
}

const oneLine = (text: string) => text.replace(/[\r\n]+/g, ' ').trim();

function portableCheck(prefix: string, check?: SkillCheck): string[] {
  return check && (check.kind === 'text' || check.kind === 'url')
    ? [prefix + ' ' + check.kind + ': ' + oneLine(check.value)] : [];
}

/** 正文是可移植步骤的唯一来源，不把浏览器配方、默认值或调度信息塞进隐藏字段。 */
export function formatSkillMarkdown(skill: Skill): string {
  const title = oneLine(skill.name);
  if (!title || !skill.steps.length || skill.steps.some(s => !s.intent.trim())) throw new Error('Missing skill name or steps');
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const slug = ascii || [...title].map(c => c.codePointAt(0)!.toString(16)).join('-');
  // 避免 YAML 将 2048、true 等标题解析成数字或布尔值。
  const prefix = !ascii || /^\d|^(true|false|null|yes|no|on|off)$/.test(slug) ? 'skill-' : '';
  const name = (prefix + slug).slice(0, 64).replace(/-$/, '');
  const description = skill.description.trim() || title;
  if ([...description].length > 1024) throw new Error('Description exceeds 1024 characters');
  const lines = [
    '---', 'name: ' + name, 'description: ' + JSON.stringify(description),
    'metadata:', '  browser-agent: "1"', '---', '', '# ' + title, '',
  ];
  if (skill.variables.length) {
    lines.push('## Inputs', '');
    for (const v of skill.variables) {
      if (!/^[a-zA-Z_]\w*$/.test(v.name) || Object.hasOwn(Object.prototype, v.name)) throw new Error('Invalid variable name');
      lines.push('- {{' + v.name + '}} (' + v.type + ', ' + (v.required ? 'required' : 'optional') + ') ' + (oneLine(v.label) || v.name));
    }
    lines.push('');
  }
  lines.push('## Steps', '');
  skill.steps.forEach((step, i) => {
    lines.push((i + 1) + '. ' + step.intent.trim().replace(/\r?\n/g, '\n    '));
    if (step.url?.trim()) lines.push('   - URL: ' + oneLine(step.url));
    if (step.note?.trim()) lines.push('   - Note: ' + oneLine(step.note));
    lines.push(...portableCheck('   - Expect', step.expect));
  });
  lines.push('', ...portableCheck('Result', skill.expect));
  const markdown = lines.join('\n').trimEnd() + '\n';
  const key = /\b(?:sk-|ts-|gh[pousr]_|github_pat_|AIza)[\w-]{20,}/;
  const credentials = /https?:\/\/[^\s/@]+@|\b(?:access_token|api[-_]?key|password|token|secret)\s*=\s*[^\s{&]|\bbearer\s+[\w.-]{8,}/i;
  if (key.test(markdown) || credentials.test(markdown)) {
    throw new Error('Replace credentials with {{variables}} before export');
  }
  return markdown;
}
