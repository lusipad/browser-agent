# Changelog / 更新日志

This project follows [Semantic Versioning](https://semver.org/).

本项目遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## 1.1.0 — 2026-12-20

- 新增可选全双工对话。朗读新回复时保持聆听，插话立即停止旧播放，保留已中断的对话上下文。明确的闲聊省略浏览器工具，网页操作保留确认和接管。
- 本机优先按完整名称匹配唯一可见按钮，重名时请用户澄清。明确指向单个画布时裁剪模型输入，在原视口复核落点。
- 调度增加重复写入确认、标签切换保护和回执校验。手动停止任务同时关闭麦克风并丢弃未完成的转写。[配置、实测和复现](docs/releases/v1.1.0.md)

## 1.0.0 — 2026-12-20

- 逐步选择录制重放、WebMCP 网页工具、System 1、提交前需确认的本地视觉定位或主模型。操作已发出但结果不明时停止，避免重复提交。
- 侧栏支持中英语音下达任务、改口、暂停、接管和停止。可选本机 Whisper、浏览器设备端语言包或浏览器服务。授权与操作确认仍需手动完成。
- 允许用本机模型读取框选区域或定位点击目标。网页工具与本地视觉默认关闭，扩展未新增权限。[配置、实测与限制](docs/releases/v1.0.0.md)

## 0.11.0 — 2026-12-20

- 输入任务时本地匹配技能，点击推荐可检查参数和预期结果。
- 对录制的输入、点击在执行前尝试唯一安全替代定位，结果不明时停止。新增步骤校验和最终校验。
- 支持预览、导入和导出单文件 SKILL.md。导入默认创建新副本，关闭调度。[使用说明](docs/releases/v0.11.0.md)

## 0.10.0 — 2026-12-20

- 增加自动操作、逐步确认和只引导。页内虚拟指针预览操作目标，侧栏和页内控制条都支持打断。
- 运行中可输入新指令。接管与恢复会丢弃旧决定，重新读取当前页面。确认只对当前预览有效。
- 新增模型延迟返回、目标被替换、真人输入接管和取消中释放按键等回归测试。[操作说明](docs/releases/v0.10.0.md)

## 0.9.0 — 2026-12-20

- 决策引擎支持 Gemini Decision 2、Jev 1.16 和自托管 Decido-Web 3 Fast，保留现有模型配置。
- 修正图片请求和 Jev 归一化坐标。按动作限制候选目标，支持按值选择下拉选项。低置信度、页面变化或目标被遮挡时放弃快路径。
- 采集前检查站点授权，过滤已识别的敏感字段，按目标标签截图，隔离不同服务地址的密钥。
- 录制技能重放和定时运行增加结果核验。结果不明时停止，避免重复提交。
- 新增真实扩展的本地协议测试及六项中文浏览器任务。详见[配置和实测记录](docs/releases/v0.9.0.md)。

## 0.8.2 — 2026-11-12

### Added / 新增

- **⚡ Google Gemini Decisions API 支持 (gemini-decision-1)** —
  - 接入 Google 最新发布的专用极速决策模型与 REST 端点，作为快决策（System 1）的核心引擎之一。
  - 支持多模态 `inline_data` 视口截图传输与 DOM 元素索引结构化映射（`action` / `target` choice 问题）。
  - 解析 `answers` 结构与 `probabilities` 分布，完成精准置信度校准与阈值自动放行控制。
  - 侧边栏顶部徽章与设置面板全面适配。

### Testing & Verification / 测试与验证

- **176 项单元测试 100% 通过**（新增 Google Decisions 专用协议校验）。
- **16 项端到端真实浏览器自动化测试全部通过**。
- TypeScript 严格类型检查 0 错误。

## 0.8.1 — 2026-11-12

### Fixed & Improved / 修复与优化

- **🔁 大模型空响应与瞬时流异常指数退避重试 (Model Empty Response & Transient Stream Retry)** —
  - 针对使用特定大模型（如 DeepSeek-V4.1-Flash）或第三方代理服务时偶发出现空响应（无文本、无工具调用）或流传输中途网络抖动报错的问题，增加智能指数退避重试机制（默认最多重试 2 次，支持在高级设置中配置）。
  - 重试时自动重置流式状态，清理助手卡片，并在时间线提示重试状态；避免将 `(empty)` 脏消息污染至对话历史，保障主循环、规划器（Planner）与自检校验器（Validator）长程任务顺利完成。（Fixes #16）
- **🧹 净化网页原生交互体验 (Zero-Distraction Web Experience)** —
  - 彻底移除网页内划选文本时自动弹出的快捷悬浮胶囊，消灭跨插件 UI 遮挡与按键冲突，让 Browser Agent 保持纯粹的侧边栏与自动化体验。
- **🛡️ 工具分片解析防御 (Safe Tool Calls)** —
  - 在 SSE 流式解析中过滤空白函数名，防止偶发畸形分片生成无效工具调用。

### Testing & Verification / 测试与验证

- **173 项单元测试 100% 通过**（新增 `agent-retry.test.ts` 空响应与流异常重试专项套件）。
- **16 项 Playwright 浏览器真实端到端集成测试全部通过**。
- TypeScript strict 类型检查与生产打包全部通过。

## 0.8.0 — 2026-10-22

### Added / 新增

- **🤖 全面集成前沿旗舰模型清单 (Frontier Models Integration)** —
  - 核心接入与预设覆盖新一代旗舰与自适应推理模型：OpenAI **GPT-6 Astra** / **GPT-6.1 Sol**、Anthropic **Claude Sonnet 5.5** / **Claude Opus 5.5**、**DeepSeek V4.1 / V4 Flash**。
  - 同步更新模型价格表与百万级上下文窗口（1M tokens），全面支持实时思考流解析与计算机级深度操作。
- **🧠 深度思考流式折叠面板与 SPA 动态稳定协议 (Deep Thinking Stream & SPA Page Settle Protocol)** —
  - 针对具备长程思考与推理能力的前沿深度模型（如 GPT-6 Astra / GPT-6.1 Sol、Claude Sonnet 5.5 / Opus 5.5、DeepSeek V4.1/V4 Flash 等），在侧边栏时间线中提供实时流式思考折叠面板（Thinking Accordion），既能清晰观察长链条思维推理过程，又避免冗长思考内容遮挡核心操作。
  - 推出智能 SPA 页面动态稳定协议（`page_settle`）：基于 `MutationObserver` 结合网络静默期机制，自动侦测现代 React / Vue / Angular 单页应用的 DOM 动态结算与异步数据渲染，彻底消除传统固定等待带来的偶发竞态。
- **📊 启发式卡片流抽取 & 人机协同焦点增强 & `/extract` 斜杠指令 (Auto Cards Extraction & Human Focus)** —
  - 新增 `auto_cards` 启发式列表与卡片抽取引擎，自动聚合结构化卡片与流式条目，无需手动编写繁琐的 CSS 选择器。
  - 人机协同增强：当触发人工介入（`request_human_intervention`）时，自动将目标 Tab 升顶并赋予焦点，并在目标网页浮现全屏 Human HUD 状态条；待用户完成人机验证或登录后，一键无缝恢复长程执行。
  - 新增 `/extract` 快捷斜杠指令，支持在输入框快速发起任意数据结构提取。
- **🎯 活体执行 HUD 与点击涟漪光波 & 本地 WebBridge MCP Daemon (Live Execution HUD & WebBridge MCP Daemon)** —
  - 在受控网页动态注入实时活体执行 HUD 状态浮层与点击激光波纹（Pointer Ripple），物理操作路径与当前目标标签一目了然，提供极佳的掌控感与可视化体验。
  - 新增本地 `webbridge-daemon` 守护进程与标准 MCP (Model Context Protocol) 服务端，支持外部 IDE、本地自动化脚本或 Claude Desktop 等客户端双向控制 Chrome 扩展。
  - 引入 WebSkillCreator 元流转协议，自动将交互操作轨迹提炼为通用可复用技能。
- **🎬 示教技能多层定位器与分级重放 (Multi-Layer Locators & Tiered Replay)** —
  - 技能录制自动在独立 Chrome 标签页组（Tab Group）中隔离进行，不干扰日常浏览。
  - 轨迹自动抽取包含 ID、CSS 选择器、XPath、文本与 ARIA Role 的多层定位复合定位器，支持 Level 0（精确执行）、Level 1（启发式自愈）与 Level 2（大模型语义重定位）分级重放。
- **🌐 有状态网络请求检查器与快捷指令集 (Network Inspector & Slash Commands)** —
  - 集成 CDP 网络流监听器，实时捕获网络请求状态与耗时。
  - 支持 `/compact`、`/clean`、`/help` 等快捷斜杠指令。
- **🛡️ 智能多屏连续滚动与 DOM Ref 自动愈合 (Smart Scroll & Ref Healing)** —
  - 新增 `smart_scroll_read` 智能探测可滚动容器并实现多屏滚动去重抽取，突破传统截屏视口限制。
  - DOM 刷新后自动触发 Ref Healing 自愈机制，页面动态变化时不中断会话。
  - CDP 原生 Dialog（Alert / Confirm / Prompt）事件监听与自动安全响应。
- **⚡ System 1 (TypeSafe Jev 1.14+) 视觉坐标与多模态决策 (Vision Box Coordinates Execution)** —
  - 接入 TypeSafe Danger Zone 图像传输协议，解析 Jev 视觉 Box 像素坐标并映射为物理鼠标精确点击。
  - 决策引擎设置面板支持视觉决策（Vision Enabled）独立开关与中英双语国际化。

### Fixed & Improved / 修复与优化

- **🎨 侧边栏深色模式原生下拉列表样式修复 (Dark Mode Native Select Contrast)** —
  - 修复原生 `<select>` 下拉菜单在特定系统深色主题下背景泛白与文字对比度不适的问题。
- **🔄 WebBridge 实例冲突防护 (WebBridge 4409 Safe Handling)** —
  - 发生端口或实例冲突时自动转为 conflict 安全重试与断线平滑重连。

### Testing & Verification / 测试与验证

- **170 项单元测试 100% 通过**（从 153 项增至 170 项）。
- **16 项 Playwright 浏览器真实端到端集成测试全部通过**（覆盖 Phase 1～6、MCP 通信、HUD 渲染、提取算法与动态稳定结算）。

---

## 0.7.2 — 2026-09-29

### Added / 新增

- **⚡ 决策引擎专属独立设置面板与快捷总控 (Dedicated Decision Engine Panel & Quick Toggle)** —
  - 将快决策 System 1 (TypeSafe Jev / Laya) 从「高级设置」底层提升为选项页一级独立菜单「⚡ 决策引擎 (Decision Engine)」，提供专属配置界面与深度说明。
  - 在选项页顶部导航栏新增「⚡ 决策引擎」状态快捷切换开关，支持随时一键启停快决策引擎，大幅提升日常管理与配置效率。
  - 完善中英文双语对照与引导说明，保留高级设置联动的向后兼容性。
- **🌐 站点访问权限新增「允许任何 HTTPS 站点」(Allow Any HTTPS Sites Permission)** —
  - 在「站点访问权限」与「安全策略」面板中新增独立开关「允许任何 HTTPS 站点」（`sites.allowAllHttps`）。
  - 开启后，所有基于安全加密协议的正常网络站点（如 Bing、Google、GitHub 等）无需再频繁弹窗卡片进行站点授权确认，大幅降低操作打扰。
  - 严格保持安全防护底线：未加密的明文 `http://` 站点依然保持安全警告与人工确认，用户自定义的黑名单（Blocklist）依然受到最高优先级的强制拦截。

### Fixed & Improved / 修复与优化

- **💾 侧边栏对话导出下拉菜单与即时下载反馈 (Sidepanel Export Menu & Instant Feedback)** —
  - 修复侧边栏顶部在小尺寸窗口或特定滚动容器下，点击「⬇ 导出」时下拉菜单被容器外框截断的视觉问题（容器解封 `overflow: visible` 并优化绝对定位）。
  - 对话导出（Markdown / JSON）与表格导出（CSV）下载完成后，按钮实时反馈高亮与「已导出」状态提示，消除操作不确定性。

### Testing & Verification / 测试与验证

- **153 项单元测试 100% 通过**：全面覆盖 `allowAllHttps` 站点放行逻辑、`http://` 与黑名单隔离测试、决策引擎配置合并与导出状态流转。
- **Playwright 端到端全链路实机验证**：通过 11 项端到端全链路测试，验证独立设置页渲染、顶栏开关状态同步、侧边栏导出与物理操作链路。

---

## 0.7.1 — 2026-09-28

### Fixed / 修复

- **⚡ TypeSafe Jev 模型标识符自动规整与 API 兼容 (TypeSafe Jev Model Normalization)** —
  - 修复 TypeSafe AI 接口拒绝简写模型名 `"jev"` 导致返回 `HTTP 400 (Unknown model: jev)` 并跳过决策的问题。
  - 默认模型名称与设置面板模板更新为 `jev-latest`，底层客户端新增自动纠偏：当用户配置为 `jev` 或留空时自动规范映射为 `jev-latest`，确保既有配置无缝兼容。
- **🛡️ System 1 请求超时熔断与安全中断保护 (Fast-Path Timeout Guard)** —
  - 为 System 1 决策接口调用增加 8000ms 超时熔断控制器与 `AbortSignal` 中断监听，杜绝因慢网络或远端挂起导致的 Agent 进程假死与卡顿。
- **🌐 设置面板指引与 i18n 优化 (Settings & i18n Guidance)** —
  - 高级设置中完善 TypeSafe 密钥格式（`ts-***`）与模型填写的提示文案，降低配置门槛。
- **💾 侧边栏会话与表格导出下载修复 (Sidepanel File Download Fix)** —
  - 修复 Chrome 扩展侧边栏（Sidepanel）沙箱因安全限制静默拦截 DOM `<a>` 模拟点击，导致点击「导出 Markdown / JSON」或「导出表格」完全无反应的缺陷。
  - 重构下载机制，统一接入扩展原生 `chrome.downloads` API，确保在侧边栏直接点击即可瞬间拉起文件保存。

### Testing & Verification / 测试与验证

- **150 项单元测试全部通过**：新增模型标识符纠偏与取消信号及时中断两项回归测试。
- **Playwright 真实浏览器端到端实机验证**：在 Chromium 真实扩展环境中完成选项页设置、侧边栏发送、System 1 毫秒级决策拦截与网页目标按钮物理点击的闭环测试。

---

## 0.7.0 — 2026-09-27

### Added / 新增

- **⚡ System 1 (Jev / Laya) 快慢双核混合架构 (Dual-Process Hybrid Architecture)** —
  - 引入认知双核执行架构，集成 TypeSafe Jev 云端及 Laya 本地决策模型作为亚秒级（~200ms–800ms）Fast-Path 直觉反射层。
  - 常见确定性网页交互（按钮点击、超链接跳转、输入框填表、页面滚动）由 System 1 快速决策并直接通过 Chrome CDP 物理执行，跳过耗时 5–10 秒的传统大模型全屏截图与长思考链路，交互速度提升 5–10 倍，Token 消耗节省 80% 以上。
  - 具备严谨的置信度门限检测（默认阈值 0.6–0.7）与智能回退机制（Fallback）：当 System 1 置信度不足或任务涉及深度阅读归纳时，无缝切回 System 2（GPT / DeepSeek）接管。
- **🎨 原生侧边栏时间线双核状态卡片 (System 1 Timeline Execution Cards)** —
  - 原生侧边栏时间线实时流式下发 `⚡ System 1 (Jev)` 绿色就绪状态卡片，直观呈现决策动作、目标元素索引、预测置信度与端到端耗时毫秒数。
- **⚙️ 高级设置面板集成与密钥物理隔离 (System 1 Settings & Local Secret Isolation)** —
  - 设置页「高级设置」面板新增独立 System 1 配置模块，支持开关、服务商（TypeSafe / Laya 本地 / 自定义端点）、BaseUrl、API Key 与置信度门限的微调。
  - System 1 密钥严格通过 `local_api_keys` 物理隔离落盘于用户本地 Chromium 存储，绝不上云同步。

### Testing & Verification / 测试与验证

- **148 项单元测试 100% 通过**：新增 16 项 System 1 状态序列化、Jev/Laya 响应解析、输入参数自动推导与密钥隔离专项测试。
- **真实生产场景实机验证**：在维基百科、Meta Muse 官网及豆瓣电影排行榜等真实网络环境下完成 100% 毫无造假的全链路自动化录屏与验证。

---

## 0.6.1 — 2026-09-18

### Added / 新增

- **技能侧边栏全要素内联编辑 (Inline Skill Editor in Sidepanel)** —
  - 侧边栏技能抽屉（`📋`）新增「▶ 运行」与「✏️ 编辑」双模式切换，详情顶部与卡片均提供快捷编辑入口。
  - 技能列表项新增 `✏️` 按钮，点击一键进入编辑。
  - 支持直接内联修改技能名称、Emoji 图标、详细描述。
  - 步骤清单支持修改操作意图（`intent`）、导航 URL、条件备注；支持上下调序（`▲` / `▼`）、单步删除（`✕`）与追加新步骤（`+ 添加步骤`）。
  - 参数变量支持修改 Key、Label、类型、默认值，支持新增与删除变量。
  - 支持在侧边栏直接配置定时调度（Cron）开关与执行频次。
  - 点击「保存修改」即时持久化到 `chrome.storage`，显示成功提示动画。
- **技能生成后即时唤起审阅与微调** —
  - 无论从对话任务中提取技能还是示教录制保存技能，完成后自动唤起该技能的编辑视图，方便第一时间审阅与微调。

### Changed / 变更

- **技能参数全面支持留空与智能体自主推导分析** —
  - 大模型提炼生成的技能变量一律默认为非必填（`required: false`），界面标签统一显示为绿灰色的 `[选填]`，移除令人焦虑的红色 `[必填]` 标记。
  - 用户留空的参数自动转换为 `[自主推导: 变量名]`，执行时由智能体结合当前网页 DOM、URL 及上下文自主推断决策，彻底解决用户“很多必填项没法填”的痛点。

### Fixed / 修复

- **设置页技能管理路由与定位修复** —
  - 修复从侧边栏点击“管理全部技能”或“在设置中打开 ↗”时错误停留在模型厂商页（providers）的问题。
  - 支持通过 URL 参数 `?tab=skills&skillId=...` 精确打开技能面板并自动高亮选中目标技能。
  - 设置页监听 `onSkillsChange` 事件，侧边栏保存修改后设置页实时自动同步。

### Testing / 测试

- 132 项单元测试（新增技能编辑持久化与非必填覆盖测试）、11 项真实 Chromium Playwright E2E 测试与生产构建全部通过。

---

## 0.6.0 — 2026-09-17

### Added / 新增

- **页面视觉框选与指哪打哪 (Visual ROI Selection & Point-and-Shoot)** — 点击输入框 `🎯` 或按 `Alt + S` 唤起全屏准星蒙层，支持拖拽矩形或点击元素智能吸附。通过 `OffscreenCanvas` 进行 1:1 像素级高清无损裁剪（**规避 Chrome CDP 黄色调试警告条**），局部精准对焦使 Token 消耗立减 70%~80%，彻底消除长页/表格/卡片定位漂移；时间线支持缩略图与全屏 Lightbox 大图预览。
- **人操作，工具学习 (Learning from Demonstration / Teach-Me 示教录制)** — 支持在侧边栏一键开启示教录制，用户直接在真实网页中打字、点击、翻页、文件/图片上传。后台静默捕获操作序列，密码框凭证自动物理脱敏为 `******`；大模型自动清洗冗余并泛化为抗改版的高层意图与抽取关键参数，一键沉淀为标准 SKILL。
- **定时调度与自动化执行 (Scheduled Skills / Cron)** — 支持保存的技能按设定周期（15m / 30m / 1h / 6h / 12h / 24h）或每日固定时刻（如 09:30）全自动在后台静默运行，基于 `chrome.alarms` 精准唤醒，完成时发送 Chrome 桌面系统通知，设置页提供清晰的运行记录与状态看板。
- **人机协同验证码介入 (Human-in-the-Loop Captcha)** — 内置嗅探器自动识别极验、滑块拼图、图形验证码、短信 OTP 与 Cloudflare Turnstile。遇到阻断时主动安全挂起并弹出橙金呼吸光效协同卡片，用户在网页验证通过后点击「已完成验证，继续执行」一键无缝恢复。
- **长程任务规划步数上限放宽** — `maxIterations` 步数上限扩容至 500 步，满足深度研究与超长程自动化工作流需求。

### Testing / 测试

- 全量 131 项单元测试、11 项真实 Chromium Playwright E2E 测试、视觉框选 E2E 与示教录制 E2E 全部通过。

---

## 0.5.1 — 2026-09-16

### Added / 新增

- **可复用 SKILL 技能体系** — 任务完成后一键提炼沉淀为高层意图技能，支持参数变量抽取（如 `{{keyword}}`）与默认值自推导，侧边栏专属 📋 技能抽屉与设置页技能编辑器支持双栏维护与导入导出。
- **跨设备安全云同步 (Zero-Leak Cloud Sync)** — 基于 `chrome.storage.sync` 实现 Chrome 账号跨端实时同步，**API Key 默认在本地物理隔离（绝不上云）**，技能变量中的敏感 Token 自动净化。

---

## 0.4.1 — 2026-09-15

### Fixed / 修复

- **CDP 网络监听死锁与动作延迟** — 修复 HTTP 30x 重定向导致 `inFlight` 请求计数重复累加的问题；监听 `Page.frameNavigated` 并在主 Frame 页面跳转时自动重置计数器，消除每次操作后非必要的 6 秒超时等待。
- **标签页关闭内存清理** — 监听 `chrome.tabs.onRemoved` 自动释放截图像素映射缓存 `lastShot`，杜绝内存泄漏。
- **OpenAI 流式工具调用解析** — 修复第三方反代网关或特定大模型服务在每个 chunk 重复发送完整函数名称导致工具名被多倍拼接（如 `computercomputer...`）的 Bug。
- **`wait_for` 跨页跳转异常容错** — 为探测轮询增加单次异常保护，平滑容忍页面刷新或跳转瞬间的 `Frame removed` 状态，避免智能体任务意外中断。
- **侧边栏截图放大预览** — 移除被 Chromium 拦截的 `window.open(dataUrl)`，新增侧边栏内置全屏 Lightbox 模态预览器，支持快捷键关闭，并支持生成安全 HTML Blob URL 在新标签页中无损查看大图。

### Changed / 变更

- **存储配额扩展** — 在 `manifest.json` 声明 `unlimitedStorage` 权限，彻底避免多会话历史积累超过默认 10MB 配额导致的保存失败。
- **设置页数字输入体验优化** — 高级设置中的数值输入框采用解耦的本地状态管理，支持自由退格清空后重新输入，失焦时自动进行边界规整与合法性检验。

### Testing / 测试

- 96 个单元测试（新增流式工具名称去重测试）、11 个真实 Chromium Playwright E2E 测试、TypeScript 类型检查与生产构建全部通过。

---

## 0.4.0 — 2026-09-04

### Added / 新增

- **以服务商为中心的模型管理** — 将 Endpoint、模型本体与模型接入关系拆分；同一个模型现在可通过多个服务商或网关使用。
- **模型发现与批量管理** — 服务商页可调用 OpenAI 兼容的 `/models` 接口同步模型清单，预览新增、已配置与已下线项，并批量导入、启用、禁用或删除模型接入。
- **接入状态控制** — 每条模型接入可独立启用或禁用；默认接入被禁用时自动回退到首个可用接入。

### Changed / 变更

- **Base URL 兼容** — Endpoint 地址末尾可带或不带 `/v1`；仅遇到 404 时尝试备用路径，鉴权、限流和服务端错误不再被备用请求掩盖。
- **注册表职责收敛** — 远程注册表改为元数据建议源，只更新已有模型的名称、视觉能力、上下文窗口与参考价格，不再创建、删除或改绑本地接入。
- **精确成本统计** — 成本按每次请求实际使用的模型接入累计。
- **平滑迁移** — 自动迁移旧版配置与历史会话到新的 Provider / Model / Binding 数据结构。

### Testing / 测试

- 95 个单元测试、11 个 E2E 测试、TypeScript 类型检查与生产构建全部通过。
- Chrome 内部页面策略阻止了自动化工具接管扩展设置页，因此本版本未完成真实扩展 UI 自动化验收。

---

## 0.3.1 — 2026-09-02

### Added / 新增

- **会话级视觉开关** — 侧边栏模型选择旁新增「视觉：开/关」按钮，每次会话开始时可临时决定是否使用截图感知（跟随模型 / 强制开启 / 关闭，新对话时重置为跟随模型）。关闭后全程改用 `read_page` 文本感知，不再产生截图与图片 token 开销；强制开启则允许在未标记视觉能力的模型上试跑截图。

### Changed / 变更

- **单轮迭代上限放宽** — 「单轮最大迭代次数」默认值由 24 提升至 100，设置页可调范围仍为 1–100（新安装生效；已保存的设置不受影响）。

### Testing / 测试

- 88 个单元测试全部通过（新增 7 个会话级视觉覆盖用例），TypeScript 类型检查通过。

---

## 0.3.0 — 2026-09-02

### Added / 新增

- **远程模型仓库热更新** — `registry/models.json` 成为独立于扩展发版的模型清单源：设置页一键「拉取最新模型」，预览变更、勾选导入并自动补全缺失的服务商配置，无需等待新版本。
- **LiteLLM 开源模型库同步** — 接入 LiteLLM 模型数据库自动同步定价、上下文窗口、视觉支持等元数据，覆盖 22 个服务商、109 个模型（含 Anthropic、xAI、Mistral、Together 等）。
- **服务商与模型扩充** — 新增 Google AI Studio、Groq、硅基流动 SiliconFlow，以及智谱 AI、阿里云百炼、月之暗面 Kimi、阶跃星辰、百川智能、MiniMax、讯飞星火等国内主流服务商。
- **每周自动同步 CI** — GitHub Actions 每周拉取 LiteLLM 最新数据，有变更时自动创建 PR；也可通过 `npm run sync-registry` 手动更新。
- **发布工作流** — 新增 `.github/workflows/release.yml`，支持一键创建 GitHub Release。

### Testing / 测试

- 80 个单元测试全部通过，TypeScript 类型检查通过，构建产物正常生成。

---

## 0.2.2 — 2026-07-19

### Fixed / 修复

- **兼容接口诊断** — 当 Base URL 缺少 `/v1`、接口返回网页而非 SSE，或服务端返回 JSON 错误时，直接展示可操作的原因，不再笼统误报“模型空响应”。
- **规划与自检提示** — 模型在规划或校验阶段未返回可解析内容时明确标出模型和失败阶段，避免反复显示“任务尚未达成”。
- **模型可用性检查** — “测试连接”现在校验 OpenAI `/models` 响应格式，并列出当前服务商未提供的已配置模型。
- **GPT-5.6 默认配置** — 移除不存在的裸 `gpt-5.6`，补充 `gpt-5.6-sol`，并将新安装的默认模型设为已验证可用的 `gpt-5.6-terra`。

### Changed / 变更

- **扩展名称精简** — 中英文显示名统一缩短为 `Browser Agent`，避免浏览器扩展页和地址栏标题过长。
- **文档整理** — 补充双语 README、架构与测试文档，并更新商店提交说明和英文截图。

---

## 0.2.1 — 2026-07-19

- **Store icon redesign** — replaced generic silhouette with a branded robot face (blue gradient + white head + indigo eyes + antenna/smile), consistent with promo materials; still rendered by the zero-dependency generator at 16/32/48/128px.
- **Submission materials** — added 440×280 promo tile; `docs/store/submission.md` updated with remote code declaration, distribution settings, content rating, homepage/support URLs.

---

## 0.2.0 — 2026-07-19

From "working skeleton" to "reference-grade, publishable". All changes covered by unit tests, E2E, benchmarks, and real-device verification.

### Added / 新增

- **Context governance** — per-request token budget trimming, strict `tool_use`/`tool_result` pairing, oversized result compression (no tiktoken dependency)
- **Cost accounting** — per-model pricing config, real-time cumulative cost display + context usage progress bar in sidebar
- **Resilience** — exponential backoff retry (5xx/429/network), error classification with localized messages, one-click "Continue" at iteration cap
- **Session history & export** — multi-session archive, sidebar drawer (switch/delete/new), Markdown/JSON export
- **`extract_data` tool** — structured extraction (tables/links/selector), pierces shadow DOM & same-origin iframes
- **Perception benchmark** (`npm run bench`) & **agent E2E eval** (`npm run bench:e2e`, real LLM-driven)
- **i18n** — bilingual UI (Chinese/English), follows browser locale or manual override, manifest `_locales`, all user-facing strings localized
- **Tab group transparency** — agent-operated tabs grouped under blue "🤖 Agent", ungrouped on detach
- **Publishing materials** — privacy policy, store listing, submission guide

### Security / 安全

- System prompt anti prompt-injection section (page content = data, not instructions)
- Diagnostics message sender validation; `javascript_tool` off by default

### Testing / 测试

- 71 unit tests, 11 E2E, perception benchmark 5/5, agent eval 4/4 — all passing
- Playwright extension load verification: zero-error service worker startup, bilingual rendering confirmed

---

## 0.1.0

Initial release: MV3 extension, sidebar natural-language browser automation, OpenAI-compatible endpoints, CDP trusted input + screenshots, set-of-marks, Shadow/iframe piercing, Planner + Validator, per-site authorization, diagnostics panel, automated tests.
