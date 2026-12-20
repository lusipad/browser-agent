# Privacy Policy / 隐私政策

_Last updated / 最后更新 2026-12-20_

---

## English

Browser Agent ("the extension") is an AI browser agent that runs in the Chrome sidebar. This policy explains what data the extension processes.

**The extension has no developer backend. Your model settings, voice selection and approved site actions determine which services process your data.**

### Data Processed

| Data | Purpose | Storage |
|---|---|---|
| API keys | Call configured model endpoints | Local by default. Keys sync only if you enable key sync. |
| Conversations & session history | Display and resume conversations | Local only (`chrome.storage.local` / `session`) |
| Authorized page content, screenshots and tool results | Decide and verify actions | May appear in local sessions, history or exports |
| Microphone audio | Recognize speech while you enable listening | The extension processes clips in memory. It does not save recordings. |
| Voice commands | Start or change tasks | Submitted task text follows the same rules as typed messages |
| Site authorization records | Enforce per-site permission policy | Local only (`chrome.storage.local`) |

### Where Data Goes

- Model requests go directly from the extension to the endpoints you configure. Enabling System 1 can send page text, element labels, ordinary field values and recent actions to a separate decision service. Its vision option can also send a viewport screenshot. Decido-Web uses text and DOM data only. The primary model may still receive page data for fallback and verification.
- **WebMCP** is off by default. On authorized sites, the primary model may see your request, the site origin and tool definitions before you confirm a call. Confirmation sends the displayed arguments to the page. The model may receive the result for summarization. The site controls the effects of its tools.
- **Local vision** is off by default. Target location sends a viewport screenshot, the goal and recent actions to your selected loopback service. Local selection questions and cropped images go directly to that service and stay out of subsequent model messages. They can appear in local session history. Other model settings remain independent.
- **Voice** starts only after you turn on the microphone. Local Whisper sends speech segments to `127.0.0.1:18182`. On-device recognition uses a browser language pack. Choosing the browser service may send audio to an online provider. The local modes never switch to the online option automatically. Submitted transcripts can reach your configured models.
- **Two-way voice** keeps the mic active while new replies play aloud. Anyone nearby may hear them. Output uses an installed local voice. Only when you select Local Whisper and no compatible browser voice is available can speech text go to the optional Windows synthesizer at `127.0.0.1:18182`. The helper generates audio in memory. Use headphones to limit sound leaking back into the mic. Turn off the mic to end listening and playback.
- **The model provider's own privacy policy applies** to data sent to them. Review your provider's terms.
- The extension sends no data to the extension author or to third-party analytics or advertising services.

### What the Extension Does NOT Do

- ❌ No telemetry, usage statistics, or crash analytics
- ❌ No ads, trackers, or third-party SDKs
- ❌ Does not upload your API key, browsing history, or page content to any developer server
- ❌ Does not read or operate on pages you haven't authorized

### Your Controls

- **Per-site authorization**: each site requires your approval before any interaction
- **Financial blocklist**: banks, payment, exchanges pre-blocked (configurable)
- **Sensitive confirmations**: password input, JS execution, file upload require per-action approval
- **`javascript_tool` off by default**: must be explicitly enabled in Advanced settings
- **Delete anytime**: remove sessions in the history drawer; uninstalling clears all local data

### Data Retention

Session data stays in browser storage. Chrome Sync can copy settings and skills across devices. Deleting local data does not delete records held by a model provider.

### Contact

This extension is open source: <https://github.com/lusipad/browser-agent>. File an issue for questions or concerns.

---

## 中文

Browser Agent（下称"本扩展"）是一个在浏览器侧边栏运行的 AI 浏览器智能体。本政策说明本扩展处理哪些数据。

**本扩展没有开发者后端。模型配置、语音识别方式和你批准的网站操作决定哪些服务会处理数据。**

### 处理的数据

| 数据 | 用途 | 存放位置 |
|---|---|---|
| API Key | 调用配置的模型接口 | 默认保存在本机，主动开启密钥同步后才随配置同步 |
| 对话内容、会话历史 | 展示与续接对话 | 仅本机 `chrome.storage.local` / `session` |
| 已授权页面的内容、截图与工具结果 | 决策和校验 | 可能出现在本地会话、历史记录和导出文件中 |
| 麦克风音频 | 开启聆听后用于语音识别 | 扩展在内存处理片段，不保存录音 |
| 语音指令 | 下达任务或改口 | 已提交的任务文字与键入的消息采用同一留存规则 |
| 站点授权记录 | 执行逐站授权策略 | 仅本机 `chrome.storage.local` |

### 数据发往哪里

- 浏览器直接向你配置的模型端点发起请求。开启 System 1 后，页面文本、元素名称、普通字段值和近期动作也可能发送给独立的决策服务。开启决策视觉时还可能发送视口截图。Decido-Web 仅接收文字和 DOM 信息。回退和校验仍可能将页面数据发送给主模型。
- **WebMCP** 默认关闭。在已授权的网站上，主模型可以在你确认调用前收到任务、网站来源和工具定义。确认后，扩展把展示的参数交给网页，可将结果送给主模型归纳。工具的实际效果由网站决定。
- **本地视觉** 默认关闭。定位目标会把视口截图、目标和近期操作发给所选的本机回环服务。本机框选的图片和问题只交给该服务，图片、问题和回答不加入后续模型对话，但可能保存在本地会话中。其他模型仍按各自配置工作。
- **语音** 需主动开启麦克风。本机 Whisper 将语音分段发送到 `127.0.0.1:18182`。浏览器设备端使用离线语言包。选择「浏览器服务」后，浏览器可能将音频发送到在线服务。两种本地方式不会自动改用在线识别。已提交的转写文本可能发给所选模型。
- **全双工对话** 会在朗读新回复时保持聆听，旁人可能听到回答。播报使用本机音色。仅当选择「本机 Whisper」且浏览器缺少对应的本机音色时，待朗读的文字才会交给 `127.0.0.1:18182` 上可选的 Windows 合成服务，音频在内存中生成。建议佩戴耳机，减少扬声器回声。关闭麦克风会同时停止聆听和播放。
- **对发送到大模型服务的数据，适用该服务商自己的隐私政策。**
- 本扩展不会把数据发送给开发者、第三方统计服务或广告服务。

### 本扩展不做什么

- ❌ 不收集遥测、使用统计或崩溃分析
- ❌ 不含广告、追踪器或第三方 SDK
- ❌ 不上传 API Key、浏览历史或页面内容到开发者服务器
- ❌ 不在未授权的站点上读取或操作页面

### 你的控制权

- **逐站授权**：每个站点首次被操作前需你批准
- **金融黑名单**：银行、支付、交易所预置禁止（可配置）
- **敏感确认**：密码输入 / JS 执行 / 文件上传需逐次确认
- **`javascript_tool` 默认关闭**：需在「高级」显式开启
- **随时删除**：在历史抽屉中删除会话；卸载扩展清除全部本机数据

### 数据留存

会话数据保存在浏览器中。Chrome 同步可在设备间复制配置和技能。删除本地数据不会删除模型服务商已保留的记录。

### 联系方式

本扩展为开源项目：<https://github.com/lusipad/browser-agent>。问题或疑虑请在仓库提交 Issue。

---

_本扩展按"现状"提供。你需自行对配置的第三方大模型服务及其数据处理负责。_

_This extension is provided "as is". You are responsible for the third-party model services you configure and their data handling._
