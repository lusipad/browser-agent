// 会话：每个浏览器窗口一个，持有对话历史 / 时间线 / 授权状态 / 运行控制
// 持久化到 chrome.storage.session（Service Worker 被回收后可恢复）
import type {
  AppConfig,
  ApprovalDecision,
  BgToPanel,
  ChatMessage,
  BindingPick,
  DemonstratedAction,
  TimelineItem,
} from '../shared/types';
import { resolveLang, translate, type MsgKey } from '../shared/i18n';
import { resolveModelBinding } from '../shared/models';
import { defaultEnabledBindingId, isBindingEnabled } from '../shared/models';
import { deriveTitle, uid } from '../shared/util';
import type { SkillCheck, SkillStep } from '../shared/skill';
import type { GifFrame } from './gif';
import type { ArchivedConv } from './history';
import type { ApprovalHost } from './permissions';
import { LiveControl } from './live';

const MAX_GIF_FRAMES = 30;

export interface ActiveSkill {
  name: string;
  description: string;
  steps: SkillStep[];
  expect?: SkillCheck;
  /** 录制动作可能已派发，中断恢复时只复查结果。 */
  awaitingCheck?: boolean;
  resolvedVars: [string, string][];
}

export class Session implements ApprovalHost {
  readonly live = new LiveControl(this);
  readonly windowId: number;
  cfg: AppConfig;
  bindingId: string;
  conversationId: string = uid('conv');
  messages: ChatMessage[] = [];
  timeline: TimelineItem[] = [];
  running = false;
  aborted = false;
  controller: AbortController | null = null;
  currentTabId: number | null = null;
  tempAllowedHosts = new Set<string>();
  /** 已归入 Agent 标签组的标签（避免重复分组；不持久化） */
  groupedTabs = new Set<number>();
  gifFrames: GifFrame[] = [];
  usage: { input: number; output: number; cost: number | null } = { input: 0, output: 0, cost: null };
  /** 会话级视觉覆盖：null=跟随模型，false=本会话关闭视觉，true=本会话强制开启 */
  visionOverride: boolean | null = null;
  port: chrome.runtime.Port | null = null;
  /** 当前正在执行的技能（含已替换变量的步骤） */
  activeSkill: ActiveSkill | null = null;
  /** 当前技能已完成的步骤游标（用于 Level 0 确定性重放） */
  activeSkillStepIndex: number = 0;
  /** 示教录制状态 */
  recording = false;
  recordedActions: DemonstratedAction[] = [];
  /** 示教录制期间关联的 Chrome Tab Group ID */
  recordingGroupId: number | null = null;
  private pendingApprovals = new Map<string, (d: ApprovalDecision) => void>();
  private pendingInterventions = new Map<string, () => void>();

  constructor(windowId: number, cfg: AppConfig, private readonly unattended = false) {
    this.windowId = windowId;
    this.cfg = cfg;
    this.bindingId = cfg.defaultBindingId;
  }

  /** 本会话生效的视觉策略 = 会话覆盖 ?? 模型能力 */
  effectiveVision(): boolean {
    return this.visionOverride ?? resolveModelBinding(this.cfg, this.bindingId)?.model.vision ?? true;
  }

  /** 按当前界面语言翻译（面向用户的后台文案） */
  t(key: MsgKey, params?: Array<string | number>): string {
    return translate(resolveLang(this.cfg.uiLang), key, params);
  }

  emit(ev: BgToPanel): void {
    try {
      this.port?.postMessage(ev);
    } catch {
      /* 面板已关闭 */
    }
  }

  upsert(item: TimelineItem): void {
    const i = this.timeline.findIndex((x) => x.id === item.id);
    if (i >= 0) this.timeline[i] = item;
    else this.timeline.push(item);
    this.emit({ type: 'item_upsert', item });
  }

  info(text: string): void {
    this.upsert({ kind: 'info', id: uid('i'), text });
  }

  error(text: string): void {
    this.upsert({ kind: 'error', id: uid('e'), text });
  }

  requestApproval(req: { title: string; description: string; siteOption?: boolean }): Promise<ApprovalDecision> {
    if (this.unattended) {
      this.error(req.title);
      this.abort();
      return Promise.resolve('deny');
    }
    const id = uid('appr');
    const item: TimelineItem = {
      kind: 'approval',
      id,
      title: req.title,
      description: req.description,
      siteOption: req.siteOption,
    };
    this.upsert(item);
    return new Promise((resolve) => {
      this.pendingApprovals.set(id, (d) => {
        this.upsert({ ...item, decision: d });
        resolve(d);
      });
    });
  }

  resolveApproval(id: string, decision: ApprovalDecision): void {
    const r = this.pendingApprovals.get(id);
    if (r) {
      this.pendingApprovals.delete(id);
      r(decision);
    }
  }

  requestHumanIntervention(req: {
    title?: string;
    hint: string;
    reason?: 'captcha' | 'slider' | 'sms_code' | 'login' | 'other';
  }): Promise<void> {
    if (this.unattended) {
      const reason = req.title || this.t('human.title');
      this.error(reason);
      this.abort();
      return Promise.reject(new Error(reason));
    }
    const id = uid('human');
    const title = req.title || this.t('human.title');
    const item: TimelineItem = {
      kind: 'human_intervention',
      id,
      title,
      hint: req.hint,
      reason: req.reason || 'captcha',
      status: 'waiting',
    };
    this.upsert(item);

    // 发送 Chrome 桌面系统通知，提示用户人工介入协同
    if (typeof chrome !== 'undefined' && chrome.notifications?.create) {
      try {
        chrome.notifications.create(`human_intervention:${id}`, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title,
          message: req.hint,
          priority: 2,
        });
      } catch {
        /* 忽略通知创建失败 */
      }
    }

    return new Promise((resolve) => {
      this.pendingInterventions.set(id, () => {
        this.upsert({ ...item, status: 'resolved', resolvedAt: Date.now() });
        resolve();
      });
    });
  }

  resolveHumanIntervention(id: string): void {
    const r = this.pendingInterventions.get(id);
    if (r) {
      this.pendingInterventions.delete(id);
      r();
    }
  }

  abort(): void {
    this.aborted = true;
    this.controller?.abort();
    for (const [id, r] of [...this.pendingApprovals]) {
      this.pendingApprovals.delete(id);
      r('deny');
    }
    for (const [id, r] of [...this.pendingInterventions]) {
      this.pendingInterventions.delete(id);
      r();
    }
  }

  recordFrame(f: GifFrame): void {
    this.gifFrames.push(f);
    if (this.gifFrames.length > MAX_GIF_FRAMES) {
      this.gifFrames.splice(0, this.gifFrames.length - MAX_GIF_FRAMES);
    }
  }

  startRecording(): void {
    this.recording = true;
    this.recordedActions = [];
    this.emitRecordingState();
  }

  stopRecording(): void {
    this.recording = false;
    this.emitRecordingState();
  }

  recordDemonstratedAction(act: DemonstratedAction): void {
    if (!this.recording) return;
    this.recordedActions.push(act);
    this.emitRecordingState(act);
  }

  emitRecordingState(lastAct?: DemonstratedAction): void {
    let lastActionStr: string | undefined;
    if (lastAct) {
      if (lastAct.type === 'input') lastActionStr = `输入 "${lastAct.value}"`;
      else if (lastAct.type === 'click') lastActionStr = `点击 "${lastAct.target?.text || lastAct.target?.label || lastAct.target?.tag}"`;
      else if (lastAct.type === 'upload') lastActionStr = `上传文件 "${lastAct.fileInfo?.name}"`;
      else if (lastAct.type === 'navigate') lastActionStr = `跳转至 ${lastAct.url}`;
    }
    this.emit({
      type: 'recording_state',
      recording: this.recording,
      count: this.recordedActions.length,
      lastAction: lastActionStr,
    });
  }

  snapshot(bindings: BindingPick[]): BgToPanel {
    return {
      type: 'snapshot',
      live: this.live.state,
      items: this.timeline,
      running: this.running,
      bindingId: this.bindingId,
      bindings,
      visionOverride: this.visionOverride,
      recording: this.recording,
    };
  }

  title(): string {
    return deriveTitle(this.messages);
  }

  /** 打包为可归档的会话快照 */
  toArchived(): ArchivedConv {
    return {
      id: this.conversationId,
      title: this.title(),
      updatedAt: Date.now(),
      msgCount: this.messages.length,
      messages: this.messages,
      timeline: this.timeline,
      bindingId: this.bindingId,
      usage: this.usage,
      visionOverride: this.visionOverride,
    };
  }

  /** 从归档会话恢复为当前会话（切换历史时用） */
  loadFrom(conv: ArchivedConv): void {
    this.conversationId = conv.id;
    this.messages = conv.messages ?? [];
    this.timeline = conv.timeline ?? [];
    this.usage = {
      input: conv.usage?.input ?? 0,
      output: conv.usage?.output ?? 0,
      cost: typeof conv.usage?.cost === 'number' ? conv.usage.cost : null,
    };
    const bindingId = conv.bindingId ?? conv.modelId;
    if (bindingId && this.cfg.bindings.find((b) => b.id === bindingId && isBindingEnabled(b))) this.bindingId = bindingId;
    else this.bindingId = defaultEnabledBindingId(this.cfg);
    this.visionOverride = conv.visionOverride ?? null;
    this.gifFrames = [];
    this.tempAllowedHosts.clear();
    this.groupedTabs.clear();
    this.currentTabId = null;
    this.aborted = false;
    void this.persist();
  }

  reset(): void {
    this.conversationId = uid('conv');
    this.messages = [];
    this.timeline = [];
    this.gifFrames = [];
    this.tempAllowedHosts.clear();
    this.groupedTabs.clear();
    this.usage = { input: 0, output: 0, cost: null };
    this.visionOverride = null;
    this.currentTabId = null;
    this.aborted = false;
    void this.persist();
  }

  private storageKey(): string {
    return 'session:' + this.windowId;
  }

  async persist(): Promise<void> {
    if (this.unattended) return;
    const data = {
      live: this.live.checkpoint(),
      conversationId: this.conversationId,
      messages: this.messages,
      timeline: this.timeline,
      bindingId: this.bindingId,
      visionOverride: this.visionOverride,
      currentTabId: this.currentTabId,
      usage: this.usage,
      tempAllowedHosts: [...this.tempAllowedHosts],
    };
    try {
      await chrome.storage.session.set({ [this.storageKey()]: data });
    } catch {
      // 配额不足：丢弃图片后重试一次
      try {
        const slim = structuredClone(data);
        for (const m of slim.messages) {
          m.content = m.content.map((b) => {
            if (b.type === 'image') return { type: 'text' as const, text: '[screenshot dropped from storage]' };
            if (b.type === 'tool_result') {
              b.content = b.content.map((c) =>
                c.type === 'image' ? { type: 'text' as const, text: '[screenshot dropped from storage]' } : c,
              );
            }
            return b;
          });
        }
        for (const it of slim.timeline) {
          if (it.kind === 'tool' && it.images) it.images = it.images.map(() => null);
        }
        await chrome.storage.session.set({ [this.storageKey()]: slim });
      } catch {
        /* 放弃持久化 */
      }
    }
  }

  static async restore(windowId: number, cfg: AppConfig, resume?: (session: Session, goal: string) => Promise<void>): Promise<Session> {
    const s = new Session(windowId, cfg);
    try {
      const key = 'session:' + windowId;
      const data = (await chrome.storage.session.get(key))[key] as any;
      if (data) {
        if (data.live) s.live.restore(data.live, resume);
        s.conversationId = data.conversationId ?? s.conversationId;
        s.messages = data.messages ?? [];
        s.timeline = data.timeline ?? [];
        s.bindingId = data.bindingId ?? data.modelId ?? cfg.defaultBindingId;
        s.visionOverride = typeof data.visionOverride === 'boolean' ? data.visionOverride : null;
        s.currentTabId = data.currentTabId ?? null;
        s.usage = {
          input: data.usage?.input ?? 0,
          output: data.usage?.output ?? 0,
          cost: typeof data.usage?.cost === 'number' ? data.usage.cost : null,
        };
        s.tempAllowedHosts = new Set(data.tempAllowedHosts ?? []);
      }
    } catch {
      /* 无存档或解析失败 */
    }
    if (!cfg.bindings.find((b) => b.id === s.bindingId && isBindingEnabled(b))) s.bindingId = defaultEnabledBindingId(cfg);
    return s;
  }
}
