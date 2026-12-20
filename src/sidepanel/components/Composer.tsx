import { useEffect, useRef, useState } from 'react';
import { useT } from '../../shared/i18nReact';
import type { LiveCommand, LiveMode, LiveState, RegionSnippet } from '../../shared/types';
import type { SkillMeta } from '../../shared/skill';
import { matchSkills } from '../../shared/skillMatch';
import { VoiceControls } from './VoiceControls';
import type { BgPort } from '../port';
import type { Lang } from '../../shared/i18n';

interface Props {
  running: boolean;
  hasModel: boolean;
  voiceLang?: Lang;
  voiceEvents: Pick<BgPort, 'onMessage'>;
  awaitingUser?: boolean;
  region?: RegionSnippet | null;
  skills?: SkillMeta[];
  draftText?: string;
  onClearDraft?: () => void;
  onClearRegion?: () => void;
  onSelectRegion?: () => void;
  onSelectSkill?: (skillId: string) => void;
  onToggleSkills?: () => void;
  onToggleHistory?: () => void;
  onSend: (text: string, region?: RegionSnippet, voiceChat?: true) => void;
  live: LiveState;
  onMode: (mode: LiveMode) => void;
  onControl: (action: LiveCommand, spokenStop?: true) => void;
}

function LiveControls({ running, live, onMode, onControl }: Props) {
  const t = useT();
  if (!running) {
    return (
      <div className="live-modes" role="group" aria-label={t('live.mode')}>
        {(['auto', 'confirm', 'guide'] as const).map(mode => (
          <button key={mode} type="button" data-live-mode={mode} aria-pressed={live.mode === mode}
            title={t(`live.${mode}Hint`)} onClick={() => onMode(mode)}>
            {t(`live.mode.${mode}`)}
          </button>
        ))}
      </div>
    );
  }
  const canResume = live.phase === 'paused' || live.phase === 'takeover';
  const canConfirm = (live.mode === 'confirm' || live.requiresConfirm) && live.phase === 'preview' && live.previewId;
  const status = canConfirm ? t('live.awaiting') : t(`live.${live.phase === 'idle' ? 'running' : live.phase}`);
  return (
    <div className="live-session" data-phase={live.phase}>
      <div role="status" aria-atomic="true">
        <div className="live-status">
          <strong>{status}</strong>
          <span>{t(`live.mode.${live.mode}`)}</span>
        </div>
        {live.label && <div className="live-target" title={live.label}>{live.label}</div>}
      </div>
      <div className="live-actions">
        {canConfirm && (
          <button data-live-action="confirm" onClick={() => onControl('confirm')}>{t('live.confirm')}</button>
        )}
        {canResume ? (
          <button data-live-action="resume" onClick={() => onControl('resume')}>{t('live.resume')}</button>
        ) : (
          <button data-live-action="pause" onClick={() => onControl('pause')}>{t('live.pause')}</button>
        )}
        {live.phase !== 'takeover' && (
          <button data-live-action="takeover" aria-keyshortcuts="Escape" onClick={() => onControl('takeover')}>
            {t('live.takeOver')} <kbd>Esc</kbd>
          </button>
        )}
        <button data-live-action="stop" onClick={() => onControl('stop')}>{t('composer.stop')}</button>
      </div>
    </div>
  );
}

export type SlashItem =
  | { kind: 'command'; id: string; name: string; description: string; icon: string; run: () => void }
  | { kind: 'skill'; id: string; name: string; description?: string; icon?: string; pinned?: boolean };

export function Composer(props: Props) {
  const t = useT();
  const [text, setText] = useState('');
  const [slashIndex, setSlashIndex] = useState(0);
  const [composing, setComposing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const reviewing = useRef(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // 关闭技能抽屉时保留草稿，真正开始执行后才清空。
    if (props.running && reviewing.current) {
      reviewing.current = false;
      setText('');
      if (taRef.current) taRef.current.style.height = 'auto';
    }
  }, [props.running]);

  useEffect(() => {
    if (props.draftText) {
      setText(props.draftText);
      props.onClearDraft?.();
      setTimeout(() => {
        if (taRef.current) {
          taRef.current.focus();
          taRef.current.style.height = 'auto';
          taRef.current.style.height = Math.min(160, taRef.current.scrollHeight) + 'px';
        }
      }, 50);
    }
  }, [props.draftText]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.altKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        if (!props.running) props.onSelectRegion?.();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [props.running, props.onSelectRegion]);

  const slashMatch = text.startsWith('/') ? text.slice(1).trim().toLowerCase() : null;
  const isSlashMode = slashMatch !== null && !props.running;
  const suggestions = props.running || props.region || composing || dismissed || isSlashMode
    ? [] : matchSkills(text, props.skills ?? []);

  const builtinCommands = [
    {
      id: 'cmd_compact',
      kind: 'command' as const,
      name: '/compact',
      description: '主动提炼并压缩当前长对话上下文',
      icon: '🧹',
      run: () => {
        props.onSend('/compact');
      },
    },
    {
      id: 'cmd_webskill',
      kind: 'command' as const,
      name: '/webSkillCreator',
      description: '探查当前页面并自动生成专属技能定义',
      icon: '🪄',
      run: () => {
        props.onSend('/webSkillCreator');
      },
    },
    {
      id: 'cmd_extract',
      kind: 'command' as const,
      name: '/extract',
      description: '智能提取当前页面的结构化表格、卡片或核心列表',
      icon: '📊',
      run: () => {
        props.onSend('请智能提取当前页面的核心数据（结构化卡片、商品或表格列表），整理为规范表格。');
      },
    },
    {
      id: 'cmd_region',
      kind: 'command' as const,
      name: '/region',
      description: '框选网页特定区域并提问 (Alt+S)',
      icon: '🎯',
      run: () => {
        props.onSelectRegion?.();
      },
    },
    {
      id: 'cmd_skills',
      kind: 'command' as const,
      name: '/skills',
      description: '打开技能库抽屉面板',
      icon: '⚡',
      run: () => {
        props.onToggleSkills?.();
      },
    },
    {
      id: 'cmd_history',
      kind: 'command' as const,
      name: '/history',
      description: '查看以往任务历史记录',
      icon: '📜',
      run: () => {
        props.onToggleHistory?.();
      },
    },
  ];

  const matchingCommands = isSlashMode
    ? builtinCommands.filter((c) => {
        if (!slashMatch) return true;
        return c.name.toLowerCase().includes(slashMatch) || c.description.toLowerCase().includes(slashMatch);
      })
    : [];

  const matchingSkills = isSlashMode
    ? (props.skills ?? []).filter((s) => {
        if (!slashMatch) return true;
        return (
          s.name.toLowerCase().includes(slashMatch) ||
          (s.description || '').toLowerCase().includes(slashMatch)
        );
      })
    : [];

  const combinedItems: SlashItem[] = [
    ...matchingCommands,
    ...matchingSkills.map((s) => ({ ...s, kind: 'skill' as const })),
  ];

  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch]);

  function autosize() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(160, ta.scrollHeight) + 'px';
  }

  function handleSelectItem(item: SlashItem) {
    setText('');
    requestAnimationFrame(() => {
      if (taRef.current) taRef.current.style.height = 'auto';
    });
    if (item.kind === 'command') {
      item.run();
    } else {
      props.onSelectSkill?.(item.id);
    }
  }

  function submit() {
    if (!canSend) return;
    props.onSend(text.trim(), props.region || undefined);
    setText('');
    props.onClearRegion?.();
    requestAnimationFrame(() => {
      if (taRef.current) taRef.current.style.height = 'auto';
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape' && suggestions.length) {
      e.preventDefault();
      setDismissed(true);
      return;
    }
    if (isSlashMode && combinedItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % combinedItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + combinedItems.length) % combinedItems.length);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
        e.preventDefault();
        const chosen = combinedItems[slashIndex];
        if (chosen) {
          handleSelectItem(chosen);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setText('');
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  const canSend = props.running ? !!text.trim() : props.hasModel && (!!text.trim() || !!props.region);
  const sendLabel = t(props.running ? 'live.steer' : 'composer.send');

  return (
    <div className="composer-container">
      <LiveControls {...props} />
      {suggestions.length > 0 && (
        <div className="skill-suggestions" role="group" aria-label={t('composer.matches')}>
          <div className="skill-suggestions-head">
            {t('composer.matches')}
            <button type="button" data-dismiss-matches="" aria-label={t('composer.dismissMatches')}
              title={t('composer.dismissMatches')} onClick={() => { setDismissed(true); taRef.current?.focus(); }}>×</button>
          </div>
          {suggestions.map(skill => (
            <button type="button" key={skill.id} data-skill-match={skill.id}
              title={[skill.name, skill.description].filter(Boolean).join('\n')}
              onClick={() => { reviewing.current = true; props.onSelectSkill?.(skill.id); }}>
              <span aria-hidden="true">{skill.icon || '⚡'}</span>
              <span className="skill-suggestion-copy">
                <strong>{skill.name}</strong>
                {skill.description && <span>{skill.description}</span>}
              </span>
              <span className="skill-suggestion-review">{t('composer.reviewSkill')} ›</span>
            </button>
          ))}
        </div>
      )}
      {props.region && (
        <div className="composer-region-chip">
          <img
            src={`data:${props.region.mediaType};base64,${props.region.data}`}
            alt="Region preview"
            className="region-chip-thumb"
          />
          <div className="region-chip-meta">
            <span className="region-chip-title">🎯 {t(props.region.localOnly ? 'composer.regionLocal' : 'composer.regionSelected')}</span>
            <span className="region-chip-dim">{props.region.w} × {props.region.h} px</span>
          </div>
          <button
            className="region-chip-remove"
            onClick={props.onClearRegion}
            title={t('composer.regionRemove')}
          >
            ✕
          </button>
        </div>
      )}

      {isSlashMode && combinedItems.length > 0 && (
        <div className="slash-menu">
          <div className="slash-menu-header">
            <span className="slash-menu-title">⚡ {t('slash.title')}</span>
            <span className="slash-menu-tip">{t('slash.tip')}</span>
          </div>
          <div className="slash-menu-list">
            {combinedItems.map((item, idx) => (
              <div
                key={item.id}
                className={`slash-menu-item ${idx === slashIndex ? 'active' : ''}`}
                onClick={() => handleSelectItem(item)}
                onMouseEnter={() => setSlashIndex(idx)}
              >
                <span className="slash-item-icon">{item.icon || (item.kind === 'command' ? '⚡' : '🛠️')}</span>
                <div className="slash-item-body">
                  <div className="slash-item-name">
                    {item.name}
                    {item.kind === 'command' && <span className="slash-cmd-tag">指令</span>}
                    {item.kind === 'skill' && (item as any).pinned && <span className="skill-pinned-tag">★</span>}
                  </div>
                  {item.description && (
                    <div className="slash-item-desc">{item.description}</div>
                  )}
                </div>
                <span className="slash-item-shortcut">↵</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {isSlashMode && combinedItems.length === 0 && (
        <div className="slash-menu empty">
          <div className="slash-menu-empty-text">
            <span>🔍 {t('slash.noMatch')}</span>
          </div>
        </div>
      )}

      <div className="composer">
        {!props.running && (
          <button className="region-select-btn" onClick={props.onSelectRegion} title={t('composer.selectRegion')}>
            🎯
          </button>
        )}
        <textarea
          ref={taRef}
          className="input"
          title={t('composer.shortcuts')}
          aria-label={sendLabel}
          value={text}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          placeholder={
            props.running
              ? t('live.placeholder')
              : !props.hasModel
              ? t('composer.needModel')
              : props.region
              ? t('composer.regionPlaceholder')
              : t('composer.placeholder')
          }
          onChange={(e) => {
            setDismissed(false);
            reviewing.current = false;
            setText(e.target.value);
            autosize();
          }}
          onKeyDown={handleKeyDown}
          rows={1}
        />
        {props.voiceLang && (
          <VoiceControls key={props.voiceLang} lang={props.voiceLang} events={props.voiceEvents} live={props.live}
            onControl={action => props.onControl(action, action === 'stop' ? true : undefined)}
            onSend={(text, chat) => props.onSend(text, undefined, chat)}
            canStart={props.hasModel || props.running} awaitingUser={!!props.awaitingUser}
            hasDraft={!!text.trim() || composing} />
        )}
        <button className="send-btn" onClick={submit} disabled={!canSend} title={sendLabel} aria-label={sendLabel}>
          ↑
        </button>
      </div>
    </div>
  );
}
