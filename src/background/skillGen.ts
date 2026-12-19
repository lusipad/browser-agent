// 技能生成：从对话轨迹中提取 tool_use 序列，调用 LLM 生成语义化 SKILL 定义
import { openaiStream } from '../providers';
import type { Skill, SkillStep, SkillVariable } from '../shared/skill';
import { parseSkillCheck, resolveSkillTemplate } from '../shared/skill';
import type { ChatMessage, DemonstratedAction, TextBlock, ToolUseBlock, ToolResultBlock } from '../shared/types';
import { textOfBlocks, truncate, uid } from '../shared/util';
import type { Session } from './session';
import { resolveModelBinding } from '../shared/models';
import { isBindingEnabled } from '../shared/models';

/** 从对话消息中提取轨迹摘要（工具名 + 参数 + 结果概要） */
export function extractTrajectory(messages: ChatMessage[]): string {
  const lines: string[] = [];
  let step = 0;
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'text' && m.role === 'user' && step === 0) {
        lines.push(`User task: ${truncate(b.text, 200, '…')}`);
      }
      if (b.type === 'tool_use') {
        step++;
        const tu = b as ToolUseBlock;
        const argsSummary = truncate(JSON.stringify(tu.input), 200, '…');
        lines.push(`Step ${step}: ${tu.name}(${argsSummary})`);
      }
      if (b.type === 'tool_result') {
        const tr = b as ToolResultBlock;
        const texts = tr.content
          .filter((c): c is TextBlock => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        if (texts) lines.push(`  → ${truncate(texts, 150, '…')}`);
        if (tr.isError) lines.push(`  → ERROR`);
      }
    }
  }
  return lines.join('\n');
}

const CHECK_RULES = `Optionally add "expect" to a step or the whole skill when a successful tool result or recorded navigation shows the outcome.
Use {"kind":"text","value":"exact visible confirmation"} or {"kind":"url","value":"full observed HTTP(S) URL"}.
Omit checks without evidence. Never invent confirmation text, infer success from a click, or include secrets.`;

const SKILL_GEN_PROMPT = `You are a workflow extraction engine. Given a recorded browser agent trajectory (sequence of tool calls and results), produce a reusable SKILL definition in JSON.

Rules:
1. Each step must describe INTENT in natural language (e.g. "Search for {{keyword}} in the search box"), NOT DOM selectors or ref numbers.
2. Replace specific values (URLs, search terms, form content, quantities) with {{variable_name}} template placeholders.
3. CRITICAL - DEFAULT VALUES: Every variable MUST include a realistic "default" value extracted directly from the concrete values used during this recorded trajectory! (e.g. If the user originally searched for "机械键盘", the variable "keyword" MUST have default: "机械键盘"). This allows the user to re-run the skill immediately with the recorded parameters without manual typing.
4. Set "required": false for all variables. All parameters can be left empty for the agent to auto-infer from page context.
5. Provide a helpful "placeholder" hint (e.g. "留空由智能体根据页面自主推导").
6. Merge repeated operations (like pagination) into a single step with a note like "repeat until page {{max_pages}}".
7. Keep steps concise — typically 3–8 steps for most tasks.
8. Choose an appropriate emoji icon for the skill.
9. ${CHECK_RULES}
10. Output ONLY valid JSON matching this schema, no prose:

{
  "name": "string",
  "description": "string",
  "icon": "emoji",
  "variables": [{ "name": "string", "label": "string", "type": "string|number|boolean", "required": false, "default": "concrete value from trajectory", "placeholder": "helpful hint" }],
  "steps": [{ "intent": "string", "url": "optional string", "note": "optional string" }]
}`;

/** 调用 LLM 从对话轨迹中生成 SKILL 定义 */
export async function generateSkill(session: Session): Promise<Skill> {
  const trajectory = extractTrajectory(session.messages);
  if (!trajectory.includes('Step ')) {
    throw new Error('No tool calls found in conversation');
  }

  const binding = session.cfg.bindings.find((b) => b.id === session.bindingId);
  const resolved = binding ? resolveModelBinding(session.cfg, binding.id) : null;
  if (!resolved || !isBindingEnabled(binding!)) {
    throw new Error('No active model binding');
  }

  const { provider, model } = resolved;
  const messages: ChatMessage[] = [
    { role: 'user', content: [{ type: 'text', text: `Trajectory:\n${trajectory}` }] },
  ];

  const result = await openaiStream({
    provider,
    model,
    binding: binding!,
    system: SKILL_GEN_PROMPT,
    messages,
    tools: [],
    temperature: 0.2,
    maxTokens: 2048,
    signal: AbortSignal.timeout(60000),
    timeoutMs: 60000,
    retries: 1,
    onText: () => {},
  });

  const text = textOfBlocks(result.blocks).trim();
  const evidence = session.messages.flatMap(m => m.content)
    .filter((b): b is ToolResultBlock => b.type === 'tool_result' && !b.isError)
    .map(b => textOfBlocks(b.content));
  return parseSkillJson(text, session.conversationId, evidence);
}

const DEMO_SKILL_GEN_PROMPT = `You are an expert workflow learning engine.
Given a sequence of actions recorded from a HUMAN DEMONSTRATION on web pages, synthesize a clean, generalized, reusable SKILL definition in JSON.

Rules:
1. INTENT-BASED: Describe each step as a natural language intent (e.g. "在搜索框中输入 {{keyword}} 并点击搜索", "点击 {{category}} 分类"), NEVER raw selectors or technical IDs.
2. EXTRACT VARIABLES: Identify concrete values the user typed, selected, or uploaded (search queries, form inputs, filter options, file uploads).
   - Turn them into {{variable_name}} placeholders.
   - For file/image uploads, define a variable like "image_file" or "upload_document" of type "string", with default: the uploaded file's name.
   - CRITICAL - DEFAULT VALUES: Every variable MUST have a "default" value set to the concrete value the user used during demonstration!
   - Set "required": false.
3. NOISE CLEANING: Humans often hesitate, click into inputs multiple times, or do redundant scrolling. Merge consecutive inputs into the final value, eliminate useless clicks, and keep the workflow streamlined (typically 3–8 concise steps).
4. EMOJI: Pick an expressive emoji matching the task.
5. ${CHECK_RULES}
6. JSON OUTPUT ONLY matching this schema, no extra text:
{
  "name": "string",
  "description": "string",
  "icon": "emoji",
  "variables": [{ "name": "string", "label": "string", "type": "string|number|boolean", "required": false, "default": "concrete value", "placeholder": "helpful hint" }],
  "steps": [{ "intent": "string", "url": "optional string", "note": "optional string" }]
}`;

/** 调用 LLM 从人类示教动作流中生成 SKILL 定义 */
export async function generateSkillFromDemonstration(session: Session): Promise<Skill> {
  const { formatDemonstratedTrajectory } = await import('./recorder');
  const trajectory = formatDemonstratedTrajectory(session.recordedActions);
  if (!session.recordedActions.length) {
    throw new Error('No demonstrated actions recorded');
  }

  const binding = session.cfg.bindings.find((b) => b.id === session.bindingId);
  const resolved = binding ? resolveModelBinding(session.cfg, binding.id) : null;
  if (!resolved || !isBindingEnabled(binding!)) {
    throw new Error('No active model binding');
  }

  const { provider, model } = resolved;
  const messages: ChatMessage[] = [
    { role: 'user', content: [{ type: 'text', text: `Demonstrated Trajectory from Human:\n${trajectory}` }] },
  ];

  const result = await openaiStream({
    provider,
    model,
    binding: binding!,
    system: DEMO_SKILL_GEN_PROMPT,
    messages,
    tools: [],
    temperature: 0.2,
    maxTokens: 2048,
    signal: AbortSignal.timeout(60000),
    timeoutMs: 60000,
    retries: 1,
    onText: () => {},
  });

  const text = textOfBlocks(result.blocks).trim();
  const evidence = session.recordedActions.filter(a => a.type === 'navigate').map(a => a.url);
  const skill = parseSkillJson(text, session.conversationId, evidence);
  return attachRecipesToSkill(skill, session.recordedActions);
}

/** 将录制的原始操作动作提炼出的稳定定位配方关联到生成的技能步骤中（启用 Level 0 确定性重放） */
export function attachRecipesToSkill(skill: Skill, actions: DemonstratedAction[]): Skill {
  if (!actions.length || !skill.steps.length) return skill;

  // 过滤多余的中间连续输入
  const cleaned: DemonstratedAction[] = [];
  for (let i = 0; i < actions.length; i++) {
    const cur = actions[i];
    const next = actions[i + 1];
    if (
      cur.type === 'input' &&
      next &&
      next.type === 'input' &&
      cur.url === next.url &&
      cur.target?.selector &&
      cur.target.selector === next.target?.selector
    ) {
      continue;
    }
    cleaned.push(cur);
  }

  // 模型可能合并、删减示教步骤。无法一一对应时仅保留语义步骤。
  if (cleaned.length !== skill.steps.length) return skill;

  for (let i = 0; i < skill.steps.length; i++) {
    const step = skill.steps[i];
    const act = cleaned[i];
    if (act.type === 'navigate') {
      const template = step.url && resolveSkillTemplate(step.url, {}, skill.variables) === act.url ? step.url : act.url;
      step.recipe = { action: 'navigate', urlTemplate: template };
      continue;
    }
    const target = act.target;
    if (act.type === 'upload' || !target?.selector || target.isPassword) continue;
    const { tag, role, label, placeholder, selector, point, rect } = target;
    if (/password|one-time-code|otp|passcode|verification[-_ ]?code|cc-(number|csc)|cvv|验证码|密码|口令/i
      .test([label, placeholder, selector].join(' '))) continue;

    let valueTemplate: string | undefined;
    if (act.type === 'input') {
      // 同一录制值可能对应多个参数，必须能与当前步骤中的变量唯一对应。
      const vars = skill.variables.filter(v => step.intent.includes(`{{${v.name}}}`) &&
        (act.value === `{{${v.name}}}` || (v.default != null && String(v.default) === act.value)));
      if (vars.length !== 1 || !act.value) continue;
      valueTemplate = `{{${vars[0].name}}}`;
    }
    step.recipe = {
      action: act.type, selector, point, rect, valueTemplate, urlTemplate: act.url,
      target: { tag, role, label, placeholder, text: act.type === 'click' ? target.text : undefined },
    };
  }

  return skill;
}

/** 解析 LLM 返回的 JSON，构造完整 Skill 对象 */
export function parseSkillJson(text: string, sourceConvId?: string, evidence?: string[]): Skill {
  // 提取 JSON（可能被 ```json ... ``` 包裹）
  const jsonMatch = text.match(/```json\s*([\s\S]*?)```/) || text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON found in LLM response');

  const raw = JSON.parse(jsonMatch[1] ?? jsonMatch[0]);
  const now = Date.now();

  const variables: SkillVariable[] = (raw.variables ?? []).map((v: any) => ({
    name: String(v.name ?? ''),
    label: String(v.label ?? v.name ?? ''),
    type: v.type === 'number' ? 'number' : v.type === 'boolean' ? 'boolean' : 'string',
    required: false, // 生成的技能变量始终默认为非必填，允许用户留空由智能体根据页面自主推导
    default: v.default !== undefined ? v.default : '',
    placeholder: v.placeholder || (v.default != null && v.default !== '' ? String(v.default) : '留空由智能体根据页面自主推导'),
  }));

  function observedCheck(rawCheck: unknown) {
    const check = parseSkillCheck(rawCheck);
    if (!check) return;
    const value = resolveSkillTemplate(check.value, {}, variables);
    if (check.kind !== 'text' && !(check.kind === 'url' && /^https?:\/\//i.test(value) && URL.canParse(value))) {
      throw new Error('Expected a text or HTTP(S) URL check');
    }
    if (evidence && !evidence.some(item => check.kind === 'url'
      ? item.split(/[\s"'<>]/).includes(value) : item.includes(value))) return;
    return check;
  }

  const steps: SkillStep[] = (raw.steps ?? []).map((s: any) => ({
    intent: String(s.intent ?? ''),
    url: s.url || undefined,
    note: s.note || undefined,
    expect: observedCheck(s.expect),
  }));

  return {
    id: uid('skill'),
    name: String(raw.name ?? 'Untitled Skill'),
    description: String(raw.description ?? ''),
    icon: String(raw.icon ?? '🔧'),
    version: 1,
    variables,
    steps,
    expect: observedCheck(raw.expect),
    sourceConvId,
    createdAt: now,
    updatedAt: now,
  };
}
