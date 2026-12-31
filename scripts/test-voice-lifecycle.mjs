// 网页版语音输入生命周期回归：异步取消、识别中止、会话释放与隐藏控件的可访问性。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Windows 上 core.autocrlf=true 时工作区是 CRLF；断言和注入都基于 LF 源码。
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
// 仅测试副本暴露闭包里的状态机与组件；生产模块的导出保持不变。
const instrumented = source.replace(marker, () => [
  'return {',
  '  VoiceControls,',
  '  __voiceTest: {',
  '    state, startVoice, finishVoice, cancelVoice,',
  '    setSpeech(service) {',
  '      voiceService = service;',
  '      voiceCatalog = null;',
  '      state.voice.service = !!service;',
  '      if (!service) state.voice.catalogUsable = false;',
  '    },',
  '    session() { return voiceSession; },',
  '    setFrame(frame) { element = frame; },',
  '  },',
  '};',
].join('\n'));

const CATALOG = {
  ok: true,
  value: {
    selection: { providerId: 'sensevoice-local', language: 'zh' },
    providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
    maxDurationSeconds: 120,
    maxAudioBytes: 4 * 1024 * 1024,
  },
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('等待语音状态机推进超时');
}

class FakeMediaRecorder {
  constructor(stream) {
    this.stream = stream;
    this.state = 'inactive';
    this.mimeType = 'audio/webm';
    this.ondataavailable = null;
    this.onstop = null;
    this.onerror = null;
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    if (typeof this.ondataavailable === 'function') {
      this.ondataavailable({ data: new Blob(['voice']) });
    }
    if (typeof this.onstop === 'function') this.onstop();
  }
}

class FakeAudioContext {
  constructor() {
    this.state = 'running';
  }

  createAnalyser() {
    return { fftSize: 0, smoothingTimeConstant: 0, getFloatTimeDomainData() {} };
  }

  createMediaStreamSource() {
    return { connect() {} };
  }

  async decodeAudioData() {
    return { duration: 0.01 };
  }

  close() {
    this.state = 'closed';
    return Promise.resolve();
  }
}

class FakeOfflineAudioContext {
  constructor() {
    this.destination = {};
  }

  createBufferSource() {
    return { buffer: null, connect() {}, start() {} };
  }

  async startRendering() {
    return { getChannelData: () => new Float32Array(160) };
  }
}

function createReactHarness() {
  let hookIndex = 0;
  let useStateCount = 0;
  let initialComposer = null;
  const slots = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore(subscribe, getSnapshot) {
      return getSnapshot();
    },
    useRef(initial) {
      const index = hookIndex++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = hookIndex++;
      if (!(index in slots)) {
        slots[index] = initial === null && useStateCount === 0 && initialComposer
          ? initialComposer
          : (typeof initial === 'function' ? initial() : initial);
      }
      useStateCount += 1;
      const setState = next => {
        slots[index] = typeof next === 'function' ? next(slots[index]) : next;
      };
      return [slots[index], setState];
    },
    useEffect() {},
  };
  return {
    React,
    setComposer(composer) {
      initialComposer = composer;
    },
    resetHooks() {
      hookIndex = 0;
      useStateCount = 0;
    },
  };
}

function createHarness() {
  const react = createReactHarness();
  const timers = new Map();
  let nextTimer = 1;
  const tracks = [];
  const inserted = [];
  const control = {
    getUserMedia: async () => {
      throw new Error('测试未配置 getUserMedia');
    },
  };
  const window = {
    __ModuleLoader__: { load: definition => { api = definition.factory(() => react.React); } },
    AudioContext: FakeAudioContext,
    innerWidth: 1280,
    devicePixelRatio: 1,
  };
  const sandbox = {
    window,
    document: { documentElement: { dataset: {} } },
    location: { href: 'https://chat.deepseek.com/' },
    navigator: {
      mediaDevices: {
        getUserMedia: (...args) => control.getUserMedia(...args),
      },
    },
    MediaRecorder: FakeMediaRecorder,
    AudioContext: FakeAudioContext,
    OfflineAudioContext: FakeOfflineAudioContext,
    AbortController,
    Blob,
    btoa,
    URL,
    setTimeout(fn, ms) {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval() {
      return 0;
    },
    clearInterval() {},
  };
  let api;
  vm.runInNewContext(instrumented, sandbox);
  assert.ok(api && api.__voiceTest, 'client.js 应当完成模块加载并暴露测试状态机');
  const env = {
    api,
    t: api.__voiceTest,
    react,
    control,
    timers,
    tracks,
    inserted,
    getUserMediaCalls: 0,
    makeStream() {
      const track = { stopped: 0, stop() { this.stopped += 1; } };
      const stream = {
        getTracks: () => [track],
      };
      tracks.push({ track, stream });
      return stream;
    },
    stoppedCount() {
      return tracks.reduce((sum, item) => sum + item.track.stopped, 0);
    },
    renderControls(composer = null) {
      react.setComposer(composer);
      react.resetHooks();
      return api.VoiceControls();
    },
  };
  return env;
}

function speechWith(overrides = {}) {
  return {
    catalog: async () => CATALOG,
    transcribe: async () => ({ ok: true, value: { text: '' } }),
    ...overrides,
  };
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function findByProp(tree, name) {
  const found = [];
  walk(tree, node => {
    if (Object.prototype.hasOwnProperty.call(node.props, name)) found.push(node);
  });
  return found;
}

function configureUi(env, mode, voice) {
  Object.assign(env.t.state, {
    mode,
    bridge: 'ok',
    phase: 'ready',
    mask: false,
  });
  Object.assign(env.t.state.voice, {
    service: true,
    catalogUsable: true,
    phase: 'idle',
    message: '',
    error: false,
    ...voice,
  });
}

const COMPOSER = {
  href: 'https://chat.deepseek.com/',
  x: 1005,
  y: 368,
  w: 34,
  h: 34,
  color: '#5f6368',
  theme: 'light',
};

test('语音目录加载期间取消：不再申请麦克风，迟到目录不会启动录音', async () => {
  const env = createHarness();
  const catalog = deferred();
  env.t.setSpeech(speechWith({ catalog: () => catalog.promise }));
  env.control.getUserMedia = async () => {
    env.getUserMediaCalls += 1;
    return env.makeStream();
  };

  const starting = env.t.startVoice();
  env.t.cancelVoice();
  catalog.resolve(CATALOG);
  await starting;

  assert.equal(env.getUserMediaCalls, 0);
  assert.equal(env.t.session(), null);
  assert.equal(env.t.state.voice.phase, 'idle');
  assert.equal(env.stoppedCount(), 0);
});

test('等待麦克风授权期间取消：授权到达后立即关闭轨道', async () => {
  const env = createHarness();
  const permission = deferred();
  env.t.setSpeech(speechWith());
  env.control.getUserMedia = () => {
    env.getUserMediaCalls += 1;
    return permission.promise;
  };

  const starting = env.t.startVoice();
  await waitFor(() => env.getUserMediaCalls === 1);
  assert.equal(env.t.state.voice.phase, 'requesting');
  env.t.cancelVoice();
  const stream = env.makeStream();
  permission.resolve(stream);
  await starting;

  assert.equal(env.getUserMediaCalls, 1);
  assert.equal(env.t.session(), null);
  assert.equal(env.t.state.voice.phase, 'idle');
  assert.equal(env.stoppedCount(), 1);
});

test('识别阶段取消：保留会话的中止器真正中止请求，迟到结果不会插入', async () => {
  const env = createHarness();
  const transcribe = deferred();
  let signal = null;
  env.t.setSpeech(speechWith({
    transcribe: (request, requestSignal) => {
      signal = requestSignal;
      return transcribe.promise;
    },
  }));
  env.control.getUserMedia = async () => env.makeStream();
  env.t.setFrame({
    async executeJavaScript(code) {
      env.inserted.push(code);
      return { ok: true };
    },
  });

  await env.t.startVoice();
  const session = env.t.session();
  assert.ok(session, '录音阶段应持有会话');
  assert.equal(env.t.state.voice.phase, 'recording');

  const finishing = env.t.finishVoice();
  await waitFor(() => signal !== null);
  assert.equal(env.t.state.voice.phase, 'transcribing');
  assert.equal(env.t.session(), session, '识别阶段必须保留会话供取消');
  assert.equal(signal.aborted, false);
  assert.equal(env.stoppedCount(), 1, '结束录音后应先释放麦克风');

  env.t.cancelVoice();
  assert.equal(signal.aborted, true);
  assert.equal(env.t.session(), null);
  assert.equal(env.t.state.voice.phase, 'idle');
  assert.ok(env.stoppedCount() >= 1);

  transcribe.resolve({ ok: true, value: { text: '迟到结果不应写入' } });
  await finishing;
  assert.equal(env.inserted.length, 0);
  assert.equal(env.t.state.voice.phase, 'idle');
  assert.equal(env.t.session(), null);
});

test('正常识别：结果插入输入框后释放会话与提示计时器', async () => {
  const env = createHarness();
  let signal = null;
  env.t.setSpeech(speechWith({
    transcribe: async (request, requestSignal) => {
      signal = requestSignal;
      return { ok: true, value: { text: '你好' } };
    },
  }));
  env.control.getUserMedia = async () => env.makeStream();
  env.t.setFrame({
    async executeJavaScript(code) {
      env.inserted.push(code);
      return { ok: true };
    },
  });

  await env.t.startVoice();
  assert.ok(env.t.session());
  const finishing = env.t.finishVoice();
  assert.equal(env.t.state.voice.phase, 'transcribing');
  await finishing;

  assert.ok(signal);
  assert.equal(signal.aborted, false);
  assert.equal(env.inserted.length, 1);
  assert.ok(env.inserted[0].includes('"你好"'), '只应把识别文字传给网页写入脚本');
  assert.equal(env.t.state.voice.phase, 'feedback');
  assert.equal(env.t.state.voice.message, '已插入 2 字');
  assert.equal(env.t.session(), null);
  assert.equal(env.stoppedCount(), 1);
  assert.equal(env.timers.size, 1, '只应剩下提示自动消失的计时器');
  env.t.cancelVoice();
  assert.equal(env.timers.size, 0);
});

test('主框架站内导航（did-navigate-in-page）会取消当前语音操作', () => {
  const start = source.indexOf("view.addEventListener('did-navigate-in-page'");
  const end = source.indexOf("view.addEventListener('did-fail-load'", start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  const mainFrameGuard = handler.indexOf('if (!event || event.isMainFrame !== true) return;');
  const cancel = handler.indexOf('cancelVoice();');
  assert.ok(mainFrameGuard >= 0, '子框架导航不应触发取消');
  assert.ok(cancel > mainFrameGuard, '主框架站内导航必须取消录音/识别');
});

test('可访问性：仅聊天模式且语音可用时按钮可聚焦，工作中标记忙碌', () => {
  const env = createHarness();
  configureUi(env, 'chat', { phase: 'idle' });
  let tree = env.renderControls(COMPOSER);
  let wrapper = findByProp(tree, 'data-chat-mode-voice')[0];
  let button = findByProp(tree, 'data-chat-mode-voice-button')[0];
  assert.equal(wrapper.props.inert, false);
  assert.equal(wrapper.props['aria-hidden'], undefined);
  assert.equal(button.props.disabled, false);
  assert.equal(button.props.tabIndex, 0);
  assert.equal(button.props['aria-busy'], undefined);
  assert.equal(button.props['aria-disabled'], undefined);

  configureUi(env, 'chat', { phase: 'recording' });
  tree = env.renderControls(COMPOSER);
  button = findByProp(tree, 'data-chat-mode-voice-button')[0];
  assert.equal(button.props.disabled, false);
  assert.equal(button.props.tabIndex, 0);
  assert.equal(button.props['aria-label'], '停止语音输入');
  assert.equal(button.props['aria-busy'], undefined);

  for (const phase of ['requesting', 'transcribing']) {
    configureUi(env, 'chat', { phase });
    tree = env.renderControls(COMPOSER);
    wrapper = findByProp(tree, 'data-chat-mode-voice')[0];
    button = findByProp(tree, 'data-chat-mode-voice-button')[0];
    assert.equal(wrapper.props.inert, false);
    assert.equal(button.props.disabled, false, '工作中保留焦点，结束后仍可用键盘停止');
    assert.equal(button.props.tabIndex, 0);
    assert.equal(button.props['aria-busy'], 'true', phase + ' 应被读屏识别为忙碌');
    assert.equal(button.props['aria-disabled'], 'true', phase + ' 不应响应重复激活');
  }
});

test('可访问性：语音不可用或工作模式时淡出但不可 Tab / 读屏 / 点击', () => {
  const env = createHarness();

  configureUi(env, 'chat', { service: false, catalogUsable: false, phase: 'feedback', message: '语音输入尚未就绪' });
  let tree = env.renderControls(COMPOSER);
  let wrapper = findByProp(tree, 'data-chat-mode-voice')[0];
  let button = findByProp(tree, 'data-chat-mode-voice-button')[0];
  assert.equal(wrapper.props.style.opacity, 0);
  assert.equal(wrapper.props.inert, true);
  assert.equal(wrapper.props['aria-hidden'], 'true');
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.tabIndex, -1);
  assert.equal(button.props.style.pointerEvents, 'none');

  configureUi(env, 'work', { phase: 'idle' });
  tree = env.renderControls(COMPOSER);
  wrapper = findByProp(tree, 'data-chat-mode-voice')[0];
  button = findByProp(tree, 'data-chat-mode-voice-button')[0];
  assert.equal(wrapper.props.style.opacity, 1, '工作模式保留节点让潮汐动画带走');
  assert.equal(wrapper.props.inert, true);
  assert.equal(wrapper.props['aria-hidden'], 'true');
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.tabIndex, -1);
});
