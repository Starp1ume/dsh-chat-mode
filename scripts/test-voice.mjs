// 聊天模式网页版语音输入回归：复用官方语音服务（惰性挂接）、WAV 编码、按钮定位与网页脚本。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Windows 上 core.autocrlf=true 时工作区是 CRLF；涉及多行断言的源码先统一成 LF。
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(
  marker,
  'return { encodeVoiceWave, voiceCatalogUsable, voiceCatalogSelection, voiceLimits, voiceButtonPlacement, isChatOrigin, voiceMeasureComposerInPage, voiceInsertTextInPage, voiceLevelFromSamples, VOICE_MIC_SIZE };',
);

function makeRect(x, y, width, height) {
  return { left: x, top: y, right: x + width, bottom: y + height, width, height };
}

// VM 里创建的对象原型属于另一个 realm，转成普通 JSON 再比较结构。
const plain = value => JSON.parse(JSON.stringify(value));

function baseSandbox(extra = {}) {
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
  const window = {
    __ModuleLoader__: { load: definition => { api = definition.factory(() => React); } },
    ...(extra.window || {}),
  };
  let api;
  const sandbox = {
    window,
    document: {
      documentElement: { dataset: {} },
      ...(extra.document || {}),
    },
    location: extra.location || { href: 'https://chat.deepseek.com/' },
    URL,
    console,
    ...(extra.globals || {}),
  };
  vm.runInNewContext(instrumented, sandbox);
  assert.ok(api, 'client.js 应当完成模块加载');
  return api;
}

test('语音 WAV 必须是 16 kHz 单声道 PCM16 规范格式', () => {
  const api = baseSandbox();
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const bytes = api.encodeVoiceWave(samples);
  assert.equal(bytes.length, 44 + samples.length * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at, length) => String.fromCharCode(...bytes.subarray(at, at + length));
  assert.equal(text(0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), bytes.length - 8);
  assert.equal(text(8, 4), 'WAVE');
  assert.equal(text(12, 4), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(text(36, 4), 'data');
  assert.equal(view.getUint32(40, true), samples.length * 2);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map(i => view.getInt16(44 + i * 2, true)),
    [0, 16384, -16384, 32767, -32768],
  );
});

test('录音声波电平按 RMS 换算并截断到 0..1，静音为 0', () => {
  const api = baseSandbox();
  assert.equal(api.voiceLevelFromSamples(null), 0);
  assert.equal(api.voiceLevelFromSamples(new Float32Array(0)), 0);
  assert.equal(api.voiceLevelFromSamples(new Float32Array(256)), 0);
  assert.equal(api.voiceLevelFromSamples(new Float32Array(256).fill(1)), 1);
  // 0.1 的 RMS × 5 = 0.5（与官方 Waveform 的 *5 增益一致；Float32 精度留 1e-6 容差）。
  assert.ok(Math.abs(api.voiceLevelFromSamples(new Float32Array(256).fill(0.1)) - 0.5) < 1e-6);
  // 超出满幅的采样同样截断在 1。
  assert.equal(api.voiceLevelFromSamples(new Float32Array(4).fill(-3)), 1);
});

test('复制官方语音的 provider 就绪判定：ready / standby / waking 都允许录音', () => {
  const api = baseSandbox();
  const catalogFor = phase => ({
    selection: { providerId: 'sensevoice-local', language: 'auto' },
    providers: [{ id: 'sensevoice-local', preparation: { phase } }],
  });
  for (const phase of ['ready', 'standby', 'waking']) {
    assert.equal(api.voiceCatalogUsable(catalogFor(phase)), true, phase);
  }
  for (const phase of ['unprepared', 'cancelled']) {
    assert.equal(api.voiceCatalogUsable(catalogFor(phase)), false, phase);
  }
  assert.equal(api.voiceCatalogUsable(null), false);
  assert.equal(api.voiceCatalogUsable({ selection: { providerId: 'missing' }, providers: [] }), false);
  assert.equal(api.voiceCatalogUsable({ selection: { providerId: 'a' }, providers: [{ id: 'a' }] }), false);
});

test('只把 providerId 与 language 传给语音服务，不把目录里的其它字段带过去', () => {
  const api = baseSandbox();
  assert.deepEqual(
    plain(api.voiceCatalogSelection({
      selection: { providerId: 'sensevoice-local', language: 'zh', extra: 'x' },
      providers: [],
    })),
    { providerId: 'sensevoice-local', language: 'zh' },
  );
  assert.deepEqual(plain(api.voiceCatalogSelection(null)), {});
  assert.deepEqual(plain(api.voiceCatalogSelection({ selection: { providerId: 7 } })), {});
});

test('录音上限沿用服务端给出的值，并限制在 120 秒 / 8 MiB 之内', () => {
  const api = baseSandbox();
  assert.deepEqual(plain(api.voiceLimits({ maxDurationSeconds: 120, maxAudioBytes: 4194304 })), {
    maxDurationSeconds: 120,
    maxAudioBytes: 4194304,
  });
  assert.deepEqual(plain(api.voiceLimits({ maxDurationSeconds: 999, maxAudioBytes: 99 * 1024 * 1024 })), {
    maxDurationSeconds: 120,
    maxAudioBytes: 8 * 1024 * 1024,
  });
  assert.deepEqual(plain(api.voiceLimits(null)), { maxDurationSeconds: 120, maxAudioBytes: 4 * 1024 * 1024 });
});

test('麦克风按钮放在纸夹左侧 10px，并与纸夹垂直居中', () => {
  const api = baseSandbox();
  assert.equal(api.VOICE_MIC_SIZE, 34);
  assert.deepEqual(
    plain(api.voiceButtonPlacement({ x: 1005, y: 368, w: 34, h: 34 })),
    { left: 961, top: 368, size: 34 },
  );
  assert.deepEqual(
    plain(api.voiceButtonPlacement({ x: 1005, y: 368, w: 34, h: 30 })),
    { left: 961, top: 366, size: 34 },
  );
  assert.deepEqual(plain(api.voiceButtonPlacement(null)), { left: 0, top: 0, size: 34 });
});

test('只对官方 chat.deepseek.com 启用语音按钮与文字写入', () => {
  const api = baseSandbox();
  assert.equal(api.isChatOrigin('https://chat.deepseek.com/'), true);
  assert.equal(api.isChatOrigin('https://chat.deepseek.com/a/chat/s/abc'), true);
  assert.equal(api.isChatOrigin('http://chat.deepseek.com/'), false);
  assert.equal(api.isChatOrigin('https://chat.deepseek.com.evil.example/'), false);
  assert.equal(api.isChatOrigin('not a url'), false);
});

test('网页测量脚本只按输入区和纸夹 / 发送按钮定位，不读取输入内容', () => {
  const body = { className: 'zh_CN light', parentElement: null };
  const ta = {
    value: 'secret draft text',
    contains: () => false,
    getBoundingClientRect: () => makeRect(321, 296, 774, 60),
    parentElement: null,
  };
  const paperclip = { contains: () => false, getBoundingClientRect: () => makeRect(1005, 368, 34, 34), parentElement: null };
  const send = { contains: () => false, getBoundingClientRect: () => makeRect(1049, 368, 34, 34), parentElement: null };
  const decoy = { contains: () => false, getBoundingClientRect: () => makeRect(200, 100, 34, 34), parentElement: null };
  // 会话页向上滚动时网页多出的「回到底部」浮动按钮：在输入框上方，x 与发送按钮几乎重合。
  // 旧实现全局扫描按钮时它会插在纸夹与发送之间，导致量不到输入区、麦克风消失。
  const scrollButton = { contains: () => false, getBoundingClientRect: () => makeRect(1048, 200, 36, 36), parentElement: null };
  const textareaRow = { contains: el => el === ta, parentElement: null };
  const composer = { contains: el => el === ta || el === paperclip || el === send, parentElement: body };
  const row = { contains: el => el === paperclip || el === send, parentElement: composer };
  ta.parentElement = textareaRow;
  textareaRow.parentElement = composer;
  paperclip.parentElement = row;
  send.parentElement = row;

  const sandboxFor = buttons =>
    baseSandbox({
      window: { getComputedStyle: () => ({ color: 'rgb(77, 77, 77)' }) },
      document: {
        body,
        querySelector: selector => (selector.indexOf('textarea') >= 0 ? ta : null),
        querySelectorAll: () => buttons,
      },
    });

  const api = sandboxFor([scrollButton, decoy, paperclip, send]);
  const result = api.voiceMeasureComposerInPage();
  assert.deepEqual(plain(result), {
    href: 'https://chat.deepseek.com/',
    x: 1005,
    y: 368,
    w: 34,
    h: 34,
    color: 'rgb(77, 77, 77)',
    theme: 'light',
  });
  // 不把 textarea 内容或其它页面数据带出网页。
  assert.equal(JSON.stringify(result).includes('secret'), false);

  body.className = 'zh_CN dark';
  assert.equal(api.voiceMeasureComposerInPage().theme, 'dark');
  body.className = 'zh_CN light';

  // 没有输入框时不显示按钮。
  const noTextarea = baseSandbox({
    document: {
      body,
      querySelector: () => null,
      querySelectorAll: () => [paperclip, send],
    },
  });
  assert.equal(noTextarea.voiceMeasureComposerInPage(), null);

  // 输入区里只有纸夹、没有配对的发送按钮时不显示按钮（页面其它地方的按钮不算数）。
  assert.equal(sandboxFor([scrollButton, decoy, paperclip]).voiceMeasureComposerInPage(), null);

  // 纸夹 / 发送不在输入框所在的容器里时不显示按钮。
  const strayRow = { contains: el => el === paperclip || el === send, parentElement: body };
  const strayComposer = { contains: el => el === ta, parentElement: body };
  paperclip.parentElement = strayRow;
  send.parentElement = strayRow;
  textareaRow.parentElement = strayComposer;
  assert.equal(sandboxFor([paperclip, send]).voiceMeasureComposerInPage(), null);
  // 还原，避免影响后续测试。
  paperclip.parentElement = row;
  send.parentElement = row;
  textareaRow.parentElement = composer;
});

test('网页写入脚本优先用 execCommand 在光标处插入，失败时追加并触发 input 事件', () => {
  class FakeEvent {
    constructor(type, init) {
      this.type = type;
      this.bubbles = !!(init && init.bubbles);
    }
  }
  class FakeTextarea {
    constructor(initial) {
      this._value = initial;
      this.focused = false;
      this.events = [];
    }
    get value() {
      return this._value;
    }
    set value(next) {
      this._value = next;
    }
    focus() {
      this.focused = true;
    }
    dispatchEvent(event) {
      this.events.push(event);
      return true;
    }
  }
  let textarea = null;
  let execCommand = null;
  const document = {
    querySelector: selector => (selector.indexOf('textarea') >= 0 ? textarea : null),
    execCommand: (...args) => execCommand(...args),
  };
  const api = baseSandbox({
    document,
    globals: { HTMLTextAreaElement: FakeTextarea, Event: FakeEvent },
  });

  // 1) execCommand 成功：在光标处插入，不触发兜底的 input 事件。
  textarea = new FakeTextarea('draft');
  execCommand = (command, ui, text) => {
    assert.equal(command, 'insertText');
    textarea._value = textarea._value + text;
    return true;
  };
  assert.deepEqual(plain(api.voiceInsertTextInPage('你好')), { ok: true, valueLength: 7 });
  assert.equal(textarea.value, 'draft你好');
  assert.equal(textarea.focused, true);
  assert.equal(textarea.events.length, 0);

  // 2) execCommand 不可用：走原生 setter 追加 + input 事件，让 React 受控输入框同步状态。
  textarea = new FakeTextarea('已有内容');
  execCommand = () => false;
  assert.deepEqual(plain(api.voiceInsertTextInPage(' 继续')), { ok: true, valueLength: 7 });
  assert.equal(textarea.value, '已有内容 继续');
  assert.equal(textarea.events.length, 1);
  assert.equal(textarea.events[0].type, 'input');
  assert.equal(textarea.events[0].bubbles, true);

  // 3) 找不到输入框时返回失败，不抛错。
  textarea = null;
  assert.deepEqual(plain(api.voiceInsertTextInPage('x')), { ok: false, reason: 'no-textarea' });
});

test('语音服务惰性挂接：不写进顶层 inject，停用官方语音输入时聊天模式仍能加载', () => {
  assert.ok(source.includes(marker), '顶层 inject 必须保持只有 slots');
  assert.equal((source.match(/return \{ inject: \[[^\]]*\]/g) || []).length, 1);
  assert.ok(source.includes("ctx.inject(['remote', 'remote.speech']"));
  assert.ok(source.includes('voiceService = scope && scope.remote && scope.remote.speech'));
  // 麦克风按钮渲染在聊天层里、位于 webview 之上。
  assert.ok(source.includes('h(VoiceControls)'));
  assert.ok(source.includes("'data-chat-mode-voice': '1'"));
  // 离开聊天模式、主框架导航、页面崩溃/销毁时都会取消录音。
  assert.ok(source.includes('if (mode === \'work\') cancelVoice();'));
  assert.ok(source.includes('cancelVoice();\n      if (inspectTimer)'));
  // 动效：录音脉冲 / 实时声波 / 状态条省略号 / 按钮出现与切换浪光都挂在受控 CSS 上。
  assert.ok(source.includes('@keyframes dsh-chat-mode-voice-pulse'));
  assert.ok(source.includes('@keyframes dsh-chat-mode-voice-in'));
  assert.ok(source.includes('@keyframes dsh-chat-mode-voice-dot'));
  assert.ok(source.includes('@keyframes dsh-chat-mode-tide-sheen'));
  assert.ok(source.includes("'data-chat-mode-voice-wave': '1'"));
  assert.ok(source.includes("'data-chat-tide-sheen': '1'"));
  assert.ok(source.includes('prefers-reduced-motion: reduce'));
  // 切到工作模式时不再立刻清空测量结果 / 卸载按钮：保留位置，让聊天层的潮汐把它一起带走。
  assert.ok(source.includes('if (!active) return undefined; // 保留上次位置'));
  assert.equal(source.includes('setComposer(null)'), false);
  assert.ok(source.includes('if (!composer) return null;'));
});
