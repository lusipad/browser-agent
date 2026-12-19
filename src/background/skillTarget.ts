import type { StepRecipe } from '../shared/skill';

/** 只在授权页内定位，供 chrome.scripting.executeScript 单独注入。 */
export function locateSkillTarget(
  selector: string,
  action: 'input' | 'click',
  hint: StepRecipe['target'] | null,
  url: string,
): { selector: string; repaired: boolean } | null {
  if (location.href !== url || !/^https?:/.test(url)) return null;

  const clean = (text?: string | null) => text?.replace(/\s+/g, ' ').trim() ?? '';
  function label(el: HTMLElement) {
    return clean(el.getAttribute('aria-label') || el.title || (el as HTMLInputElement).labels?.[0]?.textContent);
  }
  function matches(el: HTMLElement) {
    if (!hint) return true;
    return el.localName === hint.tag &&
      (!hint.role || el.getAttribute('role') === hint.role) &&
      (!hint.text || clean(el.innerText || el.textContent) === clean(hint.text)) &&
      (!hint.label || label(el) === clean(hint.label)) &&
      (!hint.placeholder || clean(el.getAttribute('placeholder')) === clean(hint.placeholder));
  }
  function safe(el: HTMLElement) {
    if (el.closest('[inert],[aria-disabled="true"],[aria-hidden="true"]') ||
        el.matches(':disabled,input[type="password"],input[type="file"],input[type="hidden"]')) return false;
    if (action === 'input' && (!el.matches('input,textarea') || el.matches(':read-only'))) return false;
    const link = el.closest('a[href]');
    if (link instanceof HTMLAnchorElement && (!/^https?:$/.test(link.protocol) || link.origin !== location.origin)) return false;
    if (action === 'click' && (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.type === 'submit') {
      const destination = el.hasAttribute('formaction') ? el.formAction : el.form?.action;
      if (destination && (!/^https?:/.test(destination) || new URL(destination).origin !== location.origin)) return false;
    }
    const hints = [el.id, label(el), el.getAttribute('name'), el.getAttribute('autocomplete'), el.getAttribute('placeholder')];
    if (/password|one-time-code|otp|passcode|verification[-_ ]?code|cc-(number|csc)|cvv|验证码|密码|口令/i.test(hints.join(' '))) return false;
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 0 && r.height > 0 && !!hit && el.contains(hit);
  }

  let original: NodeListOf<HTMLElement>;
  try {
    original = document.querySelectorAll<HTMLElement>(selector);
  } catch {
    return null;
  }
  if (original.length === 1 && original[0] instanceof HTMLElement && matches(original[0])) {
    return safe(original[0]) ? { selector, repaired: false } : null;
  }

  // 即使只有一个按钮，也不能仅凭标签名推断意图。重名或没有稳定 CSS 时交还用户。
  if (!hint?.tag || ![hint.text, hint.label, hint.placeholder].some(clean)) return null;
  const candidates = Array.from(document.getElementsByTagName(hint.tag))
    .filter((el): el is HTMLElement => el instanceof HTMLElement && matches(el));
  const el = candidates[0];
  if (candidates.length !== 1 || !safe(el)) return null;
  if (action === 'click' && !el.matches('button,a[href],input,select,textarea,[role="button"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"]')) return null;

  const tag = CSS.escape(el.localName);
  const selectors = el.id ? [`#${CSS.escape(el.id)}`] : [];
  for (const key of ['data-testid', 'data-test-id', 'data-qa', 'name', 'aria-label', 'placeholder', 'title']) {
    const value = el.getAttribute(key);
    if (value) selectors.push(`${tag}[${key}="${CSS.escape(value)}"]`);
  }
  selectors.push(tag);
  const replacement = selectors.find(css => document.querySelectorAll(css).length === 1);
  return replacement ? { selector: replacement, repaired: true } : null;
}
