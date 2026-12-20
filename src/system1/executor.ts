import { executeToolUse } from '../background/tools/registry';
import type { Session } from '../background/session';
import { uid } from '../shared/util';
import type { System1DecisionResponse, System1Element } from './types';

export interface FastStepResult {
  executed: boolean;
  action: string;
  targetRef?: string;
  targetName?: string;
  summary: string;
  needsSystem2: boolean;
  isDone?: boolean;
  unconfirmed?: boolean;
}

export async function executeFastAction(
  session: Session,
  decision: System1DecisionResponse,
  elements: System1Element[],
  verifyFrame?: () => Promise<boolean>,
  repeat = false,
): Promise<FastStepResult> {
  const { action, targetRef, text } = decision;

  if (action === 'DONE') {
    return {
      executed: true,
      action: 'DONE',
      summary: 'System 1 signaled goal completion',
      needsSystem2: false,
      isDone: true,
    };
  }

  if (action === 'BLOCKED') {
    return {
      executed: false,
      action: 'BLOCKED',
      summary: 'System 1 signaled BLOCKED, delegating to System 2',
      needsSystem2: true,
    };
  }

  if (action === 'WAIT' || action === 'SCROLL_DOWN' || action === 'SCROLL_UP') {
    const tuId = uid('t');
    const dir = action === 'SCROLL_DOWN' ? 'down' : 'up';
    const out = await executeToolUse(session, {
      type: 'tool_use',
      id: tuId,
      name: 'computer',
      input: action === 'WAIT' ? { action: 'wait', duration_ms: 1000 }
        : { action: 'scroll', scroll_direction: dir, scroll_amount: 600 },
    });
    return {
      executed: !out.isError,
      action,
      summary: out.isError ? `${action} failed` : action === 'WAIT' ? 'Waited 1000ms' : `Scrolled ${dir} 600px`,
      needsSystem2: !!out.isError,
    };
  }

  const el = elements.find((e) => e.ref === targetRef);
  if (action === 'CLICK' || (action === 'SELECT' && el?.role === 'option')) {
    const coordinate = decision.coordinate;

    if (!el && !coordinate) {
      return {
        executed: false,
        action,
        summary: 'Target ref and coordinates missing for click',
        needsSystem2: true,
      };
    }

    const tuId = uid('t');
    const input = { action: 'left_click', ...(el ? { ref: targetRef } : { coordinate }) };

    const out = await executeToolUse(session, {
      type: 'tool_use',
      id: tuId,
      name: 'computer',
      input,
    }, verifyFrame, repeat ? session.t('live.click') : undefined);

    if (out.isError) {
      return {
        executed: false,
        action,
        targetRef,
        summary: session.t('bg.actionUnknown'),
        needsSystem2: false,
        unconfirmed: true,
      };
    }

    const desc = targetRef
      ? `Clicked [${targetRef}] <${el?.role || 'element'}> "${el?.name || ''}"`
      : `Clicked visual coordinate (${coordinate?.join(', ')})`;

    return {
      executed: true,
      action,
      targetRef,
      targetName: el?.name || el?.role || 'visual-target',
      summary: desc,
      needsSystem2: false,
    };
  }

  if (action === 'TYPE_TEXT' || action === 'SELECT') {
    if (!targetRef || !el || (action === 'SELECT' && !el.options?.some(o => o.value === text))) {
      return {
        executed: false,
        action,
        summary: 'Missing or invalid form target',
        needsSystem2: true,
      };
    }
    if (!text) {
      // 无法确定输入的具体文字，交由 System 2 推理生成
      return {
        executed: false,
        action,
        targetRef,
        summary: `Target [${targetRef}] identified for text input, but text content requires System 2 generation`,
        needsSystem2: true,
      };
    }

    const tuId = uid('t');
    const out = await executeToolUse(session, {
      type: 'tool_use',
      id: tuId,
      name: 'form_input',
      input: { ref: targetRef, value: text },
    }, undefined, repeat ? session.t('live.input') : undefined);

    if (out.isError) {
      return {
        executed: false,
        action,
        targetRef,
        summary: session.t('bg.actionUnknown'),
        needsSystem2: false,
        unconfirmed: true,
      };
    }

    return {
      executed: true,
      action,
      targetRef,
      targetName: el?.name || el?.role,
      summary: `${action} [${targetRef}] <${el.role}>`,
      needsSystem2: false,
    };
  }

  return {
    executed: false,
    action,
    summary: `Unhandled System 1 action: ${action}`,
    needsSystem2: true,
  };
}
