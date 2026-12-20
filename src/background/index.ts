// Service Worker 入口：面板连接管理、消息路由、会话生命周期
import { makeT, resolveLang } from '../shared/i18n';
import { loadConfig, onConfigChange, saveConfig } from '../shared/settings';
import type { AppConfig, BindingPick, PanelToBg } from '../shared/types';
import { runTurn } from './agent';
import { WebBridgeClient } from './webbridge';
import { detachAll } from './cdp';
import { pickDiagnoseTab, runDiagnostics } from './diagnose';
import { deleteConversation, listConversations, loadConversation, saveConversation } from './history';
import { deleteSkill, installPresetSkills, listSkills, loadSkill, onSkillsChange, saveSkill, togglePinSkill } from './skills';
import { generateSkill, generateSkillFromDemonstration } from './skillGen';
import { inPageRecorder } from './recorder';
import { inPageRegionSelector } from './regionSelector';

import { captureRegionScreenshot } from './screenshot';
import { resolveSkillCheck, resolveSkillSteps } from '../shared/skill';
import { Session } from './session';
import { defaultEnabledBindingId, isBindingEnabled } from '../shared/models';
import { activeTabIn, pickTargetTab, ungroupAgentTabs } from './tabs';
import { ensureSiteAllowed } from './permissions';
import { browserTools } from './tools/browser';
import { computerTool } from './tools/computer';
import { devtoolsTools } from './tools/devtools';
import { gifTool } from './tools/gif';
import { pageTools } from './tools/page';
import { humanInterventionTool } from './tools/human';
import { registerTools } from './tools/registry';
import { runScheduledSkill, setupScheduler } from './scheduler';

registerTools([...browserTools, computerTool, ...pageTools, ...devtoolsTools, gifTool, humanInterventionTool]);
setupScheduler();

// 点击工具栏图标 → 打开侧边栏
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    // 首次安装：落盘默认配置并打开设置页
    const cfg = await loadConfig();
    await saveConfig(cfg);
    if (details.reason === 'install') {
      void chrome.runtime.openOptionsPage();
    }
  })();
});

const sessions = new Map<number, Session>();

async function sessionFor(windowId: number): Promise<Session> {
  let s = sessions.get(windowId);
  if (!s) {
    s = await Session.restore(windowId, await loadConfig(), (s, goal) => panelTurn(s, goal, { restarted: true }));
    sessions.set(windowId, s);
  }
  return s;
}

const webBridgeClient = new WebBridgeClient(async (winId) => {
  let targetWinId = winId;
  if (targetWinId == null) {
    try {
      const lastWin = await chrome.windows.getLastFocused();
      targetWinId = lastWin?.id ?? chrome.windows.WINDOW_ID_CURRENT;
    } catch {
      targetWinId = chrome.windows.WINDOW_ID_CURRENT;
    }
  }
  return sessionFor(targetWinId);
});
void loadConfig().then((cfg) => webBridgeClient.updateConfig(cfg)).catch(() => {});

async function injectRecorder(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: inPageRecorder,
    });
  } catch {
    /* 忽略不可注入的页面（如 chrome://, edge:// 等） */
  }
}

function bindingPicks(cfg: AppConfig): BindingPick[] {
  return cfg.bindings.flatMap((binding) => {
    if (!isBindingEnabled(binding)) return [];
    const model = cfg.models.find((m) => m.id === binding.modelId);
    if (!model) return [];
    return [{
      id: binding.id,
      label: model.label,
      vision: model.vision,
      providerName: cfg.providers.find((p) => p.id === binding.providerId)?.name ?? binding.providerId,
    }];
  });
}

/** 推送按实际请求绑定累计的用量与成本。 */
function pushUsage(s: Session): void {
  if (s.usage.input + s.usage.output <= 0) return;
  s.emit({ type: 'usage', input: s.usage.input, output: s.usage.output, cost: s.usage.cost });
}

/** 推送会话列表（把尚未落盘的当前会话也并入，保证它可见并高亮） */
async function pushConversations(s: Session): Promise<void> {
  const list = await listConversations();
  if (s.messages.length && !list.some((c) => c.id === s.conversationId)) {
    list.unshift({ id: s.conversationId, title: s.title(), updatedAt: Date.now(), msgCount: s.messages.length });
  }
  s.emit({ type: 'conversations', list, activeId: s.conversationId });
}

/** 把当前会话归档（有内容才存） */
async function archiveCurrent(s: Session): Promise<void> {
  if (s.messages.length) await saveConversation(s.toArchived());
}

function startTask(s: Session, text: string, options?: Parameters<typeof runTurn>[2], voiceChat = false) {
  const goal = s.activeSkill?.description || text || (options?.region ? s.t('bg.localVisionRead')
    : [...s.timeline].reverse().find(item => item.kind === 'user')?.text || '');
  let skill = s.activeSkill;
  let verified = 0;
  void s.live.start(goal, async (instruction, restarted) => {
    if (restarted && instruction !== goal) skill = null;
    s.activeSkill = skill;
    s.activeSkillStepIndex = verified;
    try {
      if (restarted) await panelTurn(s, instruction, { restarted, region: instruction === goal ? options?.region : undefined });
      else await panelTurn(s, text, options);
    } finally {
      verified = skill ? s.activeSkillStepIndex : 0;
      s.activeSkill = null;
      s.activeSkillStepIndex = 0;
    }
  }, !options?.region, voiceChat);
}

async function panelTurn(s: Session, text: string, options?: Parameters<typeof runTurn>[2]) {
  try {
    if (s.live.voiceChat) s.currentTabId = null;
    else if (!options?.continuation || s.currentTabId == null) {
      s.currentTabId = (await pickTargetTab(s.windowId))?.id ?? null;
    }
    if (!s.aborted) await runTurn(s, text, options);
  } finally {
    void pushConversations(s);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel') return;
  let bound: Session | null = null;

  port.onMessage.addListener((msg: PanelToBg) => {
    void (async () => {
      try {
        switch (msg.type) {
          case 'hello': {
            const s = await sessionFor(msg.windowId);
            bound = s;
            s.port = port;
            s.cfg = await loadConfig();
            if (!s.cfg.bindings.find((b) => b.id === s.bindingId && isBindingEnabled(b))) s.bindingId = defaultEnabledBindingId(s.cfg);
            port.postMessage(s.snapshot(bindingPicks(s.cfg)));
            pushUsage(s);
            await pushConversations(s);
            port.postMessage({ type: 'skills_list', skills: await listSkills() });
            break;
          }
          case 'send': {
            if (bound && !bound.running && !bound.live.busy && (msg.text.trim() || msg.region)) {
              startTask(bound, msg.text.trim(), { region: msg.region }, !msg.region && msg.voiceChat === true);
            }
            break;
          }
          case 'continue': {
            // 不追加新用户消息，直接接着已有历史继续执行
            const last = bound?.timeline.at(-1);
            if (bound && !bound.running && last?.kind === 'info' && last.action === 'continue' &&
                bound.messages.some((m) => m.role === 'assistant')) {
              startTask(bound, '', { continuation: true });
            }
            break;
          }
          case 'live_mode':
            bound?.live.setMode(msg.mode);
            break;
          case 'live_control':
            bound?.live.control(msg.action, msg.previewId, msg.spokenStop);
            break;
          case 'steer':
            bound?.live.steer(msg.text, msg.voiceChat === true);
            break;
          case 'abort':
            if (bound?.live.busy) bound.live.control('stop');
            else bound?.abort();
            break;
          case 'new_chat': {
            if (bound && !bound.running && !bound.live.busy) {
              await archiveCurrent(bound);
              bound.reset();
              port.postMessage(bound.snapshot(bindingPicks(bound.cfg)));
              pushUsage(bound);
              await pushConversations(bound);
            }
            break;
          }
          case 'switch_conv': {
            if (bound && !bound.running && !bound.live.busy && msg.id !== bound.conversationId) {
              const conv = await loadConversation(msg.id);
              if (conv) {
                await archiveCurrent(bound);
                bound.loadFrom(conv);
                port.postMessage(bound.snapshot(bindingPicks(bound.cfg)));
                pushUsage(bound);
                await pushConversations(bound);
              }
            }
            break;
          }
          case 'delete_conv': {
            if (bound && !bound.live.busy) {
              await deleteConversation(msg.id);
              if (msg.id === bound.conversationId && !bound.running) {
                bound.reset();
                port.postMessage(bound.snapshot(bindingPicks(bound.cfg)));
                pushUsage(bound);
              }
              await pushConversations(bound);
            }
            break;
          }
          case 'set_binding': {
            if (bound && bound.cfg.bindings.find((b) => b.id === msg.bindingId && isBindingEnabled(b))) {
              bound.bindingId = msg.bindingId;
              void bound.persist();
            }
            break;
          }
          case 'set_vision': {
            // 会话级临时视觉配置：true=本轮会话强制开启，false=关闭；新对话时重置为跟随模型
            if (bound) {
              bound.visionOverride = msg.enabled;
              void bound.persist();
              port.postMessage(bound.snapshot(bindingPicks(bound.cfg)));
            }
            break;
          }
          case 'approval':
            bound?.resolveApproval(msg.id, msg.decision);
            break;
          case 'resolve_human_intervention':
            bound?.resolveHumanIntervention(msg.id);
            break;
          case 'detach': {
            const n = await detachAll();
            if (bound) {
              const ungrouped = await ungroupAgentTabs(bound.windowId);
              bound.groupedTabs.clear();
              bound.info(bound.t('bg.detach', [n, ungrouped]));
            }
            break;
          }
          case 'open_options': {
            if (msg.tab || msg.skillId) {
              const query = new URLSearchParams();
              if (msg.tab) query.set('tab', msg.tab);
              if (msg.skillId) query.set('skillId', msg.skillId);
              const url = chrome.runtime.getURL(`options.html?${query.toString()}`);
              void chrome.tabs.create({ url });
            } else {
              void chrome.runtime.openOptionsPage();
            }
            break;
          }
          case 'list_skills': {
            const skills = await listSkills();
            bound?.emit({ type: 'skills_list', skills });
            break;
          }
          case 'save_skill': {
            if (bound && !bound.running && bound.messages.length) {
              bound.timeline = bound.timeline.filter((it) => it.kind !== 'skill_prompt');
              bound.info(bound.t('skill.generating'));
              try {
                const skill = await generateSkill(bound);
                await saveSkill(skill);
                bound.info(bound.t('bg.skillSaved', [skill.name]));
                const skills = await listSkills();
                bound.emit({ type: 'skills_list', skills });
                bound.emit({ type: 'skill_saved', skillId: skill.id });
              } catch (e: any) {
                bound.error(bound.t('bg.skillGenFail', [e?.message || String(e)]));
              }
            }
            break;
          }
          case 'run_skill': {
            if (bound && !bound.running && !bound.live.busy) {
              const skill = await loadSkill(msg.skillId);
              if (skill) {
                const activeTab = await activeTabIn(bound.windowId);
                const pageUrl = activeTab?.url || '';
                const pageTitle = activeTab?.title || '';
                const d = new Date();
                const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                const nowStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

                const resolvedVars: Record<string, string | number | boolean> = {
                  current_url: pageUrl,
                  current_title: pageTitle,
                  today: todayStr,
                  now: nowStr,
                };
                const displayVars: Array<[string, string]> = [];

                for (const v of skill.variables) {
                  const inputVal = msg.variables?.[v.name];
                  let effectiveVal: string | number | boolean | undefined = undefined;
                  if (inputVal !== undefined && inputVal !== null && inputVal !== '') {
                    effectiveVal = inputVal;
                  } else if (v.default !== undefined && v.default !== null && v.default !== '') {
                    effectiveVal = v.default;
                  } else if (v.name === 'current_url' && pageUrl) {
                    effectiveVal = pageUrl;
                  } else if (v.name === 'current_title' && pageTitle) {
                    effectiveVal = pageTitle;
                  } else if (v.name === 'today') {
                    effectiveVal = todayStr;
                  } else if (v.name === 'now') {
                    effectiveVal = nowStr;
                  }

                  if (effectiveVal !== undefined) {
                    resolvedVars[v.name] = effectiveVal;
                    displayVars.push([v.label || v.name, String(effectiveVal)]);
                  } else {
                    displayVars.push([v.label || v.name, bound.t('skill.autoInferDesc')]);
                  }
                }

                const missing = skill.variables.find(v => v.required && !String(resolvedVars[v.name] ?? '').trim());
                if (missing) {
                  bound.error(bound.t('bg.skillMissingParameter', [missing.label || missing.name]));
                  break;
                }
                const resolvedSteps = resolveSkillSteps(skill, resolvedVars);
                if (bound.running || bound.live.busy) break;
                bound.activeSkill = {
                  name: skill.name,
                  description: skill.description,
                  steps: resolvedSteps,
                  expect: resolveSkillCheck(skill.expect, resolvedVars, skill.variables),
                  resolvedVars: displayVars,
                };
                bound.activeSkillStepIndex = 0;
                const userTask = bound.t('skill.executing', [skill.name]);
                startTask(bound, userTask);
              }
            }
            break;
          }
          case 'toggle_pin_skill': {
            if (msg.id) {
              await togglePinSkill(msg.id);
              const skills = await listSkills();
              bound?.emit({ type: 'skills_list', skills });
            }
            break;
          }
          case 'install_presets': {
            const count = await installPresetSkills();
            const skills = await listSkills();
            bound?.emit({ type: 'skills_list', skills });
            if (count > 0) {
              bound?.info(bound.t('skill.presetsInstalled'));
            }
            break;
          }
          case 'delete_skill': {
            await deleteSkill(msg.id);
            const skills = await listSkills();
            bound?.emit({ type: 'skills_list', skills });
            break;
          }
          case 'start_recording': {
            if (bound && !bound.running) {
              bound.startRecording();
              const activeTab = await activeTabIn(bound.windowId);
              if (activeTab?.id) {
                try {
                  if (typeof chrome.tabs.group === 'function') {
                    const gId = await chrome.tabs.group({ tabIds: [activeTab.id] });
                    bound.recordingGroupId = gId;
                    if (typeof chrome.tabGroups?.update === 'function') {
                      await chrome.tabGroups.update(gId, {
                        title: '🔴 正在录制技能',
                        color: 'red',
                      });
                    }
                  }
                } catch {
                  /* 忽略 tab 分组异常（如某些浏览器未开启或受限） */
                }
                await injectRecorder(activeTab.id);
              }
            }
            break;
          }
          case 'stop_recording': {
            if (bound) {
              const shouldLearn = msg.learn;
              bound.stopRecording();
              if (bound.recordingGroupId != null) {
                try {
                  if (typeof chrome.tabs.ungroup === 'function') {
                    const tabs = await chrome.tabs.query({ groupId: bound.recordingGroupId });
                    const ids = tabs.map((t) => t.id!).filter(Boolean);
                    if (ids.length > 0) {
                      await chrome.tabs.ungroup(ids);
                    }
                  }
                } catch {
                  /* 忽略已解散或关闭的标签 */
                }
                bound.recordingGroupId = null;
              }
              if (shouldLearn && bound.recordedActions.length > 0) {
                bound.info(bound.t('skill.learningFromDemo'));
                try {
                  const skill = await generateSkillFromDemonstration(bound);
                  await saveSkill(skill);
                  bound.info(bound.t('bg.skillSaved', [skill.name]));
                  const skills = await listSkills();
                  bound.emit({ type: 'skills_list', skills });
                  bound.emit({ type: 'skill_saved', skillId: skill.id });
                } catch (e: any) {
                  bound.error(bound.t('bg.skillGenFail', [e?.message || String(e)]));
                }
              }
            }
            break;
          }
          case 'start_region_select': {
            if (bound && !bound.running && !bound.live.busy) {
              const targetTab = await pickTargetTab(bound.windowId);
              if (targetTab?.id && targetTab.active && targetTab.url && /^https?:/.test(targetTab.url)) {
                try {
                  await ensureSiteAllowed(bound, targetTab.url, bound.t('bg.regionPurpose'));
                  const current = await chrome.tabs.get(targetTab.id);
                  if (!current.active || current.url !== targetTab.url || bound.live.busy) throw new Error(bound.t('bg.localVisionStale'));
                  await chrome.scripting.executeScript({
                    target: { tabId: targetTab.id },
                    func: inPageRegionSelector,
                  });
                } catch (error) {
                  bound.error(error instanceof Error ? error.message : bound.t('bg.localVisionStale'));
                  bound.emit({ type: 'region_select_canceled' });
                }
              } else {
                bound.error(bound.t('bg.localVisionStale'));
                bound.emit({ type: 'region_select_canceled' });
              }
            }
            break;
          }
          default:
            break;
        }
      } catch (e) {
        console.error('[browser-agent] panel message error:', e);
      }
    })();
  });

  port.onDisconnect.addListener(() => {
    if (bound && bound.port === port) {
      bound.port = null;
      if (bound.live.active && bound.running) bound.live.control('takeover');
    }
  });
});

// 一次性诊断请求（来自设置页），不走面板长连接
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 纵深防御：只接受本扩展自身页面的消息（无 externally_connectable，但仍显式校验）
  if (sender.id !== chrome.runtime.id) return undefined;
  if (msg?.type === 'live_control' && sender.tab?.id != null && sender.frameId === 0) {
    sessions.get(sender.tab.windowId)?.live.fromPage(sender.tab.id, msg.runId, msg.action, msg.previewId);
    return undefined;
  }
  if (msg?.type === 'diagnose') {
    void (async () => {
      const lang = resolveLang((await loadConfig()).uiLang);
      const dt = makeT(lang);
      try {
        const tabId = typeof msg.tabId === 'number' ? msg.tabId : await pickDiagnoseTab();
        if (tabId == null) {
          sendResponse({ ok: false, tab: null, checks: [{ name: dt('bg.diag.targetTab'), status: 'warn', detail: dt('bg.diag.noHttp') }] });
          return;
        }
        sendResponse(await runDiagnostics(tabId, lang));
      } catch (e) {
        sendResponse({ ok: false, tab: null, checks: [{ name: dt('bg.diag.title'), status: 'fail', detail: e instanceof Error ? e.message : String(e) }] });
      }
    })();
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'run_scheduled_skill' && typeof msg.skillId === 'string') {
    void (async () => {
      try {
        const ok = await runScheduledSkill(msg.skillId);
        sendResponse({ ok });
      } catch (e: any) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true;
  }
  if (msg?.type === 'recorder_action' && msg.action) {
    const targetWin = sender.tab?.windowId;
    if (targetWin != null) {
      const s = sessions.get(targetWin);
      if (s && s.recording) {
        s.recordDemonstratedAction(msg.action);
      }
    } else {
      for (const s of sessions.values()) {
        if (s.recording) {
          s.recordDemonstratedAction(msg.action);
        }
      }
    }
    return undefined;
  }
  if (msg?.type === 'inpage_region_selected' && msg.rect && sender.frameId === 0) {
    void (async () => {
      const winId = sender.tab?.windowId;
      const tabId = sender.tab?.id;
      if (winId != null && tabId != null) {
        const s = sessions.get(winId);
        if (s && !s.live.busy && sender.url && /^https?:/.test(sender.url)) {
          try {
            await ensureSiteAllowed(s, sender.url, s.t('bg.regionPurpose'));
            const localOnly = !!s.cfg.localVision?.enabled;
            const current = async () => {
              const tab = await chrome.tabs.get(tabId);
              return tab.active && tab.windowId === winId && tab.url === sender.url && !s.live.busy;
            };
            if (!await current()) throw new Error(s.t('bg.localVisionStale'));
            const snippet = await captureRegionScreenshot(winId, tabId, msg.rect, localOnly ? undefined : msg.elementsSummary);
            if (!await current()) throw new Error(s.t('bg.localVisionStale'));
            s.emit({ type: 'region_selected', region: { ...snippet, localOnly, sourceTabId: tabId, documentId: sender.documentId } });
          } catch (e: any) {
            s.error(`选区裁剪失败: ${e?.message || String(e)}`);
            s.emit({ type: 'region_select_canceled' });
          }
        }
      }
    })();
    return undefined;
  }
  if (msg?.type === 'inpage_region_canceled') {
    const winId = sender.tab?.windowId;
    if (winId != null) {
      const s = sessions.get(winId);
      s?.emit({ type: 'region_select_canceled' });
    }
    return undefined;
  }

  return undefined;
});

// 标签页更新：在示教录制中重新注入录制器
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.windowId != null) {
    const s = sessions.get(tab.windowId);
    if (s && s.recording) {
      void injectRecorder(tabId);
      if (tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        const last = s.recordedActions[s.recordedActions.length - 1];
        if (!last || last.url !== tab.url) {
          s.recordDemonstratedAction({
            type: 'navigate',
            url: tab.url,
            title: tab.title || '',
            timestamp: Date.now(),
          });
        }
      }
    }
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  const s = sessions.get(activeInfo.windowId);
  if (s?.live.showingElsewhere(activeInfo.tabId)) s.live.control('takeover');
  if (s && s.recording) {
    void injectRecorder(activeInfo.tabId);
  }
});

// 设置变化时向所有已连接面板广播模型列表
onConfigChange((cfg) => {
  webBridgeClient.updateConfig(cfg);
  for (const s of sessions.values()) {
    s.cfg = cfg;
    if (!cfg.bindings.find((b) => b.id === s.bindingId && isBindingEnabled(b))) s.bindingId = defaultEnabledBindingId(cfg);
    s.emit({ type: 'bindings', bindings: bindingPicks(cfg), bindingId: s.bindingId });
  }
});

// 技能库变化时向所有已连接面板广播更新（支持跨设备即时同步）
onSkillsChange(() => {
  void (async () => {
    const list = await listSkills();
    for (const s of sessions.values()) {
      s.emit({ type: 'skills_list', skills: list });
    }
  })();
});

chrome.windows.onRemoved.addListener((windowId) => {
  const s = sessions.get(windowId);
  if (s) {
    s.live.control('stop');
    s.abort();
    sessions.delete(windowId);
    void archiveCurrent(s); // 关窗前尽力归档
    void chrome.storage.session.remove('session:' + windowId);
  }
});
