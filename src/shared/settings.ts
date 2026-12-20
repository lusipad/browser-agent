import type { AppConfig, LocalVisionConfig, ModelBinding, ModelConfig, System1Config } from './types';
import {
  extractLocalSecrets,
  loadLocalSecrets,
  mergeLocalSecrets,
  readSynced,
  saveLocalSecrets,
  writeSynced,
} from './syncStorage';

export const SYSTEM1_PRESETS = {
  typesafe: { baseUrl: 'https://api.typesafe.ai/v1', model: 'jev-1.16.0' },
  'google-decision': { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-decision-2' },
  'decido-web': { baseUrl: 'http://127.0.0.1:8146/v1', model: 'decido-ai/decido-web-3-fast' },
  'laya-local': { baseUrl: 'http://localhost:8000/v1', model: 'laya-modernbert-large' },
  custom: { baseUrl: '', model: '' },
};

export const DEFAULT_SYSTEM1_CONFIG: System1Config = {
  enabled: false,
  provider: 'typesafe',
  ...SYSTEM1_PRESETS.typesafe,
  apiKey: '',
  minConfidence: 0.6,
  maxConsecutiveFastSteps: 8,
  visionEnabled: false,
};

export const DEFAULT_LOCAL_VISION_CONFIG: LocalVisionConfig = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:18181/v1',
  model: 'qwen3-vl:2b',
};

export const DEFAULT_CONFIG: AppConfig = {
  version: 2,
  providers: [
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: '' },
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: '' },
    { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '' },
    { id: 'ollama', name: 'Ollama 本地', baseUrl: 'http://localhost:11434/v1', apiKey: 'ollama' },
  ],
  models: [
    { id: 'gpt-6-astra', label: 'GPT-6 Astra（旗舰推理）', vision: true, contextWindow: 922000 },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol（高性能）', vision: true, contextWindow: 922000 },
    { id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5', vision: true, contextWindow: 1000000 },
    { id: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5', vision: true, contextWindow: 1000000 },
    { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash（原生推理）', vision: true, contextWindow: 1000000 },
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol（高性能）', vision: true, contextWindow: 400000 },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra（均衡）', vision: true, contextWindow: 400000 },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna（快速）', vision: true, contextWindow: 400000 },
    { id: 'deepseek-flash', label: 'DeepSeek Flash（原生视觉）', vision: true, contextWindow: 1000000 },
    { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro（无视觉）', vision: false, contextWindow: 1000000 },
    { id: 'anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6', vision: true, contextWindow: 200000 },
    { id: 'google/gemini-3-flash-preview', label: 'Gemini 3 Flash', vision: true, contextWindow: 1000000 },
    { id: 'qwen3-vl', label: 'Qwen3-VL', vision: true, contextWindow: 128000 },
  ],
  bindings: [
    { id: 'openai/gpt-6-astra', modelId: 'gpt-6-astra', providerId: 'openai', apiModelName: 'gpt-6-astra', pricing: { input: 10, output: 50 }, enabled: true },
    { id: 'openai/gpt-6.1-sol', modelId: 'gpt-6.1-sol', providerId: 'openai', apiModelName: 'gpt-6.1-sol', pricing: { input: 2, output: 10 }, enabled: true },
    { id: 'openrouter/anthropic/claude-sonnet-5-5', modelId: 'anthropic/claude-sonnet-5-5', providerId: 'openrouter', apiModelName: 'anthropic/claude-sonnet-5-5', pricing: { input: 2, output: 10 }, enabled: true },
    { id: 'openrouter/anthropic/claude-opus-5-5', modelId: 'anthropic/claude-opus-5-5', providerId: 'openrouter', apiModelName: 'anthropic/claude-opus-5-5', pricing: { input: 4, output: 20 }, enabled: true },
    { id: 'deepseek/deepseek-v4-flash', modelId: 'deepseek-v4-flash', providerId: 'deepseek', apiModelName: 'deepseek-v4-flash', pricing: { input: 0.3, output: 1.2 }, enabled: true },
    { id: 'openai/gpt-5.6-sol', modelId: 'gpt-5.6-sol', providerId: 'openai', apiModelName: 'gpt-5.6-sol', pricing: { input: 1.25, output: 10 }, enabled: true },
    { id: 'openai/gpt-5.6-terra', modelId: 'gpt-5.6-terra', providerId: 'openai', apiModelName: 'gpt-5.6-terra', pricing: { input: 0.6, output: 4 }, enabled: true },
    { id: 'openai/gpt-5.6-luna', modelId: 'gpt-5.6-luna', providerId: 'openai', apiModelName: 'gpt-5.6-luna', pricing: { input: 0.15, output: 1.2 }, enabled: true },
    { id: 'deepseek/deepseek-flash', modelId: 'deepseek-flash', providerId: 'deepseek', apiModelName: 'deepseek-flash', pricing: { input: 0.3, output: 1.2 }, enabled: true },
    { id: 'deepseek/deepseek-v4-pro', modelId: 'deepseek-v4-pro', providerId: 'deepseek', apiModelName: 'deepseek-v4-pro', pricing: { input: 1.32, output: 3.96 }, enabled: true },
    { id: 'openrouter/anthropic/claude-sonnet-4.6', modelId: 'anthropic/claude-sonnet-4.6', providerId: 'openrouter', apiModelName: 'anthropic/claude-sonnet-4.6', pricing: { input: 3, output: 15 }, enabled: true },
    { id: 'openrouter/google/gemini-3-flash-preview', modelId: 'google/gemini-3-flash-preview', providerId: 'openrouter', apiModelName: 'google/gemini-3-flash-preview', pricing: { input: 0.3, output: 2.5 }, enabled: true },
    { id: 'ollama/qwen3-vl', modelId: 'qwen3-vl', providerId: 'ollama', apiModelName: 'qwen3-vl', enabled: true },
  ],
  defaultBindingId: 'openai/gpt-5.6-terra',
  safety: {
    allowAllSites: false,
    confirmNewSite: true,
    confirmPassword: true,
    confirmJavascript: true,
    confirmUpload: true,
  },
  advanced: {
    maxIterations: 100,
    maxImagesKept: 4,
    maxContextTokens: 96000,
    screenshotMaxWidth: 1366,
    jpegQuality: 80,
    temperature: null,
    maxTokens: 4096,
    autoScreenshot: true,
    requestTimeoutMs: 180000,
    maxRetries: 2,
    setOfMarks: true,
    planning: true,
    enableJavascriptTool: false,
  },
  system1: DEFAULT_SYSTEM1_CONFIG,
  webMcpEnabled: false,
  localVision: DEFAULT_LOCAL_VISION_CONFIG,
  webbridge: {
    enabled: false,
    url: 'ws://127.0.0.1:10086/ws',
  },
  uiLang: 'auto',
  sites: {
    allowed: [],
    allowAllHttps: false,
    blocked: [
      'icbc.com.cn',
      'ccb.com',
      'boc.cn',
      'abchina.com',
      'alipay.com',
      'pay.weixin.qq.com',
      'paypal.com',
      'binance.com',
      'coinbase.com',
    ],
  },
  sync: {
    enabled: true,
    syncApiKeys: false,
  },
};

interface LegacyModelConfig {
  id: string;
  providerId: string;
  model: string;
  label: string;
  vision: boolean;
  contextWindow?: number;
  pricing?: ModelBinding['pricing'];
}

function migrateLegacyModels(legacyModels: LegacyModelConfig[]): {
  models: ModelConfig[];
  bindings: ModelBinding[];
} {
  const modelMap = new Map<string, ModelConfig>();
  const bindings: ModelBinding[] = [];
  for (const legacy of legacyModels) {
    const key = legacy.model.toLowerCase();
    const existing = modelMap.get(key);
    const modelId = existing?.id ?? legacy.model;
    if (existing) {
      existing.vision ||= legacy.vision;
      if ((legacy.contextWindow ?? 0) > (existing.contextWindow ?? 0)) {
        existing.contextWindow = legacy.contextWindow;
      }
    } else {
      modelMap.set(key, {
        id: modelId,
        label: legacy.label,
        vision: !!legacy.vision,
        contextWindow: legacy.contextWindow,
      });
    }
    bindings.push({
      id: legacy.id,
      modelId,
      providerId: legacy.providerId,
      apiModelName: legacy.model,
      pricing: legacy.pricing,
      enabled: true,
    });
  }
  return { models: [...modelMap.values()], bindings };
}

/** 与默认值合并并迁移 v1 配置，容忍旧版本 / 缺字段的存储数据 */
export function mergeConfig(raw: unknown): AppConfig {
  const r = (raw ?? {}) as Partial<AppConfig> & {
    version?: number;
    defaultModelId?: string;
    models?: Array<ModelConfig | LegacyModelConfig>;
    bindings?: ModelBinding[];
  };
  const hasBindings = Array.isArray(r.bindings) && r.bindings.length > 0;
  const legacyModels =
    !hasBindings && Array.isArray(r.models)
      ? r.models.filter((m): m is LegacyModelConfig => 'providerId' in m && 'model' in m)
      : [];
  const migrated = legacyModels.length ? migrateLegacyModels(legacyModels) : null;
  const models =
    migrated?.models ??
    (Array.isArray(r.models) && r.models.length ? (r.models as ModelConfig[]) : DEFAULT_CONFIG.models);
  const bindings = (migrated?.bindings ?? (hasBindings ? r.bindings! : DEFAULT_CONFIG.bindings))
    .map((b) => ({ ...b, enabled: b.enabled !== false }));
  const requestedDefault = r.defaultBindingId || r.defaultModelId || DEFAULT_CONFIG.defaultBindingId;
  const defaultBindingId = bindings.some((b) => b.id === requestedDefault && b.enabled !== false)
    ? requestedDefault
    : bindings.find((b) => b.enabled !== false)?.id ?? bindings[0]?.id ?? DEFAULT_CONFIG.defaultBindingId;
  return {
    version: 2,
    providers: Array.isArray(r.providers) && r.providers.length ? r.providers : DEFAULT_CONFIG.providers,
    models,
    bindings,
    defaultBindingId,
    safety: { ...DEFAULT_CONFIG.safety, ...(r.safety ?? {}) },
    advanced: { ...DEFAULT_CONFIG.advanced, ...(r.advanced ?? {}) },
    webMcpEnabled: r.webMcpEnabled === true,
    localVision: {
      ...DEFAULT_LOCAL_VISION_CONFIG,
      ...r.localVision,
      enabled: r.localVision?.enabled === true,
    },
    system1: {
      ...DEFAULT_SYSTEM1_CONFIG,
      ...SYSTEM1_PRESETS[r.system1?.provider ?? 'typesafe'],
      ...r.system1,
      visionEnabled: r.system1?.provider !== 'decido-web' && r.system1?.visionEnabled === true,
    },
    webbridge: {
      enabled: r.webbridge?.enabled ?? false,
      url: r.webbridge?.url ?? 'ws://127.0.0.1:10086/ws',
      authToken: r.webbridge?.authToken,
    },
    uiLang: r.uiLang === 'zh' || r.uiLang === 'en' ? r.uiLang : 'auto',
    sites: {
      allowed: r.sites?.allowed ?? DEFAULT_CONFIG.sites.allowed,
      blocked: r.sites?.blocked ?? DEFAULT_CONFIG.sites.blocked,
      allowAllHttps: r.sites?.allowAllHttps ?? DEFAULT_CONFIG.sites.allowAllHttps ?? false,
    },
    sync: {
      enabled: r.sync?.enabled !== false,
      syncApiKeys: r.sync?.syncApiKeys === true,
    },
  };
}

export async function loadConfig(): Promise<AppConfig> {
  const [syncedRaw, localSecrets] = await Promise.all([
    readSynced<unknown>('config'),
    loadLocalSecrets(),
  ]);

  const baseRaw = syncedRaw ?? (await chrome.storage.local.get('config')).config;
  const merged = mergeConfig(baseRaw);
  return mergeLocalSecrets(merged, localSecrets);
}

export async function saveConfig(cfg: AppConfig): Promise<void> {
  const { sanitized, secrets } = extractLocalSecrets(cfg);
  await saveLocalSecrets(secrets);
  await writeSynced('config', sanitized);
}

export function onConfigChange(cb: (cfg: AppConfig) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'local' || area === 'sync') && (changes.config || changes.local_api_keys)) {
      void loadConfig().then(cb);
    }
  });
}
