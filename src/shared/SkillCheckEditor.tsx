import { useT } from './i18nReact';
import type { Skill, SkillCheck } from './skill';

export function validSkillChecks(skill: Skill): boolean {
  return [skill, ...skill.steps].every(item => !item.expect || !!item.expect.value.trim());
}

interface Props {
  scope?: 'step' | 'skill';
  value?: SkillCheck;
  onChange: (next?: SkillCheck) => void;
}

export function SkillCheckEditor({ scope = 'step', value, onChange }: Props) {
  const t = useT();
  const label = t(`check.${scope}`);
  const empty = value && !value.value.trim();
  return (
    <div className="skill-check" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
      <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>{label}</span>
      <select
        className="skill-var-input input-text"
        style={{ width: 'auto', maxWidth: '100%' }}
        data-check-kind={scope}
        aria-label={label}
        value={value?.kind ?? ''}
        onChange={e => {
          const kind = e.target.value as SkillCheck['kind'] | '';
          onChange(kind ? { kind, value: '' } : undefined);
        }}
      >
        <option value="">{t('check.none')}</option>
        {(['text', 'url', 'visible', 'absent'] as const).map(kind =>
          <option key={kind} value={kind}>{t(`check.${kind}`)}</option>
        )}
      </select>
      {value && (
        <input
          className="skill-var-input input-text"
          style={{ flex: '1 1 160px', minWidth: 0 }}
          data-check-value={scope}
          aria-label={label + ' · ' + t(`check.${value.kind}`)}
          aria-invalid={!!empty}
          placeholder={t(value.kind === 'url' ? 'check.urlHint' : value.kind === 'text' ? 'check.textHint' : 'check.selectorHint')}
          value={value.value}
          onChange={e => onChange({ ...value, value: e.target.value })}
        />
      )}
      {empty && <span role="alert" style={{ color: 'var(--err)', fontSize: 12 }}>{t('check.required')}</span>}
    </div>
  );
}
