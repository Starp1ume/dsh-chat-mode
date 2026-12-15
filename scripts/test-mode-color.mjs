// 模式切换配色回归：默认沿用主题强调蓝，可切换常用纯色，并保证文字对比度与持久化白名单。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
// 只在测试 VM 中暴露内部函数；生产文件的模块接口保持不变。
const instrumented = source.replace(
  marker,
  'return { sliderSegmentButton, modeThumbStyle, SLIDER_COLOR_PRESETS, DEFAULT_SLIDER_COLOR, PREF_KEY, prefs, sliderColorPreset, savePrefs };',
);
const ACCENT = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe)';
const LABEL = 'var(--dsw-alias-label-primary, #111)';
const PREF_KEY = 'dsh-chat-mode:prefs:v1';

function load(savedPrefs) {
  const store = new Map();
  if (savedPrefs !== undefined) {
    store.set(PREF_KEY, typeof savedPrefs === 'string' ? savedPrefs : JSON.stringify(savedPrefs));
  }
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
  let api;
  vm.runInNewContext(instrumented, {
    window: { __ModuleLoader__: { load: definition => { api = definition.factory(() => React); } } },
    document: { documentElement: { dataset: {} } },
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => { store.set(key, String(value)); },
    },
    console,
  });
  assert.ok(api, 'client.js 应当完成模块加载');
  api.storage = store;
  return api;
}

function presets(api) {
  return Array.from(api.SLIDER_COLOR_PRESETS, preset => ({ ...preset }));
}

function render(api, label, active, title = `${label}模式`, compact = false, reducedMotion = false) {
  const node = api.sliderSegmentButton(label, active, title, () => {}, compact, reducedMotion);
  assert.equal(node.type, 'button');
  assert.deepEqual(node.children, [label]);
  return node.props;
}

test('选中的聊天与工作文字为白色，底色交给同一枚主题色胶囊', () => {
  const api = load();
  for (const label of ['聊天', '工作']) {
    const props = render(api, label, true, '工作模式会消耗 token');
    assert.equal(props.style.background, 'transparent');
    assert.equal(props.style.color, '#fff');
    assert.equal(props.style.fontWeight, 600);
    assert.equal(props.style.opacity, 1);
    assert.match(props.style.transition, /color 300ms/);
  }
});

test('未选中段保持中性样式，工作模式仍保留提示文字', () => {
  const api = load();
  for (const label of ['聊天', '工作']) {
    const props = render(api, label, false);
    assert.equal(props.style.background, 'transparent');
    assert.equal(props.style.color, LABEL);
    assert.equal(props.style.fontWeight, 400);
    assert.equal(props.style.opacity, 0.66);
  }
  assert.equal(render(api, '工作', true, '工作模式会消耗 token').title, '工作模式会消耗 token');
});

test('选中胶囊使用主题强调色，工作模式不再使用专属橙色警示底', () => {
  const api = load();
  const thumb = api.modeThumbStyle({ x: 42.5, y: 1, width: 40, height: 20 }, true);
  assert.equal(thumb.background, ACCENT);
  assert.equal(thumb.opacity, 1);
  assert.doesNotMatch(JSON.stringify(thumb), /warning|#d97706/i);
  const activeWork = render(api, '工作', true, '工作模式会消耗 token');
  assert.doesNotMatch(JSON.stringify(activeWork), /warning|#d97706/i);
  assert.equal(activeWork.style.background, render(api, '聊天', true).style.background);
});

test('默认仍是当前主题蓝，色板包含常见的简单纯色', () => {
  const api = load();
  const palette = presets(api);
  assert.equal(api.DEFAULT_SLIDER_COLOR, 'blue');
  assert.equal(api.prefs.sliderColor, 'blue');
  assert.deepEqual(palette.map(preset => preset.id), ['blue', 'red', 'orange', 'green', 'purple', 'pink', 'white', 'black']);
  assert.equal(palette[0].color, ACCENT);
  assert.equal(palette[0].ink, '#fff');
  for (const label of ['蓝色', '红色', '绿色', '白色', '黑色']) {
    assert.ok(palette.some(preset => preset.label === label), `缺少 ${label}`);
  }
  for (const preset of palette.slice(1)) {
    assert.match(preset.color, /^#[0-9a-f]{6}$/, `${preset.id} 应为固定单色`);
    assert.match(preset.ink, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/);
  }
});

test('切换纯色会即时更换胶囊、光晕、边界与选中文字颜色', () => {
  const api = load();
  const measured = { x: 42.5, y: 1, width: 40, height: 20 };
  for (const preset of presets(api)) {
    api.savePrefs({ sliderColor: preset.id });
    assert.equal(api.prefs.sliderColor, preset.id);
    assert.equal(JSON.parse(api.storage.get(PREF_KEY)).sliderColor, preset.id);
    const thumb = api.modeThumbStyle(measured, true);
    assert.equal(thumb.background, preset.color);
    assert.ok(thumb.boxShadow.includes('0 0 0 1px color-mix(in srgb, ' + preset.color + ' 68%, ' + LABEL + ')'));
    assert.ok(thumb.boxShadow.includes('0 2px 8px color-mix(in srgb, ' + preset.color + ' 34%, transparent)'));
    assert.ok(thumb.transition.includes('transform 420ms'));
    for (const label of ['聊天', '工作']) {
      const active = render(api, label, true);
      assert.equal(active.style.color, preset.ink, `${preset.id} 选中文字应使用高对比墨色`);
      assert.equal(active.style.background, 'transparent');
      if (preset.ink === '#fff') {
        assert.match(active.style.transition, /color 300ms/);
      } else {
        // 白底配深字时不做白→深渐变，避免更换颜色或选中态时短暂白字白底。
        assert.equal(active.style.transition, 'none');
      }
      assert.equal(render(api, label, false).style.color, LABEL);
    }
  }
  api.savePrefs({ sliderColor: 'white' });
  assert.equal(render(api, '聊天', true).style.color, '#111827');
});

test('旧偏好默认蓝色，预设可跨重启保留，未知颜色不会进入样式或存储', () => {
  const legacy = load({ defaultMode: 'work' });
  assert.equal(legacy.prefs.sliderColor, 'blue');
  assert.equal(legacy.prefs.defaultMode, 'work');

  const first = load();
  first.savePrefs({ sliderColor: 'white', defaultMode: 'work' });
  const relaunched = load(first.storage.get(PREF_KEY));
  assert.equal(relaunched.prefs.sliderColor, 'white');
  assert.equal(relaunched.prefs.defaultMode, 'work');
  assert.equal(relaunched.modeThumbStyle({ x: 0, y: 0, width: 40, height: 20 }, false).background, '#ffffff');

  for (const invalid of ['neon', '#ff0000', 'BLUE', '', null, 123, {}, [], 'constructor']) {
    const loaded = load({ defaultMode: 'work', sliderColor: invalid });
    assert.equal(loaded.prefs.sliderColor, 'blue');
    assert.equal(loaded.prefs.defaultMode, 'work');
    assert.equal(loaded.sliderColorPreset('not-a-preset').id, 'blue');
    loaded.savePrefs({ sliderColor: invalid });
    assert.equal(loaded.prefs.sliderColor, 'blue');
    assert.equal(JSON.parse(loaded.storage.get(PREF_KEY)).sliderColor, 'blue');
  }
  assert.equal(load('{broken').prefs.sliderColor, 'blue');
});

test('减少动态效果时标签颜色直接切换', () => {
  const api = load();
  assert.equal(render(api, '聊天', false, '聊天模式', false, true).style.transition, 'none');
});
