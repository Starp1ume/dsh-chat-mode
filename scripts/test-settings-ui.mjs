// 设置页信息架构回归：诊断入口只在「设置 → 聊天模式 → 诊断与排障」，且常用设置保持清晰、行为不丢。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const between = (start, end) => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `missing block: ${start}`);
  return source.slice(a, b);
};
const modeControls = between('    function ModeControls(', '    function DiagnosticsPanel()');
const diagnostics = between('    function DiagnosticsPanel()', '    // 工作模式顶部「待带入草稿」提示条：');
const settings = between('    function ChatSettingsPage()', '    function SpikeRoot()');
const root = between('    function SpikeRoot()', '    function apply(ctx)');

test('标题栏只保留模式切换与带入工作，不再有诊断按钮或浮动诊断面板', () => {
  assert.ok(modeControls.includes('h(ModeSlider, { chat, compact })'));
  assert.ok(modeControls.includes('data-bring-button'));
  assert.doesNotMatch(modeControls, /toggleDiag|显示诊断面板|隐藏诊断面板|(?:'|")诊断(?:'|")/);
  assert.doesNotMatch(root, /h\(DiagnosticsPanel\)/);
  assert.doesNotMatch(source, /function segmentButton\b/);
});

test('诊断面板内嵌在聊天模式设置底部，带明确的关闭按钮', () => {
  assert.ok(settings.includes('state.diagOpen ? h(DiagnosticsPanel) : null'));
  assert.ok(settings.includes("'诊断与排障'"));
  assert.ok(settings.includes("'打开诊断面板'") && settings.includes("'收起诊断面板'"));
  assert.ok(settings.indexOf("'诊断与排障'") > settings.indexOf("'登录恢复'"));
  assert.ok(diagnostics.includes("'data-diagnostics-panel': '1'"));
  assert.ok(diagnostics.includes("title: '关闭诊断面板'"));
  assert.ok(diagnostics.includes('onClick: toggleDiag'));
  assert.ok(diagnostics.includes("'判读说明与隐私声明'"));
  assert.doesNotMatch(diagnostics, /position: 'fixed'|zIndex: 40/);
});

test('设置页按卡片分组，常用操作一眼可辨，复杂说明默认折叠', () => {
  assert.ok(source.includes('data-chat-settings-page'));
  for (const title of ['滑块颜色', '启动偏好', '网页入口', '带入工作', '登录恢复', '诊断与排障']) {
    assert.ok(settings.includes(`'${title}'`), `missing section ${title}`);
  }
  assert.ok(settings.includes("choiceCard('chat', '聊天'"));
  assert.ok(settings.includes("choiceCard('work', '工作'"));
  assert.match(settings, /settingSwitch\('记住上次使用的模式'/);
  assert.match(settings, /settingSwitch\(\s*'自动记住登录'/);
  assert.ok(settings.includes("helpDetails('地址规则'"));
  assert.ok(settings.includes("helpDetails('数据如何处理？'"));
  assert.ok(settings.includes("helpDetails('登录信息存在哪里？'"));
  assert.ok(settings.includes('marginBottom: 12'));
  assert.ok(settings.includes("borderRadius: 14"));
  assert.ok(settings.includes('const successColor'));
  assert.ok(settings.includes("const settingsSurface = 'var(--dsw-alias-bg-layer-2, #fff)'"));
  assert.ok(settings.includes('background: settingsSurface'));
  assert.ok(settings.includes('background: selected ? accentSoft : settingsSurface'));
  assert.ok(!settings.includes("background: 'var(--dsw-alias-bg-base, #fff)'"));
  // 不能再把 bg-base 当卡片表面：深色主题下它比 DSH 设置弹窗更暗。
  assert.ok(settings.includes('settingsSurface'));
  assert.ok(!settings.includes("const faint = 'color-mix(in srgb, ' + LABEL_COLOR + ' 5%, transparent)'"));
});

test('外观重构保留原有设置行为入口', () => {
  for (const action of ['applyUrl', 'resetUrl', 'confirmUrl', 'saveLogin', 'clearSavedLogin', 'autoSaveLogin(element)', 'toggleDiag']) {
    assert.ok(settings.includes(action), `missing behavior ${action}`);
  }
  assert.ok(settings.includes('updatePrefs({ bringTemplate:'));
  assert.ok(settings.includes('updatePrefs({ defaultMode: mode })'));
  assert.ok(settings.includes("prefs.rememberLogin"));
});
