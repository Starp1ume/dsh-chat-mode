// 设置页滑块配色回归：页首卡片左调色盘、右常用纯色，点击即预览、保存并刷新选中态。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(marker, 'return { ChatSettingsPage, prefs, modeThumbStyle, sliderSegmentButton };');
const PREF_KEY = 'dsh-chat-mode:prefs:v1';
const ACCENT = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe)';
const PALETTE = [
  ['blue', '蓝色（默认）', ACCENT, '#fff'],
  ['red', '红色', '#dc2626', '#fff'],
  ['orange', '橙色', '#c2410c', '#fff'],
  ['green', '绿色', '#15803d', '#fff'],
  ['purple', '紫色', '#7c3aed', '#fff'],
  ['pink', '粉色', '#db2777', '#fff'],
  ['white', '白色', '#ffffff', '#111827'],
  ['black', '黑色', '#111111', '#fff'],
];

function load(savedPrefs) {
  const store = new Map();
  if (savedPrefs !== undefined) {
    store.set(PREF_KEY, typeof savedPrefs === 'string' ? savedPrefs : JSON.stringify(savedPrefs));
  }
  let hookIndex = 0;
  const hookStates = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = hookIndex++;
      if (index >= hookStates.length) {
        hookStates.push(typeof initial === 'function' ? initial() : initial);
      }
      return [
        hookStates[index],
        value => { hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value; },
      ];
    },
    useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); },
  };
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
  return {
    api,
    render() {
      hookIndex = 0;
      return api.ChatSettingsPage();
    },
    saved() {
      return JSON.parse(store.get(PREF_KEY));
    },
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

function findAll(tree, attribute) {
  const found = [];
  walk(tree, node => { if (Object.prototype.hasOwnProperty.call(node.props, attribute)) found.push(node); });
  return found;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
}

function colorCard(tree) {
  const cards = findAll(tree, 'data-slider-color-settings');
  assert.equal(cards.length, 1, '设置页应当只有一张滑块配色卡片');
  return cards[0];
}

function colorButtons(tree) {
  return findAll(colorCard(tree), 'data-slider-color-option');
}

test('滑块配色位于设置页首张卡片，左侧调色盘、右侧常用纯色', () => {
  const env = load();
  const tree = env.render();
  assert.equal(tree.type, 'div');
  assert.equal(tree.props['data-chat-settings-page'], '1');
  const directChildren = tree.children.filter(child => child && typeof child === 'object');
  assert.equal(directChildren[0].type, 'div');
  assert.match(textOf(directChildren[0]), /聊天模式/);
  assert.equal(directChildren[1], colorCard(tree), '配色卡片应紧跟页头，位于启动偏好之前');
  assert.equal(directChildren[2].type, 'section');
  assert.match(textOf(directChildren[2]), /启动偏好/);

  const card = colorCard(tree);
  assert.equal(card.type, 'section');
  assert.equal(card.props['aria-labelledby'], 'chat-mode-slider-color-title');
  assert.equal(card.children.length, 2);
  const [left, right] = card.children;
  assert.equal(left.props['data-slider-color-icon'], undefined, '左侧是承载图标与标题的容器');
  const icon = left.children.find(child => child.props && child.props['data-slider-color-icon'] === 'palette');
  assert.ok(icon, '左侧应有调色盘图标');
  assert.equal(icon.props['aria-hidden'], 'true');
  assert.ok(icon.children[0], '图标容器内应有 SVG 图形');
  const svg = icon.children[0];
  assert.equal(svg.type, 'svg');
  assert.deepEqual(svg.children.map(child => child.type).sort(), ['circle', 'circle', 'circle', 'circle', 'path']);
  assert.equal(svg.props.stroke, 'currentColor');
  assert.match(textOf(left), /滑块颜色/);
  assert.match(textOf(left), /当前：蓝色（默认）/);
  const title = findAll(left, 'id').find(node => node.props.id === 'chat-mode-slider-color-title');
  assert.ok(title);
  assert.equal(textOf(title), '滑块颜色');

  assert.equal(right.props.role, 'group');
  assert.equal(right.props['aria-label'], '滑块颜色');
  assert.ok(right.props.style.display.includes('flex'));
  assert.ok(right.props.style.flexWrap.includes('wrap'));
  assert.equal(right.props.style.marginLeft, 'auto', '色板位于右侧并允许窄界面换行');

  const buttons = right.children.flat(Infinity).filter(node => node && typeof node === 'object');
  assert.equal(buttons.length, PALETTE.length);
  PALETTE.forEach(([id, label, color, ink], index) => {
    const button = buttons[index];
    assert.equal(button.type, 'button');
    assert.equal(button.props.type, 'button');
    assert.equal(button.props['data-slider-color-option'], id);
    assert.equal(button.props['aria-label'], label);
    assert.equal(button.props.title, label);
    assert.equal(button.props['aria-pressed'], id === 'blue');
    assert.equal(button.props.style.background, color);
    assert.equal(button.props.style.color, ink);
    assert.equal(button.props.style.borderRadius, '50%');
    assert.ok(!/gradient/i.test(button.props.style.background), '色板只提供单色');
    if (id === 'blue') {
      assert.match(textOf(button), /✓/);
      assert.ok(button.props.style.boxShadow.includes('0 0 0 2px var(--dsw-alias-bg-layer-2, #fff)'));
      assert.ok(button.props.style.boxShadow.includes('0 0 0 3.5px color-mix(in srgb, var(--dsw-alias-label-primary, #111) 72%, transparent)'));
      assert.ok(button.props.style.boxShadow.includes('color-mix(in srgb, ' + color + ' 30%, transparent)'));
    } else {
      assert.equal(textOf(button), '');
    }
  });
});

test('点击色板即时更新胶囊与选中标记，并将纯色 id 写入偏好', () => {
  const env = load();
  let buttons = colorButtons(env.render());
  const red = buttons.find(button => button.props['data-slider-color-option'] === 'red');
  red.props.onClick();
  assert.equal(env.api.prefs.sliderColor, 'red');
  assert.equal(env.saved().sliderColor, 'red');

  let tree = env.render();
  buttons = colorButtons(tree);
  assert.deepEqual(buttons.filter(button => button.props['aria-pressed'] === true).map(button => button.props['data-slider-color-option']), ['red']);
  assert.equal(textOf(buttons.find(button => button.props['aria-pressed'] === true)), '✓');
  assert.match(textOf(colorCard(tree)), /当前：红色/);
  assert.doesNotMatch(textOf(colorCard(tree)), /当前：蓝色/);

  buttons.find(button => button.props['data-slider-color-option'] === 'white').props.onClick();
  tree = env.render();
  buttons = colorButtons(tree);
  const white = buttons.find(button => button.props['aria-pressed'] === true);
  assert.equal(white.props['data-slider-color-option'], 'white');
  assert.equal(white.props.style.color, '#111827', '白色色板上的勾选应为深色');
  assert.equal(white.props.style.background, '#ffffff');
  assert.match(textOf(colorCard(tree)), /当前：白色/);
  assert.deepEqual(buttons.filter(button => button.props['aria-pressed'] === true).length, 1);
  assert.equal(env.saved().sliderColor, 'white');

  const relaunched = load(env.saved());
  assert.equal(relaunched.api.prefs.sliderColor, 'white');
  assert.match(textOf(colorCard(relaunched.render())), /当前：白色/);
  assert.equal(
    colorButtons(relaunched.render()).find(button => button.props['data-slider-color-option'] === 'white').props['aria-pressed'],
    true,
  );
});

test('点击白色或黑色后，胶囊、边界与选中文字即时采用对应的高对比配色', () => {
  const env = load();
  const measured = { x: 42.5, y: 1, width: 40, height: 20 };

  colorButtons(env.render()).find(button => button.props['data-slider-color-option'] === 'white').props.onClick();
  let tree = env.render();
  assert.match(textOf(colorCard(tree)), /当前：白色/);
  let thumb = env.api.modeThumbStyle(measured, true);
  assert.equal(thumb.background, '#ffffff');
  assert.ok(thumb.boxShadow.includes('0 0 0 1px color-mix(in srgb, #ffffff 68%, var(--dsw-alias-label-primary, #111))'));
  for (const label of ['聊天', '工作']) {
    const active = env.api.sliderSegmentButton(label, true, label, () => {}, false, false).props;
    assert.equal(active.style.color, '#111827');
    assert.equal(active.style.transition, 'none');
  }

  colorButtons(tree).find(button => button.props['data-slider-color-option'] === 'black').props.onClick();
  tree = env.render();
  const blackButton = colorButtons(tree).find(button => button.props['data-slider-color-option'] === 'black');
  assert.equal(blackButton.props['aria-pressed'], true);
  assert.equal(blackButton.props.style.color, '#fff');
  assert.equal(blackButton.props.style.background, '#111111');
  assert.match(textOf(colorCard(tree)), /当前：黑色/);
  thumb = env.api.modeThumbStyle(measured, true);
  assert.equal(thumb.background, '#111111');
  assert.ok(thumb.boxShadow.includes('0 0 0 1px color-mix(in srgb, #111111 68%, var(--dsw-alias-label-primary, #111))'));
  assert.equal(env.api.sliderSegmentButton('聊天', true, '聊天', () => {}, false, false).props.style.color, '#fff');
  assert.match(env.api.sliderSegmentButton('聊天', true, '聊天', () => {}, false, false).props.style.transition, /color 300ms/);
});
