import type { LiveState } from '../shared/types';
import type { LocalSpeechOptions } from './localSpeech';

const simplified: Record<string, string> = {
  請: '请', 暫: '暂', 繼: '继', 續: '续', 務: '务', 執: '执', 認: '认', 確: '确',
  權: '权', 訪: '访', 問: '问', 許: '许', 發: '发', 傳: '传', 刪: '删', 購: '购',
  買: '买', 轉: '转', 帳: '账', 賬: '账', 碼: '码', 驗: '验', 關: '关', 閉: '闭',
  麥: '麦', 風: '风', 聽: '听', 寫: '写', 來: '来', 語: '语', 單: '单', 別: '别', 點: '点', 擊: '击',
  藍: '蓝', 鈕: '钮', 這: '这', 樣: '样', 紹: '绍', 釋: '释', 麼: '么', 開: '开', 頁: '页', 網: '网',
};

export function normalizeSpeech(text: string) {
  return text.normalize('NFKC').trim().toLowerCase().replace(/[。,.!?、;:…\s]+$/u, '')
    .replace(/\p{Script=Han}/gu, c => simplified[c] ?? c);
}

/** 只有明确的对话才省略浏览器工具。提到当前页面或操作的请求保留原执行路径。 */
export function isVoiceChat(text: string) {
  const t = normalizeSpeech(text);
  if (/网页|页[面签]|网站|当前|这里|浏览器|屏幕|画布|按[钮键]|链接|选项卡|标签|搜索|查[询找]|打开|关闭|切换|点击|单击|选择|勾选|输入|填写|滚动|截图|下载|复制|提取|提交|订单|天气|最新|实时|价格|https?:\/\//.test(t)) return false;
  if (/\b(?:browser|page|site|website|screen|tab|current|order|find|search|click|tap|press|open|close|fill|select|button|link|scroll|download|type|navigate|latest|weather|price)\b/.test(t)) return false;
  return /^(?:你好|您好|谢谢|早上好|晚安|hello\b|hi\b|thanks?\b|please (?:explain|tell)|tell me|explain|what |when |where |who |why |how |can you tell)|介绍|解释|有哪|在哪|什么|怎么|如何|谁|讲[一讲个]|举个例子|再说一遍|接着说|呢$/.test(t);
}

/** 只路由整句控制词。语音没有批准权限或确认预览的通道。 */
export function voiceAction(text: string, phase: LiveState['phase']) {
  const value = normalizeSpeech(text);
  const command = value.replace(/^(?:请|please\s+)/, '').trim();
  if (/^(?:别说了|停止朗读|停止播报|stop (?:talking|speaking|reading))$/.test(command)) return 'quiet';
  if (/^(?:关闭麦克风|停止(?:语音|听写|监听)|stop listening|mute microphone)$/.test(command)) return 'close';
  if (/^(?:停止(?:任务|执行)?|终止(?:任务|执行)?|取消任务|(?:别|不要)(?:点(?:击)?|执行|继续)了?|stop(?: task| now| clicking)?|cancel task)$/.test(command)) return phase === 'idle' ? 'close' : 'stop';
  if (/^(?:暂停(?:任务)?|等一下|pause(?: task)?)$/.test(command)) return phase === 'idle' ? 'ignore' : 'pause';
  if (/^(?:我来(?:接管)?|接管|take over|takeover)$/.test(command)) return phase === 'idle' ? 'ignore' : 'takeover';
  if (/^(?:继续(?:任务)?|恢复(?:任务)?|resume(?: task)?|continue)$/.test(command)) {
    return phase === 'paused' || phase === 'takeover' ? 'resume' : 'ignore';
  }
  if (!command || /^(?:好[的啊]?|是的?|可以|确认(?:执行)?|批准|同意|授权|允许(?:访问|一次)?|yes|ok(?:ay)?|approve|confirm(?: execution)?|allow(?: once)?|go ahead)$/.test(command)) return 'ignore';
  if (/^\/|付款|支付|购买|下单|删除|清空|提交|发送|发布|上传|转账|授权|允许|批准|同意|确认|密码|验证码|\b(?:pay|buy|purchase|order|delete|remove|erase|submit|send|publish|upload|transfer|authorize|allow|approve|confirm|password)\b/.test(value)) return 'review';
  return 'send';
}

interface BrowserRecognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onstart: () => void;
  onspeechstart: () => void;
  onerror: (event: { error: string }) => void;
  onend: () => void;
  onresult: (event: { resultIndex: number; results: SpeechRecognitionResultList }) => void;
  start(): void;
  abort(): void;
}
type Recognizer = {
  new(): BrowserRecognizer;
  available?(opts: { langs: string[]; processLocally: boolean }): Promise<string>;
  install?(opts: { langs: string[]; processLocally: boolean }): Promise<boolean>;
};

function browserSpeech() {
  const speech = window as Window & { SpeechRecognition?: Recognizer; webkitSpeechRecognition?: Recognizer };
  return speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
}

export async function installSpeechPack(lang: string): Promise<boolean> {
  try {
    return !!await browserSpeech()?.install?.({ langs: [lang], processLocally: true });
  } catch {
    return false;
  }
}

/** 浏览器和端侧识别共享同一事件协议，端侧不可用时不隐式转发至在线服务。 */
export function startBrowserSpeech(options: LocalSpeechOptions, localOnly: boolean): () => void {
  const Engine = browserSpeech();
  let current: BrowserRecognizer | undefined;
  let stopped = false;
  let restarts = 0;
  let timer: number | undefined;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    current?.abort();
  }
  function fail(code: string) {
    if (stopped) return;
    stop();
    options.onError(code);
  }
  async function listen() {
    if (stopped) return;
    if (!Engine) return fail('unsupported');
    try {
      const engine = new Engine();
      if (localOnly) {
        if (!('processLocally' in engine) || !Engine.available) return fail('language-not-supported');
        const availability = await Engine.available({ langs: [options.lang], processLocally: true });
        if (stopped) return;
        if ((availability === 'downloadable' || availability === 'downloading') && Engine.install) return fail('need-pack');
        if (availability !== 'available') return fail('language-not-supported');
        engine.processLocally = true;
      }
      current = engine;
      const active = () => !stopped && current === engine;
      let consumed = 0;
      engine.lang = options.lang;
      engine.continuous = true;
      engine.interimResults = true;
      engine.onstart = () => { if (active()) options.onReady(); };
      engine.onspeechstart = () => { if (active()) options.onSpeechStart?.(); };
      engine.onresult = event => {
        if (!active()) return;
        restarts = 0;
        let interim = '';
        let final = '';
        for (let i = Math.max(consumed, event.resultIndex); i < event.results.length; i++) {
          const part = event.results[i];
          if (part.isFinal) {
            consumed = i + 1;
            final += part[0].transcript;
          } else interim += part[0].transcript;
        }
        if (final.trim()) options.onFinal(final.trim());
        if (interim && active()) options.onInterim?.(interim);
      };
      engine.onerror = e => {
        if (active() && e.error !== 'no-speech') fail(e.error);
      };
      engine.onend = () => {
        if (!active()) return;
        current = undefined;
        if (++restarts > 2) return fail('no-speech');
        timer = window.setTimeout(listen, 300);
      };
      engine.start();
    } catch {
      fail(localOnly ? 'language-not-supported' : 'unavailable');
    }
  }
  void listen();
  return stop;
}
