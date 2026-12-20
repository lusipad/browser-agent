import type { LiveCommand, LiveMode, LiveState } from '../shared/types';
import { resolveLang } from '../shared/i18n';
import { uid } from '../shared/util';
import { abortableDelay } from '../providers/types';
import { detachTab } from './cdp';
import { runInPage } from './inject';
import { isAllowedHost, isBlockedHost } from './permissions';
import type { Session } from './session';

type Turn = (goal: string, restarted: boolean) => Promise<void>;
type SavedControls = { mode: LiveMode; phase?: 'paused' | 'takeover'; goal?: string };
type Point = { x: number; y: number };
type Target = { ref?: string; selector?: string; point?: Point };

/** 每个交互会话最多有一个正在退出或执行的轮次。恢复时重新决策，不保存待执行动作。 */
export class LiveControl {
  state: LiveState = { mode: 'auto', phase: 'idle' };
  private turn?: Turn;
  private goal = '';
  voiceChat = false;
  private canRestoreGoal = true;
  private pending?: { goal: string; tabId: number };
  private runId = '';
  private overlayTab?: number;
  private restart = false;
  private confirm?: () => void;

  constructor(private session: Session) {}

  get active() { return !!this.runId; }
  get busy() { return !!this.turn; }
  // 操作已发出时，暂停、接管和旧请求退出都不能使原任务变回可直接重放。
  get pendingTabId() { return this.pending?.goal === this.goal ? this.pending.tabId : undefined; }
  set pendingTabId(tabId: number | undefined) {
    this.pending = tabId == null ? undefined : { goal: this.goal, tabId };
  }
  showingElsewhere(tabId: number) { return this.overlayTab != null && this.overlayTab !== tabId; }

  checkpoint(): SavedControls {
    const { mode, phase } = this.state;
    // 框选的本机限制和技能的派发状态都在当前轮次中，后台重启后不能只凭文本重放。
    if (!this.canRestoreGoal || this.voiceChat || this.pendingTabId != null) return { mode };
    return phase === 'paused' || phase === 'takeover' ? { mode, phase, goal: this.goal } : { mode };
  }

  restore(saved: SavedControls, resume?: (session: Session, goal: string) => Promise<void>) {
    this.state = { mode: saved.mode, phase: 'idle' };
    if (resume && saved.goal && (saved.phase === 'paused' || saved.phase === 'takeover')) {
      this.goal = saved.goal;
      this.turn = goal => resume(this.session, goal);
      this.state.phase = saved.phase;
    }
  }

  private update(phase: LiveState['phase'], label?: string, previewId?: string, requiresConfirm?: boolean) {
    this.state = { mode: this.state.mode, phase, label, previewId, requiresConfirm };
    this.session.emit({ type: 'live_state', live: this.state });
  }

  setMode(mode: LiveMode) {
    if (this.busy || !['auto', 'confirm', 'guide'].includes(mode)) return;
    this.state.mode = mode;
    this.update('idle');
    void this.session.persist();
  }

  async start(goal: string, turn: Turn, canRestoreGoal = true, voiceChat = false) {
    if (this.busy || this.session.running) return;
    this.goal = goal;
    this.voiceChat = voiceChat;
    this.canRestoreGoal = canRestoreGoal && !this.session.activeSkill;
    this.turn = turn;
    await this.drive(false);
  }

  private async drive(restarted: boolean) {
    do {
      this.runId = uid('run');
      this.restart = false;
      this.session.aborted = false;
      this.update('running');
      try {
        await this.turn!(this.goal, restarted);
      } catch (error) {
        if (!this.session.aborted) this.session.error(String(error));
      } finally {
        await this.hide();
        if (this.session.aborted && !this.restart && this.session.currentTabId != null) {
          await detachTab(this.session.currentTabId);
        }
        this.runId = '';
      }
      restarted = true;
    } while (this.restart);
    if (this.state.phase !== 'paused' && this.state.phase !== 'takeover') this.clear();
  }

  private clear() {
    this.turn = undefined;
    this.voiceChat = false;
    this.pending = undefined;
    this.goal = '';
    this.update('idle');
  }

  steer(text: string, voiceChat = false) {
    if (!this.busy || !text.trim()) return;
    this.goal = text.trim();
    this.voiceChat = voiceChat;
    this.restart = true;
    if (this.active) {
      this.session.abort();
      this.update('running');
    } else {
      void this.drive(true);
    }
  }

  control(action: LiveCommand, previewId?: string, spokenStop = false) {
    if (action === 'stop' && !spokenStop) this.session.emit({ type: 'live_stopped' });
    if (!this.busy) return;
    if (action === 'confirm') {
      if (previewId && previewId === this.state.previewId && this.state.phase === 'preview') this.confirm?.();
      return;
    }
    if (action === 'resume') {
      if (this.state.phase === 'paused' || this.state.phase === 'takeover') this.steer(this.goal, this.voiceChat);
      return;
    }
    if (!['pause', 'takeover', 'stop'].includes(action)) return;
    this.restart = false;
    this.session.abort();
    if (action === 'stop') {
      this.session.info(this.session.t('bg.stopped'));
      if (!this.active) {
        this.clear();
        void this.session.persist();
      } else this.update('running');
    } else {
      this.session.info(this.session.t(action === 'pause' ? 'bg.livePaused' : 'bg.liveTakeover'));
      this.update(action === 'pause' ? 'paused' : 'takeover');
    }
  }

  fromPage(tabId: number, runId: string, action: LiveCommand, previewId?: string) {
    if (tabId !== this.overlayTab || !this.runId || this.runId !== runId || action === 'resume') return;
    this.control(action, previewId);
  }

  private async show(tabId: number, state: LiveState, point?: Point) {
    this.overlayTab = tabId;
    const result = await runInPage(tabId, 'live_show', {
      ...state, point, runId: this.runId, lang: resolveLang(this.session.cfg.uiLang),
    });
    return result?.ok === true;
  }

  private async hide(repaint = false) {
    const tabId = this.overlayTab;
    if (tabId == null) return true;
    this.overlayTab = undefined;
    const result = await runInPage(tabId, 'live_hide', { runId: this.runId, repaint }).catch(() => null);
    return result?.ok === true;
  }

  // 移除预览后校验截图、控件可能耗时，派发前重新检查用户所在的标签。
  async checkActivePage(tabId: number, expectedUrl: string | undefined) {
    const s = this.session;
    const signal = s.controller!.signal;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    signal.throwIfAborted();
    const url = tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url) : null;
    if (!tab?.active || tab.windowId !== s.windowId || !url || tab.url !== expectedUrl ||
        isBlockedHost(s.cfg, url.hostname) || !isAllowedHost(s.cfg, url.hostname, s.tempAllowedHosts, url.protocol)) {
      this.control('takeover');
      signal.throwIfAborted();
    }
  }

  // 仅在已授权的网页上监听真人操作。采集截图和派发 CDP 前都要移除覆盖层。
  async thinking<T>(request: () => Promise<T>, source?: { id: number; url: string }): Promise<T> {
    if (!this.active) return request();
    const s = this.session;
    const signal = s.controller!.signal;
    const tab = s.currentTabId != null ? await chrome.tabs.get(s.currentTabId).catch(() => null) : null;
    signal.throwIfAborted();
    if (source && (!tab?.active || tab.windowId !== s.windowId || tab.id !== source.id ||
        s.currentTabId !== source.id || tab.url !== source.url)) {
      this.control('takeover');
      signal.throwIfAborted();
    }
    if (!tab?.active || !tab.url || !/^https?:/.test(tab.url)) return request();
    const url = new URL(tab.url);
    if (isBlockedHost(s.cfg, url.hostname) || !isAllowedHost(s.cfg, url.hostname, s.tempAllowedHosts, url.protocol)) {
      if (source) this.control('takeover');
      signal.throwIfAborted();
      return request();
    }
    try {
      if (!await this.show(tab.id!, { ...this.state, label: s.t('live.thinking') })) this.control('takeover');
      signal.throwIfAborted();
      return await request();
    } finally {
      if (!await this.hide() && !signal.aborted) this.control('takeover');
      signal.throwIfAborted();
    }
  }

  async preview(tabId: number | null, action: string, target: Target = {}, requireApproval = false) {
    if (!this.active) return;
    const s = this.session;
    const signal = s.controller!.signal;
    signal.throwIfAborted();
    const mode = requireApproval && this.state.mode === 'auto' ? 'confirm' : this.state.mode;
    const phase = mode === 'guide' ? 'guiding' : 'preview';
    const id = uid('preview');
    const inspect = async () => {
      if (tabId == null) return null;
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active || tab.windowId !== s.windowId || !tab.url || !/^https?:/.test(tab.url)) return null;
      const url = new URL(tab.url);
      if (isBlockedHost(s.cfg, url.hostname) || !isAllowedHost(s.cfg, url.hostname, s.tempAllowedHosts, url.protocol)) return null;
      const info = await runInPage(tabId, 'live_target', target);
      if (!info?.valid || info.meta.url !== tab.url) return null;
      // 仅绝对坐标依赖视口尺寸。DOM 仍核对原节点和位置，网页工具另行核对文档和注册状态。
      if (!target.point || target.ref || target.selector) {
        const { url, timeOrigin, scrollX, scrollY } = info.meta;
        info.meta = { url, timeOrigin, scrollX, scrollY };
      }
      return info;
    };
    const before = await inspect().catch(() => null);
    signal.throwIfAborted();
    const label = before?.label ? `${action} · ${before.label}` : action;
    try {
      if (tabId != null && (!before || !await this.show(tabId, { mode, phase, label, previewId: id }, before.point))) {
        this.control('pause');
      }
      signal.throwIfAborted();
      this.update(phase, label, id, mode === 'confirm');
      if (mode === 'auto') {
        await abortableDelay(750, signal);
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          if (mode === 'confirm') this.confirm = () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
        });
      }
    } finally {
      this.confirm = undefined;
      if (!await this.hide(!!target.point) && !signal.aborted) this.control('takeover');
    }
    const recheck = async () => {
      signal.throwIfAborted();
      if (before && JSON.stringify(before) !== JSON.stringify(await inspect().catch(() => null))) this.control('pause');
      signal.throwIfAborted();
    };
    await recheck();
    this.update('running');
    return recheck;
  }
}
