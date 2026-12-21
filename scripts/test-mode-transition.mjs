// 模式切换「潮汐」过渡回归：横向进退、主题色浪光、左上控件联动，并继续保活 webview。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const marker = "return { inject: ['slots'], apply };";
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(
  marker,
  'return { chatLayerMotionStyle, prefersReducedMotion, DSH_TIDE_CSS, CHAT_TIDE_WAKE_STYLE, CHAT_TIDE_SHEEN_STYLE, CHAT_OVERLAY_ROOT_STYLE, modeThumbStyle, bringButtonMotionStyle };',
);

const SWELL = 'cubic-bezier(0.16, 0.84, 0.24, 1)';
const EBB = 'cubic-bezier(0.4, 0, 0.2, 1)';
const GLIDE = 'cubic-bezier(0.22, 0.9, 0.24, 1)';

function load(matchMedia) {
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
  let api;
  vm.runInNewContext(instrumented, {
    window: {
      __ModuleLoader__: { load: definition => { api = definition.factory(() => React); } },
      ...(matchMedia === undefined ? {} : { matchMedia }),
    },
    document: { documentElement: { dataset: {} } },
    console,
  });
  assert.ok(api, 'client.js 应当完成模块加载');
  return api;
}

test('进入聊天时从右侧向左漫入', () => {
  const style = load().chatLayerMotionStyle(true, false);
  assert.equal(style.opacity, 1);
  assert.equal(style.transform, 'translate3d(0, 0, 0)');
  assert.equal(style.visibility, 'visible');
  assert.equal(
    style.transition,
    `opacity 300ms ${SWELL}, transform 560ms ${SWELL}, visibility 0s linear 0s`,
  );
});

test('返回工作时向右退潮，结束后才隐藏', () => {
  const style = load().chatLayerMotionStyle(false, false);
  assert.equal(style.opacity, 0);
  assert.equal(style.transform, 'translate3d(72px, 0, 0)');
  assert.equal(style.visibility, 'hidden');
  assert.equal(
    style.transition,
    `opacity 320ms ${EBB}, transform 420ms ${EBB}, visibility 0s linear 420ms`,
  );
});

test('聊天模式下的覆盖检查仍降低聊天层透明度', () => {
  const style = load().chatLayerMotionStyle(true, true);
  assert.equal(style.opacity, 0.45);
  assert.equal(style.visibility, 'visible');
  assert.equal(style.transform, 'translate3d(0, 0, 0)');
});

test('减少动态效果时不位移、不做渐变', () => {
  const api = load();
  for (const showChat of [true, false]) {
    const style = api.chatLayerMotionStyle(showChat, false, true);
    assert.equal(style.opacity, showChat ? 1 : 0);
    assert.equal(style.transform, 'none');
    assert.equal(style.transition, 'none');
    assert.equal(style.visibility, showChat ? 'visible' : 'hidden');
  }
});

test('系统启用减少动态效果时能被检测到，缺少该能力时安全回退', () => {
  const queried = [];
  const reduced = load(query => {
    queried.push(query);
    return { matches: query === '(prefers-reduced-motion: reduce)' };
  });
  assert.equal(reduced.prefersReducedMotion(), true);
  assert.deepEqual(queried, ['(prefers-reduced-motion: reduce)']);
  assert.equal(load().prefersReducedMotion(), false);
  assert.equal(load(() => { throw new Error('unsupported'); }).prefersReducedMotion(), false);
});

test('潮光贴在聊天层左侧，以当前主题强调色绘制且不拦截点击', () => {
  const wake = load().CHAT_TIDE_WAKE_STYLE;
  assert.equal(wake.left, -180);
  assert.equal(wake.width, 180);
  assert.equal(wake.pointerEvents, 'none');
  assert.match(wake.background, /radial-gradient\(120% 62% at 100% 16%/);
  assert.match(wake.background, /radial-gradient\(135% 76% at 100% 84%/);
  assert.match(wake.background, /color-mix\(in srgb, var\(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe\) 34%, transparent\)/);
});

test('进入聊天时有一道不挡点击的主题色浪光扫过，减少动态效果时关闭', () => {
  const api = load();
  const sheen = api.CHAT_TIDE_SHEEN_STYLE;
  assert.equal(sheen.pointerEvents, 'none');
  assert.equal(sheen.opacity, 0);
  assert.equal(sheen.zIndex, 3);
  assert.match(sheen.transform, /translate3d\(-130%, 0, 0\) skewX\(-12deg\)/);
  // color-mix() 只接受两个颜色值；这里用「强调色 + 透明」与一段白色 stop，避免三色写法整条失效。
  assert.match(
    sheen.background,
    /color-mix\(in srgb, var\(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe\) 20%, transparent\)/,
  );
  assert.match(sheen.background, /rgba\(255, 255, 255, 0\.28\)/);
  const css = api.DSH_TIDE_CSS;
  assert.ok(css.includes('@keyframes dsh-chat-mode-tide-sheen'));
  assert.ok(css.includes('html[data-chat-mode-chat-visible="1"] [data-chat-tide-sheen] { animation: dsh-chat-mode-tide-sheen 900ms'));
  assert.ok(css.includes('translate3d(265%, 0, 0) skewX(-12deg)'));
  assert.ok(source.includes("'data-chat-tide-sheen': '1'"));
  const reduced = css.slice(css.indexOf('@media'));
  assert.ok(reduced.includes('[data-chat-tide-sheen] { animation: none !important; opacity: 0 !important; }'));
});

test('语音按钮与状态条的动效在减少动态效果时关闭', () => {
  const css = load().DSH_TIDE_CSS;
  const reduced = css.slice(css.indexOf('@media'));
  assert.ok(reduced.includes('[data-chat-mode-voice-button], [data-chat-mode-voice-button] * { animation: none !important; transition: none !important; }'));
  assert.ok(reduced.includes('[data-chat-mode-voice-pulse], [data-chat-mode-voice-wave] { display: none !important; }'));
  assert.ok(reduced.includes('[data-chat-mode-voice-status], [data-chat-mode-voice-status] * { animation: none !important; transition: none !important; }'));
  assert.ok(reduced.includes('[data-chat-mode-voice] { transition: none !important; }'));
});

test('菜单、切换控件、左上角开关与工作主区同步过渡', () => {
  const css = load().DSH_TIDE_CSS;
  assert.ok(css.includes('--dsh-windows-menu-start: 12px !important;'));
  assert.ok(css.includes(`transition: left 480ms ${GLIDE} !important;`));
  assert.ok(css.includes(`opacity 480ms ${GLIDE}, transform 480ms ${GLIDE}, visibility 0s linear 0s !important;`));
  assert.ok(css.includes('translate3d(0, 26px, 0) scale(0.76) !important;'));
  assert.ok(css.includes(`opacity 220ms ${EBB}, transform 300ms ${EBB}, visibility 0s linear 300ms !important;`));
  assert.ok(css.includes('transform: translate3d(-16px, 0, 0); opacity: 0.82;'));
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(css.includes('transition: none !important;'));
  assert.ok(css.includes('transform: none !important; opacity: 1 !important;'));
});

test('macOS 只让会话正文退隐，不移动或减淡含切换条的标题栏', () => {
  const css = load().DSH_TIDE_CSS;
  const normalRules = css.slice(0, css.indexOf('@media')).split('\n').filter(Boolean);
  const surfaceRules = normalRules.filter(rule => rule.includes('[data-chat-mode-recede]'));
  assert.equal(surfaceRules.length, 4);

  const [desktopExit, desktopEnter, macExit, macEnter] = surfaceRules;
  assert.ok(desktopExit.startsWith('html:not([data-platform="darwin"]) [data-chat-mode-recede] {'));
  assert.ok(desktopEnter.startsWith(
    'html:not([data-platform="darwin"])[data-chat-mode-chat-visible="1"] [data-chat-mode-recede] {',
  ));
  assert.ok(macExit.startsWith(
    'html[data-platform="darwin"] [data-chat-mode-recede] [data-conversation-content] {',
  ));
  assert.ok(macEnter.startsWith(
    'html[data-platform="darwin"][data-chat-mode-chat-visible="1"] [data-chat-mode-recede] [data-conversation-content] {',
  ));

  assert.ok(desktopExit.endsWith(`transform 420ms ${EBB}, opacity 320ms ${EBB} !important; }`));
  assert.ok(macExit.endsWith(`transform 420ms ${EBB}, opacity 320ms ${EBB} !important; }`));
  const enterStyle =
    `transform: translate3d(-16px, 0, 0); opacity: 0.82; transition: transform 560ms ${SWELL}, opacity 300ms ${SWELL} !important; }`;
  assert.ok(desktopEnter.endsWith(enterStyle));
  assert.ok(macEnter.endsWith(enterStyle));

  const reduced = css.slice(css.indexOf('@media'));
  assert.ok(reduced.includes(
    'html[data-platform="darwin"] [data-chat-mode-recede] [data-conversation-content], ' +
      'html[data-platform="darwin"][data-chat-mode-chat-visible="1"] [data-chat-mode-recede] [data-conversation-content] ' +
      '{ transition: none !important; transform: none !important; opacity: 1 !important; }',
  ));
  assert.ok(reduced.includes(
    'html:not([data-platform="darwin"]) [data-chat-mode-recede], ' +
      'html:not([data-platform="darwin"])[data-chat-mode-chat-visible="1"] [data-chat-mode-recede]',
  ));
});

test('聊天层常驻 DOM，不再用 display:none 直接切换，并挂有潮光层', () => {
  assert.match(
    source,
    /data-chat-layer': 'chat',[\s\S]{0,900}display: 'block',[\s\S]{0,900}\.\.\.chatLayerMotionStyle\(showChat, state\.inspecting, prefersReducedMotion\(\)\)/,
  );
  assert.ok(source.includes("data-chat-tide-wake': '1'"));
  assert.doesNotMatch(source, /display: showChat \? 'block' : 'none'/);
});

test('覆盖层裁掉退潮后仍伸出右侧的隐藏聊天层，不扩大宿主框架的横向滚动范围', () => {
  const rootStyle = load().CHAT_OVERLAY_ROOT_STYLE;
  assert.equal(rootStyle.overflow, 'clip');
  assert.equal(rootStyle.position, 'absolute');
  assert.equal(rootStyle.inset, 0);
  assert.equal(rootStyle.pointerEvents, 'none');
  assert.equal(rootStyle.zIndex, 30);
  // 必须由 SpikeRoot 的覆盖层根节点使用；裁剪不能改成可滚动容器，也不能用 opacity:0 隐藏层代替。
  assert.match(source, /ref: rootRef,\s*style: CHAT_OVERLAY_ROOT_STYLE,/);
  // 退潮位移保留，裁剪不能靠取消隐藏态位移来实现。
  const exit = load().chatLayerMotionStyle(false, false);
  assert.equal(exit.transform, 'translate3d(72px, 0, 0)');
  assert.equal(exit.visibility, 'hidden');
});

test('选中胶囊是一整块滑动层，平移带轻微回弹，首帧定位完成前不播放过渡', () => {
  const api = load();
  const measured = { x: 42.5, y: 1, width: 40, height: 20 };
  const idle = api.modeThumbStyle(null, false);
  assert.equal(idle.opacity, 0);
  assert.equal(idle.pointerEvents, 'none');

  const sliding = api.modeThumbStyle(measured, true);
  assert.equal(sliding.opacity, 1);
  assert.equal(sliding.zIndex, 0);
  assert.equal(sliding.background, 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe)');
  assert.equal(sliding.transform, 'translate3d(42.5px, 1px, 0)');
  assert.equal(sliding.pointerEvents, 'none');
  assert.match(sliding.boxShadow, /color-mix\(in srgb, var\(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe\) 34%, transparent\)/);
  for (const property of ['transform', 'width', 'height']) {
    assert.ok(sliding.transition.includes(`${property} 420ms cubic-bezier(0.32, 1.18, 0.56, 1)`));
  }

  assert.equal(api.modeThumbStyle(measured, false).transition, 'none');
  assert.equal(api.modeThumbStyle(measured, true, true).transition, 'none');
  assert.equal(api.modeThumbStyle(measured, true).position, 'absolute');
});

test('带入工作按钮进入时延后一点展开淡入，接近潮水漫上来', () => {
  const style = load().bringButtonMotionStyle(true);
  assert.equal(style.maxWidth, '64px');
  assert.equal(style.marginLeft, '0px');
  assert.equal(style.opacity, 0.85);
  assert.equal(style.transform, 'translate3d(0, 0, 0) scale(1)');
  assert.equal(style.visibility, 'visible');
  assert.equal(style.pointerEvents, 'auto');
  assert.ok(style.transition.includes('max-width 380ms cubic-bezier(0.16, 0.84, 0.24, 1) 90ms'));
  assert.ok(style.transition.includes('opacity 260ms ease 90ms'));
  assert.ok(style.transition.includes('transform 380ms cubic-bezier(0.16, 0.84, 0.24, 1) 90ms'));
  assert.ok(style.transition.includes('margin-left 380ms cubic-bezier(0.16, 0.84, 0.24, 1) 90ms'));
  assert.ok(style.transition.endsWith('visibility 0s linear 0s'));
});

test('带入工作按钮退出时收拢淡出，并抵消 flex 间距不留空位', () => {
  const style = load().bringButtonMotionStyle(false);
  assert.equal(style.maxWidth, '0px');
  assert.equal(style.marginLeft, '-6px');
  assert.equal(style.opacity, 0);
  assert.equal(style.transform, 'translate3d(-10px, 0, 0) scale(0.92)');
  assert.equal(style.visibility, 'hidden');
  assert.equal(style.pointerEvents, 'none');
  assert.equal(
    style.transition,
    'max-width 260ms cubic-bezier(0.4, 0, 0.2, 1), opacity 200ms ease, ' +
      'transform 260ms cubic-bezier(0.4, 0, 0.2, 1), margin-left 260ms cubic-bezier(0.4, 0, 0.2, 1), ' +
      'visibility 0s linear 260ms',
  );
});

test('减少动态效果时滑块与带入工作按钮直接到位，不展开也不位移', () => {
  const api = load();
  for (const open of [true, false]) {
    const style = api.bringButtonMotionStyle(open, true);
    assert.equal(style.transition, 'none');
    assert.equal(style.transform, 'none');
    assert.equal(style.opacity, open ? 0.85 : 0);
    assert.equal(style.maxWidth, open ? '64px' : '0px');
    assert.equal(style.marginLeft, open ? '0px' : '-6px');
    assert.equal(style.visibility, open ? 'visible' : 'hidden');
    assert.equal(style.pointerEvents, open ? 'auto' : 'none');
  }
});

test('顶栏使用单个滑动胶囊，带入工作按钮常驻 DOM 仅切换展开状态', () => {
  assert.ok(source.includes('h(ModeSlider, { chat, compact })'));
  assert.ok(source.includes("'data-mode-option': label === '聊天' ? 'chat' : 'work'"));
  assert.ok(source.includes("'data-mode-thumb': '1'"));
  assert.ok(source.includes("'data-bring-button': chat ? 'open' : 'closed'"));
  assert.ok(source.includes('...bringButtonMotionStyle(chat, prefersReducedMotion())'));
  assert.ok(source.includes('tabIndex: chat ? undefined : -1'));
  assert.ok(source.includes("'aria-hidden': chat ? undefined : true"));
});

test('标题栏偏移始终使用菜单目标起点，不受过渡中的 rect.left 影响', () => {
  assert.ok(source.includes('const WINDOWS_MENU_START_FALLBACK = 48;'));
  assert.ok(source.includes('let menuStart = WINDOWS_MENU_START_FALLBACK;'));
  assert.ok(source.includes('next = Math.round(menuStart + rect.width) + TITLEBAR_MENU_GAP;'));
  assert.doesNotMatch(source, /else if \(rect\.right > 0\)/);
  assert.match(source, /!menuReady \|\| prefersReducedMotion\(\)/);
});
