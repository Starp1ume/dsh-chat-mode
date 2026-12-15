// 模式切换配色回归：选中指示使用当前 DSH 主题的强调色，聊天与工作保持一致。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
// 只在测试 VM 中暴露内部函数；生产文件的模块接口保持不变。
const instrumented = source.replace(marker, 'return { sliderSegmentButton, modeThumbStyle };');
const ACCENT = 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe)';
const LABEL = 'var(--dsw-alias-label-primary, #111)';

function load() {
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
  let api;
  vm.runInNewContext(instrumented, {
    window: { __ModuleLoader__: { load: definition => { api = definition.factory(() => React); } } },
    document: { documentElement: { dataset: {} } },
    console,
  });
  assert.ok(api, 'client.js 应当完成模块加载');
  return api;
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

test('减少动态效果时标签颜色直接切换', () => {
  const api = load();
  assert.equal(render(api, '聊天', false, '聊天模式', false, true).style.transition, 'none');
});
