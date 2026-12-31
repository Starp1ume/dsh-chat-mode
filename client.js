// ============================================================================
// 正式版：聊天 / 工作双模式插件（Chat / Work）
//
// 聊天模式：在常驻 overlay 层里用租约 webview 内嵌 DeepSeek 官方网页版
//   （默认 https://chat.deepseek.com/，可在设置页改地址）。聊天模式下本插件
//   **没有任何 API 调用**、不触发 Agent 循环、不做后台请求；页面浏览由官方网页
//   自己完成。工作模式就是 DSH 原生 Agent 界面，只有它调用 API、消耗 token。
//
// 本文件实现：
//   - 标题栏「聊天 / 工作」分段切换（选中项使用主题强调色 + title 提示）
//   - 聊天层常驻保活：只切 display，不卸载 DOM、不重载页面
//   - 聊天模式下遮住 DSH 标题栏左上角「收起侧栏」按钮（被聊天层盖住、点了没效果）
//   - 设置页：默认启动模式、网页版地址（https 校验）、记住上次模式、登录恢复开关、
//     「带入工作」模板
//   - 「带入工作模式」一键：读网页当前选中的文字（只读 getSelection().toString()）→
//     切到工作模式 → 模板 + 选中文字用 captureInsertion + insertText 在光标处插入
//     （不覆盖已有草稿、不发送）；没有选中文字 / 脚本失败时回退到原来的粘贴对话框；
//     没有可用会话时暂存为「待带入草稿」（纯内存、最多 10 分钟），
//     工作模式顶部提示条供用户选择「填入当前会话」或「取消」
//   - 登录恢复（默认开启，可关闭）：自动保存 localStorage.userToken 一项，明文存插件
//     localStorage；恢复失败自动清除；详细方案见 research/formal-plan.md §7
//
// 明确不做：
//   - 不读 document.cookie / IndexedDB / 页面 DOM（只执行下面两类固定脚本：
//     登录恢复只读写 userToken；「带入工作」只读 window.getSelection().toString()）
//   - 不分析、不保存用户输入内容；读到的选中文字只放内存、用完即清，不写任何存储
//   - 除上述固定脚本外不调用 executeJavaScript；不保存、不上报任何数据；
//     token / 选中文字不发送到任何地方；无后台轮询或定时请求
// ============================================================================

window.__ModuleLoader__.load({
  id: '@starplume/dsh-chat-mode',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // ------------------------------------------------------------------
    // 常量（全部公开可审计；网页地址由设置在运行期给出）
    // ------------------------------------------------------------------
    const PREF_KEY = 'dsh-chat-mode:prefs:v1'; // 设置（默认模式/网页地址/记住开关等）
    const LEASE_WORKSPACE = 'dsh-chat-mode'; // 租约的 workspace 键（普通字符串）
    const DEFAULT_WEB_URL = 'https://chat.deepseek.com/'; // 设置页的默认网页地址
    const DEFAULT_MODE = 'chat'; // 默认启动模式：聊天（避免无意消耗 token）

    // 标题栏切换控件的左偏移「兜底值」（px，从窗口左边缘算起）。
    // 正常运行时不再依赖它：控件会实时测量 preload 注入的原生菜单宿主
    // [data-windows-menu] 的右边界，再留出 TITLEBAR_MENU_GAP 的间距。
    // 参考（兜底依据）：菜单栏从 48px 开始，[应用]≈48px + 2px 间隙 + [编辑]≈48px ≈ 146px。
    // macOS 使用会话标题栏布局，不依赖此兜底值。
    const TITLEBAR_LEFT_OFFSET = 154;

    // 原生 Windows 菜单宿主选择器（由 preload 的 installWindowsMenu() 注入）。
    // 它的 :host 是 fixed 定位，left 跟随 --dsh-windows-menu-start（展开 48px、收起 84px）。
    const WINDOWS_MENU_SELECTOR = '[data-windows-menu]';

    // 插件控件与原生菜单右边界之间保留的间距（px）。
    const TITLEBAR_MENU_GAP = 8;

    // 聊天模式下把原生菜单左移到这个位置（px），让菜单回到隐藏按钮原来的左边缘，
    // 消除标题栏左侧空白。只覆盖 DSH 的 CSS 变量 --dsh-windows-menu-start，
    // 且只在受控期间生效（html[data-chat-mode-hide-toggle="1"]）；撤销属性后恢复
    // DSH 原值（展开 48px、收起 84px）。菜单和插件切换条都会沿 left 平滑动，而不是瞬移。
    const CHAT_MODE_MENU_START = 12;
    // preload 菜单宿主的默认 left（展开侧栏时 DSH 不在 html 上声明变量，由该兜底生效）。
    const WINDOWS_MENU_START_FALLBACK = 48;

    // 「潮汐」过渡：进入聊天时聊天层从右侧向左漫入，工作主面板被轻轻推向左侧；
    // 回到工作时两者一起向右退潮。位移以 px 计，时长以 ms 计（遵守减少动态效果）。
    const CHAT_TIDE_DISTANCE = 72;
    const WORK_TIDE_RECEDE = 16;
    const CHAT_TIDE_WAKE_WIDTH = 180;
    const TIDE_SWELL_EASE = 'cubic-bezier(0.16, 0.84, 0.24, 1)';
    const TIDE_EBB_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';
    const TIDE_GLIDE_EASE = 'cubic-bezier(0.22, 0.9, 0.24, 1)';
    const TIDE_CHROME_MS = 480;
    const TIDE_CONTROL_HIDE_OPACITY_MS = 220;
    const TIDE_CONTROL_HIDE_TRANSFORM_MS = 300;
    const CHAT_TIDE_ENTER_OPACITY_MS = 300;
    const CHAT_TIDE_ENTER_TRANSFORM_MS = 560;
    const CHAT_TIDE_EXIT_OPACITY_MS = 320;
    const CHAT_TIDE_EXIT_TRANSFORM_MS = 420;

    // 标题栏高度兜底（px）。html 上的 --dsh-windows-titlebar-height 由 preload 设为 40px。
    const TITLEBAR_HEIGHT_FALLBACK = 40;

    // 聊天层顶部下移量（px）：让聊天层不盖住标题栏，并使两个模式的 logo 对齐。
    // 初始值 34 来自用户按截图估算（聊天页 logo y≈30，工作模式 logo y≈64，差 34px）；
    // 不依赖 --dsh-frame-top-clearance，微调时只改这一个常量。
    const CHAT_LAYER_TOP = 34;
    // 覆盖层始终铺满 DSH 主框架。退潮后的聊天层以 translate3d(72px, 0, 0) 隐藏保活，
    // 即使 visibility 已是 hidden，仍会参与父级滚动容器的 scrollable overflow；而 DSH 主框架是
    // overflow: hidden 的 grid，可被程序化/滚动定位移动。这样官方右侧栏收起再展开时会连带把
    // 整个主框架 scrollLeft 推到 72px（左栏与右栏一起左移、右缘留白）。clip 不产生滚动容器，
    // 直接把覆盖层的溢出限制在自己的盒内，不改变退潮位移和可见性动效。
    const CHAT_OVERLAY_ROOT_STYLE = {
      position: 'absolute',
      inset: 0,
      overflow: 'clip',
      pointerEvents: 'none',
      zIndex: 30,
    };

    // ------------------------------------------------------------------
    // 聊天模式下隐藏 DSH 标题栏左上角按钮（受控样式，只作用于下列按钮）
    // 展开状态：侧栏开关，aria-label 为「收起侧边栏 / Collapse sidebar」；
    // 收起状态：同一个开关变为「打开侧边栏 / Open sidebar」，标题栏还多一个「新建会话 / New session」图标。
    // 这些按钮没有稳定的 data-* 属性，class 是构建时自动生成的，因此只能按 aria-label 精确匹配；
    // 收起态的新会话图标用 [data-sidebar-collapsed="true"] 限定，避免误隐藏展开态侧栏里的同名按钮。
    // ------------------------------------------------------------------
    // 常量开关：false 时不隐藏或移动这些按钮；菜单/主面板的潮汐过渡不受影响。
    const HIDE_DSH_SIDEBAR_BUTTON = true;
    // 挂在 <html> 上的属性名；聊天层可见时设为 "1"，撤销时移除。
    const DSH_SIDEBAR_HIDE_ATTR = 'data-chat-mode-hide-toggle';
    // 被潮水暂时淹没的左上空控件（仍占位，不影响标题栏布局）。
    const DSH_CONTROL_SELECTORS = [
      'button[aria-label="收起侧边栏"]',
      'button[aria-label="Collapse sidebar"]',
      'button[aria-label="打开侧边栏"]',
      'button[aria-label="Open sidebar"]',
      '[data-sidebar-collapsed="true"] button[aria-label="新建会话"]',
      '[data-sidebar-collapsed="true"] button[aria-label="New session"]',
    ];
    const DSH_CONTROL_SELECTOR = DSH_CONTROL_SELECTORS.join(', ');
    const DSH_HIDDEN_CONTROL_SELECTOR = DSH_CONTROL_SELECTORS.map(
      (selector) => 'html[' + DSH_SIDEBAR_HIDE_ATTR + '="1"] ' + selector,
    ).join(', ');
    const TIDE_CONTROL_HIDDEN_TRANSFORM = 'translate3d(0, 26px, 0) scale(0.76)';
    const WORK_SURFACE_ATTR = 'data-chat-mode-recede';
    const CHAT_VISIBLE_ATTR = 'data-chat-mode-chat-visible';
    const DARWIN_PLATFORM_SELECTOR = 'html[data-platform="darwin"]';
    const NON_DARWIN_PLATFORM_SELECTOR = 'html:not([data-platform="darwin"])';
    // DSH 的会话正文根节点（只包滚动区与输入区，不含 conversation.header）。
    const CONVERSATION_CONTENT_SELECTOR = '[data-conversation-content]';
    // 插件存活期间常驻 <head> 的动效样式（不再是只在聊天模式插入）：
    // - 被隐藏的 DSH 左上控件下沉淡出，返回时从下方浮起；
    // - 原生菜单的 left 随 --dsh-windows-menu-start 平滑动；
    // - 非 macOS 的工作主面板在聊天层漫入时轻退、变暗，退潮时归位；
    // - macOS 的标题栏与插件切换条同在 CenterColumn 内，若整列退隐会把会话标题
    //   一起左移、变淡，并与 DSH 左上角不随该列移动的原生控件相撞。因此 macOS
    //   只让会话正文 [data-conversation-content] 退隐，标题栏和切换条保持原位。
    // - 系统启用「减少动态效果」时全部关闭，只做即时切换。
    const DSH_TIDE_CSS = [
      'html[' + DSH_SIDEBAR_HIDE_ATTR + '="1"][data-windows-titlebar] { --dsh-windows-menu-start: ' +
        CHAT_MODE_MENU_START + 'px !important; }',
      'html[data-windows-titlebar] [data-windows-menu] { transition: left ' +
        TIDE_CHROME_MS + 'ms ' + TIDE_GLIDE_EASE + ' !important; }',
      DSH_CONTROL_SELECTOR + ' { transition: opacity ' +
        TIDE_CHROME_MS + 'ms ' + TIDE_GLIDE_EASE + ', transform ' +
        TIDE_CHROME_MS + 'ms ' + TIDE_GLIDE_EASE + ', visibility 0s linear 0s !important; }',
      DSH_HIDDEN_CONTROL_SELECTOR + ' { opacity: 0 !important; transform: ' +
        TIDE_CONTROL_HIDDEN_TRANSFORM + ' !important; pointer-events: none !important; visibility: hidden !important; transition: opacity ' +
        TIDE_CONTROL_HIDE_OPACITY_MS + 'ms ' + TIDE_EBB_EASE + ', transform ' +
        TIDE_CONTROL_HIDE_TRANSFORM_MS + 'ms ' + TIDE_EBB_EASE + ', visibility 0s linear ' +
        TIDE_CONTROL_HIDE_TRANSFORM_MS + 'ms !important; }',
      NON_DARWIN_PLATFORM_SELECTOR + ' [' + WORK_SURFACE_ATTR + '] { transition: transform ' +
        CHAT_TIDE_EXIT_TRANSFORM_MS + 'ms ' + TIDE_EBB_EASE + ', opacity ' +
        CHAT_TIDE_EXIT_OPACITY_MS + 'ms ' + TIDE_EBB_EASE + ' !important; }',
      NON_DARWIN_PLATFORM_SELECTOR + '[' + CHAT_VISIBLE_ATTR + '="1"] [' + WORK_SURFACE_ATTR + '] { transform: translate3d(-' +
        WORK_TIDE_RECEDE + 'px, 0, 0); opacity: 0.82; transition: transform ' +
        CHAT_TIDE_ENTER_TRANSFORM_MS + 'ms ' + TIDE_SWELL_EASE + ', opacity ' +
        CHAT_TIDE_ENTER_OPACITY_MS + 'ms ' + TIDE_SWELL_EASE + ' !important; }',
      DARWIN_PLATFORM_SELECTOR + ' [' + WORK_SURFACE_ATTR + '] ' + CONVERSATION_CONTENT_SELECTOR + ' { transition: transform ' +
        CHAT_TIDE_EXIT_TRANSFORM_MS + 'ms ' + TIDE_EBB_EASE + ', opacity ' +
        CHAT_TIDE_EXIT_OPACITY_MS + 'ms ' + TIDE_EBB_EASE + ' !important; }',
      DARWIN_PLATFORM_SELECTOR + '[' + CHAT_VISIBLE_ATTR + '="1"] [' + WORK_SURFACE_ATTR + '] ' + CONVERSATION_CONTENT_SELECTOR + ' { transform: translate3d(-' +
        WORK_TIDE_RECEDE + 'px, 0, 0); opacity: 0.82; transition: transform ' +
        CHAT_TIDE_ENTER_TRANSFORM_MS + 'ms ' + TIDE_SWELL_EASE + ', opacity ' +
        CHAT_TIDE_ENTER_OPACITY_MS + 'ms ' + TIDE_SWELL_EASE + ' !important; }',
      // 网页版语音按钮与状态条动效（只在对应元素渲染时使用）：
      // - 识别中转圈；按钮首次出现轻回弹；录音脉冲光环；状态条里的省略号。
      '@keyframes dsh-chat-mode-voice-spin { to { transform: rotate(360deg); } }',
      '@keyframes dsh-chat-mode-voice-in { 0% { opacity: 0; transform: scale(0.55); } 62% { opacity: 1; transform: scale(1.06); } 100% { opacity: 1; transform: scale(1); } }',
      '@keyframes dsh-chat-mode-voice-pulse { 0% { opacity: 0.55; transform: scale(0.98); } 70% { opacity: 0; transform: scale(1.95); } 100% { opacity: 0; transform: scale(1.95); } }',
      '@keyframes dsh-chat-mode-voice-dot { 0%, 80%, 100% { opacity: 0.25; transform: scale(0.72); } 40% { opacity: 1; transform: scale(1); } }',
      // 进入聊天时一道淡淡的主题色浪光从左向右扫过聊天层；只在聊天层可见（属性=1）期间播放一次，
      // 离开聊天属性撤销后动画自然停止，下次进入重新播放。不挡点击。
      '@keyframes dsh-chat-mode-tide-sheen { 0% { transform: translate3d(-130%, 0, 0) skewX(-12deg); opacity: 0; } 14% { opacity: 1; } 82% { opacity: 1; } 100% { transform: translate3d(265%, 0, 0) skewX(-12deg); opacity: 0; } }',
      'html[' + CHAT_VISIBLE_ATTR + '="1"] [data-chat-tide-sheen] { animation: dsh-chat-mode-tide-sheen 900ms cubic-bezier(0.22, 0.61, 0.36, 1) 60ms both; }',
      '@media (prefers-reduced-motion: reduce) {',
      '  html[data-windows-titlebar] [data-windows-menu], ' + DSH_CONTROL_SELECTOR + ', ' +
        DSH_HIDDEN_CONTROL_SELECTOR + ' { transition: none !important; }',
      '  ' + NON_DARWIN_PLATFORM_SELECTOR + ' [' + WORK_SURFACE_ATTR + '], ' +
        NON_DARWIN_PLATFORM_SELECTOR + '[' + CHAT_VISIBLE_ATTR + '="1"] [' + WORK_SURFACE_ATTR + '], ' +
        DARWIN_PLATFORM_SELECTOR + ' [' + WORK_SURFACE_ATTR + '] ' + CONVERSATION_CONTENT_SELECTOR + ', ' +
        DARWIN_PLATFORM_SELECTOR + '[' + CHAT_VISIBLE_ATTR + '="1"] [' + WORK_SURFACE_ATTR + '] ' + CONVERSATION_CONTENT_SELECTOR +
        ' { transition: none !important; transform: none !important; opacity: 1 !important; }',
      '  [data-chat-mode-voice-button], [data-chat-mode-voice-button] * { animation: none !important; transition: none !important; }',
      '  [data-chat-mode-voice-pulse], [data-chat-mode-voice-wave] { display: none !important; }',
      '  [data-chat-mode-voice-status], [data-chat-mode-voice-status] * { animation: none !important; transition: none !important; }',
      '  [data-chat-mode-voice] { transition: none !important; }',
      '  [data-chat-tide-sheen] { animation: none !important; opacity: 0 !important; }',
      '}',
    ].join('\n');

    // ------------------------------------------------------------------
    // 「带入工作」一键带入（读取网页中选中的文字）
    // ------------------------------------------------------------------
    const BRING_SELECTION_MAX_CHARS = 20000; // 选中文字上限（超出截断并在界面提示）
    const DEFAULT_BRING_TEMPLATE = '以下是我在网页聊天里得出的要点，请整理并记住：\n\n';
    // 待带入草稿的内存保留时长：超过 10 分钟自动清除（一次性定时器，不写存储）。
    const PENDING_BRING_TTL_MS = 10 * 60 * 1000;
    // 提示条「填入当前会话」在无可用会话 / startSession 不可用时显示的固定文案（不拼接任何内容）。
    const BRING_NO_TARGET_TEXT = '请先点 DSH 的『新会话』或选择一个会话，选定后会自动填入';

    // ------------------------------------------------------------------
    // 登录恢复（正式功能，可选，仅限 userToken 一项）
    // ------------------------------------------------------------------
    // 保存位置：插件自己的 localStorage 键（dsh-app://app/ 源）。明文 JSON：
    //   { v: 1, token: "<不透明字符串>", savedAt: <毫秒时间戳> }
    const LOGIN_KEY = 'dsh-chat-mode:login:v1';
    // 只允许在官方聊天站点 origin 下读写 localStorage.userToken。
    const CHAT_ORIGIN = 'https://chat.deepseek.com';

    // 所有 executeJavaScript 的脚本都是写死的字符串常量；token 值只作为「数据」传入
    // （JSON.stringify 后写进模板的数据位），不拼接成可执行代码。
    // 只读 userToken：
    const SCRIPT_READ_USER_TOKEN =
      '(() => { try { const value = localStorage.getItem("userToken"); ' +
      'return typeof value === "string" ? value : ""; } catch (error) { return ""; } })()';
    // 写回 userToken：前缀 + JSON.stringify(token) + 后缀；脚本结构固定、token 只是数据。
    const SCRIPT_WRITE_USER_TOKEN_PREFIX = '(() => { try { const token = ';
    const SCRIPT_WRITE_USER_TOKEN_SUFFIX =
      '; if (typeof token !== "string" || token.length === 0) return false; ' +
      'localStorage.setItem("userToken", token); return true; } catch (error) { return false; } })()';
    // 只读 location.pathname（判断恢复后是否仍在登录页）：
    const SCRIPT_READ_PATHNAME =
      '(() => { try { return location.pathname || ""; } catch (error) { return ""; } })()';
    // 只读用户当前选中的文字（window.getSelection().toString()）：不读 DOM 其他内容、
    // 不读输入框/聊天记录；只在用户点击「带入工作」且页面 origin 完全等于官方站点时执行。
    const SCRIPT_READ_SELECTION =
      '(() => { try { const selection = window.getSelection(); ' +
      'return String(selection ? selection.toString() : ""); } catch (error) { return ""; } })()';

    // 只用已确认存在的主题变量（getComputedStyle 检查结果显示在诊断面板），并带同色系兜底，
    // 避免深字配深底：bg-base 与 label-primary 是成对的中性色，border 用于区分边界。
    const BORDER_COLOR = 'var(--dsw-alias-border, rgba(128,128,128,.45))';
    const LABEL_COLOR = 'var(--dsw-alias-label-primary, #111)';
    // 设置页强调控件与默认滑块蓝色使用 DSH 的主题强调色。--dsw-alias-brand-primary
    // 在浅/深色下是近黑/近白的前景色，不能当高亮底色；平台强调色用这个 accent
    // 变量，旧版 DSH 没有该变量时回退为蓝色。用户另选的滑块颜色不改变该变量。
    const ACCENT_COLOR =
      'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #4d6bfe)';

    // 滑块可选纯色：默认蓝沿用主题强调色，保持现有外观；其余为固定单色。
    // ink 是压在色块上的文字/勾选颜色，白底等亮色使用深色墨以确保可读。
    const SLIDER_COLOR_PRESETS = Object.freeze([
      Object.freeze({ id: 'blue', label: '蓝色', color: ACCENT_COLOR, ink: '#fff' }),
      Object.freeze({ id: 'red', label: '红色', color: '#dc2626', ink: '#fff' }),
      Object.freeze({ id: 'orange', label: '橙色', color: '#c2410c', ink: '#fff' }),
      Object.freeze({ id: 'green', label: '绿色', color: '#15803d', ink: '#fff' }),
      Object.freeze({ id: 'purple', label: '紫色', color: '#7c3aed', ink: '#fff' }),
      Object.freeze({ id: 'pink', label: '粉色', color: '#db2777', ink: '#fff' }),
      Object.freeze({ id: 'white', label: '白色', color: '#ffffff', ink: '#111827' }),
      Object.freeze({ id: 'black', label: '黑色', color: '#111111', ink: '#fff' }),
    ]);
    const DEFAULT_SLIDER_COLOR = 'blue';

    function sliderColorPreset(id = prefs.sliderColor) {
      return SLIDER_COLOR_PRESETS.find((preset) => preset.id === id) || SLIDER_COLOR_PRESETS[0];
    }

    // ------------------------------------------------------------------
    // 设置（localStorage 持久化；读不出/损坏时逐字段回落默认值）
    // ------------------------------------------------------------------
    const prefs = {
      defaultMode: DEFAULT_MODE, // 'chat' | 'work'：不记住上次模式时的启动模式
      sliderColor: DEFAULT_SLIDER_COLOR, // 滑块颜色预设 id；旧偏好缺省或未知值时回退蓝色
      webUrl: DEFAULT_WEB_URL, // 网页版地址（https + 无凭据校验后保存）
      webUrlConfirmedHost: null, // 非 deepseek.com 域名：用户二次确认过的 hostname（否则不放行）
      rememberLast: false, // 是否记住上次使用的模式
      rememberLogin: true, // 是否自动记住登录（默认开；只处理 userToken）
      lastMode: 'chat', // 内部值：上次模式（rememberLast 开启时使用）
      diagOpen: false, // 诊断面板是否展开（仅本地界面偏好）
      bringTemplate: DEFAULT_BRING_TEMPLATE, // 「带入工作」一键带入时加在选中文字前的模板
    };

    function normalizeWebUrl(value) {
      if (typeof value !== 'string') return null;
      const text = value.trim();
      if (!text) return null;
      try {
        const url = new URL(text);
        if (url.protocol !== 'https:' || !url.hostname) return null;
        // 拒绝带用户名/密码的地址（https://user:pass@host/ 形式）
        if (url.username || url.password) return null;
        return url.toString();
      } catch {
        return null;
      }
    }

    // 默认只放行 deepseek.com 及其子域名；其他域名需要用户在设置页二次确认
    function isDeepseekHost(hostname) {
      return (
        typeof hostname === 'string' &&
        (hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com'))
      );
    }

    // loadURL 之前的运行时二次校验（存储值可能被其他脚本改过）：
    // 必须是 https、无凭据；非 deepseek 域名必须在设置页被用户二次确认过。
    // 任一条件不满足就回退默认地址，绝不加载未确认的地址。
    function effectiveChatUrl() {
      const normalized = normalizeWebUrl(prefs.webUrl);
      if (!normalized) return DEFAULT_WEB_URL;
      try {
        const host = new URL(normalized).hostname;
        if (isDeepseekHost(host)) return normalized;
        if (prefs.webUrlConfirmedHost === host) return normalized;
      } catch {
        return DEFAULT_WEB_URL;
      }
      return DEFAULT_WEB_URL;
    }

    function loadPrefs() {
      let raw = null;
      try {
        raw = globalThis.localStorage?.getItem(PREF_KEY);
      } catch {
        raw = null;
      }
      if (!raw) return;
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.defaultMode === 'chat' || parsed.defaultMode === 'work') {
        prefs.defaultMode = parsed.defaultMode;
      }
      prefs.sliderColor = SLIDER_COLOR_PRESETS.some((preset) => preset.id === parsed.sliderColor)
        ? parsed.sliderColor
        : DEFAULT_SLIDER_COLOR;
      const webUrl = normalizeWebUrl(parsed.webUrl);
      if (webUrl) prefs.webUrl = webUrl;
      const confirmedHost = parsed.webUrlConfirmedHost;
      prefs.webUrlConfirmedHost =
        typeof confirmedHost === 'string' && /^[a-z0-9.-]{1,253}$/.test(confirmedHost)
          ? confirmedHost
          : null;
      prefs.rememberLast = parsed.rememberLast === true;
      if (typeof parsed.rememberLogin === 'boolean') prefs.rememberLogin = parsed.rememberLogin;
      prefs.lastMode = parsed.lastMode === 'work' ? 'work' : 'chat';
      prefs.diagOpen = parsed.diagOpen === true;
      if (typeof parsed.bringTemplate === 'string') {
        // 模板只做长度上限保护（不解释内容）；空字符串是合法值（= 不加前缀）
        prefs.bringTemplate = parsed.bringTemplate.slice(0, 4000);
      }
    }

    function savePrefs(patch) {
      if (patch && typeof patch === 'object') {
        const next = { ...patch };
        if (
          Object.prototype.hasOwnProperty.call(next, 'sliderColor') &&
          !SLIDER_COLOR_PRESETS.some((preset) => preset.id === next.sliderColor)
        ) {
          next.sliderColor = DEFAULT_SLIDER_COLOR;
        }
        Object.assign(prefs, next);
      }
      try {
        globalThis.localStorage?.setItem(PREF_KEY, JSON.stringify(prefs));
      } catch {
        // 偏好保存失败不影响功能
      }
    }

    // 启动模式：不记住上次模式 → 默认启动模式；记住 → 上次模式（兜底 chat）
    function resolveStartMode() {
      if (prefs.rememberLast) return prefs.lastMode === 'work' ? 'work' : 'chat';
      return prefs.defaultMode === 'work' ? 'work' : 'chat';
    }

    loadPrefs();

    // ------------------------------------------------------------------
    // 模块级状态（插件卸载即销毁；持久化只发生在 prefs / LOGIN_KEY）
    // ------------------------------------------------------------------
    let version = 0;
    const listeners = new Set();
    const state = {
      mode: resolveStartMode(), // 'chat' | 'work'
      bridge: 'unknown', // unknown | ok | missing
      phase: 'idle', // idle | acquiring | created | loading | ready | failed | no-bridge
      lease: '-',
      partition: '-',
      error: '',
      inspecting: false,
      diagOpen: prefs.diagOpen, // 诊断面板默认隐藏
      geometry: null,
      counters: { domReady: 0, start: 0, stop: 0, navigate: 0, navigateInPage: 0, fail: 0, gone: 0 },
      // 加载遮罩：消除登录恢复时的登录页闪烁；首个页面稳定/恢复结束后撤掉
      mask: true,
      // 「带入工作模式」对话框
      bring: {
        open: false,
        text: '',
        busy: false,
        error: '',
        notice: '',
        toast: '', // 一键带入的短暂提示（例如"已截断到 20000 字"），只显示固定文字
        pending: null, // 待带入草稿的展示信息 { chars, truncated }；正文只在内存变量里
        filling: false, // 提示条「填入当前会话」正在等待无会话路径的自动填入（只临时禁用按钮，不代表没有会话）
      },
      // 网页版语音输入：录音状态（音频与识别文字只在内存中，不写任何存储）
      voice: {
        service: false, // DSH remote.speech 是否可用（与 Harness Agent 同一套语音服务）
        catalogUsable: false, // 当前选中的语音 provider 是否 ready / standby / waking
        phase: 'idle', // idle | requesting | recording | transcribing | feedback
        message: '', // feedback 阶段的提示/错误文案
        error: false,
      },
      // 登录恢复状态（只用于显示状态与长度，绝不保存/显示 token 值本身）
      login: {
        saved: false, // 插件自己的 localStorage 里是否存在已保存副本
        savedLength: 0, // 已保存 token 的长度（仅用于显示"已保存（长度 N）"）
        savedAt: 0, // 保存时间（毫秒），仅用于显示日期
        status: 'idle', // idle | saved | cleared | restoring | restored | still-login | error
        error: '', // 只放通用描述，不放任何数据/异常原文
      },
      events: [],
    };

    let element = null; // <webview> 元素；插件卸载前一直保留
    let lease = null; // { lease, partition }
    let bridge = null; // window.dshDesktop.browser
    let loadIssued = false;
    let inspectTimer = null;
    let hostContainer = null;
    let maskTimer = null; // 加载遮罩兜底定时器（8 秒）
    let toastTimer = null; // 「带入工作」简短提示的自动清除定时器

    // ------------------------------------------------------------------
    // 登录恢复的存储（token 只在内存里；持久化只在 LOGIN_KEY，明文、单键）
    // ------------------------------------------------------------------
    let savedUserToken = null; // 从插件 localStorage 读出的 userToken（不透明字符串）
    let savedTokenAt = 0; // 保存时间（毫秒）
    let restoreAttempted = false; // 本次 webview 生命周期内是否已尝试恢复
    let restoreReloaded = false; // 是否已为恢复写回并触发过一次 reload
    let loggedOutThisRun = false; // 本次运行内检测到用户主动退出后，不再自动恢复
    // 退出检测的启用条件：本次运行内已确认登录（恢复成功，或自动 / 手动保存成功）。
    // 启动时仅从存储载入副本不算确认登录，因此登录页先闪一下的那次导航不会误清副本。
    let loginConfirmedThisRun = false;

    function readLoginStore() {
      let raw = null;
      try {
        raw = globalThis.localStorage?.getItem(LOGIN_KEY);
      } catch {
        return null;
      }
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.token !== 'string' || parsed.token.length === 0) return null;
        return { token: parsed.token, savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0 };
      } catch {
        return null;
      }
    }

    function writeLoginStore(token) {
      try {
        const savedAt = Date.now();
        globalThis.localStorage?.setItem(
          LOGIN_KEY,
          JSON.stringify({ v: 1, token, savedAt }),
        );
        return savedAt;
      } catch {
        return 0;
      }
    }

    function clearLoginStore() {
      try {
        globalThis.localStorage?.removeItem(LOGIN_KEY);
      } catch {
        // 删除失败也继续清空内存状态
      }
    }

    function readStoredToken() {
      const entry = readLoginStore();
      return entry ? entry.token : null;
    }

    // 启动时只把"是否存在/长度/时间"同步到界面状态；值本身留在内存变量里。
    // 注意：这里不改变 state.login.status（启动后仍为初始值 idle），
    // 退出检测也不依赖 status，而是依赖 loginConfirmedThisRun（见下）。
    function refreshLoginState() {
      const entry = readLoginStore();
      savedUserToken = entry ? entry.token : null;
      savedTokenAt = entry ? entry.savedAt : 0;
      state.login.saved = savedUserToken !== null;
      state.login.savedLength = savedUserToken ? savedUserToken.length : 0;
      state.login.savedAt = savedTokenAt;
    }

    function isChatOrigin(url) {
      try {
        return new URL(url).origin === CHAT_ORIGIN;
      } catch {
        return false;
      }
    }

    function isSignInPathname(url) {
      try {
        return new URL(url).pathname.indexOf('/sign_in') === 0;
      } catch {
        return false;
      }
    }

    // 退出检测：只用导航事件自带的 URL（不执行页面脚本、不读页面存储）。
    // 仅当本次运行内已确认登录后才启用，避免恢复流程/首次加载的登录页被误判为"主动退出"。
    function handleSignInNavigation(url) {
      if (!loginConfirmedThisRun) return false;
      if (restoreReloaded) return false; // 恢复写回触发的 reload 过程不算主动退出
      if (!isChatOrigin(url) || !isSignInPathname(url)) return false;
      loggedOutThisRun = true;
      loginConfirmedThisRun = false;
      dropSavedLogin('检测到已退出登录');
      return true;
    }

    // 当前有效的聊天地址：运行时再校验一次（https/无凭据/deepseek 或已确认域名），否则回落默认地址
    function currentChatUrl() {
      return effectiveChatUrl();
    }

    // 登录恢复只对官方 chat.deepseek.com 生效（换自定义地址时不碰登录令牌）
    function isOfficialChatSite() {
      try {
        return new URL(currentChatUrl()).origin === CHAT_ORIGIN;
      } catch {
        return false;
      }
    }

    // 开关关闭时不保留副本（满足"开关关闭时清除已保存的副本"）
    if (!prefs.rememberLogin) clearLoginStore();
    refreshLoginState();

    // 清理第一段 spike 插件遗留的两个自有键（只删键、不读值、不碰其他键；
    // 其中 userToken 是明文登录副本，删除有安全收益）。
    try {
      globalThis.localStorage?.removeItem('dsh-webview-spike:mode:v1');
      globalThis.localStorage?.removeItem('dsh-webview-spike:userToken:v1');
    } catch {
      // 清理失败不影响功能
    }

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    // 只有「记住上次模式」开启时 lastMode 才参与启动决策；始终记录以便开关切换
    function saveMode(mode) {
      savePrefs({ lastMode: mode === 'work' ? 'work' : 'chat' });
    }

    function now() {
      try {
        return new Date().toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        return '--:--:--';
      }
    }

    function firstLine(error) {
      const text = error && typeof error.message === 'string' ? error.message : String(error);
      return text.split('\n')[0].slice(0, 180);
    }

    function notify() {
      version += 1;
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // 单个订阅者异常不影响其他订阅者
        }
      }
    }

    function subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function useSpike() {
      return React.useSyncExternalStore(subscribe, () => version);
    }

    function record(name, detail) {
      const label = detail ? name + ' (' + detail + ')' : name;
      state.events = [{ at: now(), label }, ...state.events].slice(0, 8);
      notify();
    }

    function switchMode(mode) {
      if (mode !== 'chat' && mode !== 'work') return;
      if (state.mode === mode) return;
      state.mode = mode;
      // 切到工作模式时取消正在进行的录音/识别（识别结果不会再写入网页输入框）
      if (mode === 'work') cancelVoice();
      // 切回聊天模式时丢弃内存中的待带入草稿（不跨模式保留，也不写任何存储）
      if (mode === 'chat') clearPendingBring();
      saveMode(mode);
      record(mode === 'chat' ? '切换 → 聊天模式' : '切换 → 工作模式');
      notify();
    }

    function toggleDiag() {
      state.diagOpen = !state.diagOpen;
      savePrefs({ diagOpen: state.diagOpen });
      notify();
    }

    function resetCounters() {
      state.counters = { domReady: 0, start: 0, stop: 0, navigate: 0, navigateInPage: 0, fail: 0, gone: 0 };
      state.events = [];
      record('计数已重置');
    }

    // ------------------------------------------------------------------
    // 「带入工作模式」：只填入、不发送（发送由用户自己决定）
    // ------------------------------------------------------------------
    // composer 桥：注册在 conversation.input.left（session 作用域，hero/composer 两种输入条都会渲染）
    // 的无 UI 组件，会通过标准 prop 收到 inputActions 与 sessionId（见 live Slot 目录 standardProps）。
    // mounted=true 表示当前真的挂着一个可用的会话输入框；只有 mounted 时才拿 actions，
    // 不再用「最近一次上报的 sessionId」这种可能过期的值判断当前状态。
    let composerBridge = { mounted: false, sessionId: null, actions: null };
    // apply 时保存的 Client root Context：点击「填入当前会话」时用它惰性取 ctx.get('uiWorkspace')。
    let appCtx = null;

    // 待带入草稿：每次带入都先放在内存里，由提示条让用户选择目标会话：
    //   - 带入时已有会话（originSessionId 非空）：只有切到另一个/新建会话才自动填入；
    //   - 带入时在新会话窗口（originSessionId 为 null）：之后在任意会话桥接挂载即算「选定」，自动填入。
    // 结构 { id, composed, chars, truncated, originSessionId }；不写任何存储，新的覆盖旧的，正文用完即清除。
    let pendingBring = null;
    let pendingBringSeq = 0;
    let pendingBringTimer = null;
    // 已被自动填入尝试过的 pendingBring.id：模块级记录，桥接组件重挂载（hero→composer、模式切换）也不会重复自动填入。
    let pendingAutoAttemptedId = 0;
    // 「填入当前会话」在无挂载会话时调用 uiWorkspace.startSession 后的兜底定时器（防止按钮一直等待）。
    let pendingFillTimer = null;

    function openBringDialog(notice) {
      state.bring.open = true;
      state.bring.busy = false;
      state.bring.error = '';
      state.bring.notice = typeof notice === 'string' ? notice : '';
      // 对话框默认空文本框；剪贴板只在用户点击「读取剪贴板」时读取一次
      state.bring.text = '';
      notify();
    }

    // 仅在用户点击「读取剪贴板」按钮时调用；读到的内容只放进可编辑文本框，不自动填入、不发送。
    function readClipboardIntoDialog() {
      let clipboard = null;
      try {
        clipboard = globalThis.navigator && globalThis.navigator.clipboard;
      } catch {
        clipboard = null;
      }
      if (!clipboard || typeof clipboard.readText !== 'function') {
        state.bring.notice = '当前环境无法读取剪贴板，请手动粘贴到下方文本框';
        notify();
        return;
      }
      Promise.resolve(clipboard.readText())
        .then((text) => {
          if (typeof text === 'string' && text.length > 0) {
            state.bring.text = text.slice(0, 8000);
            state.bring.notice = '已读取剪贴板，请检查/编辑后再点「确认带入（不发送）」';
          } else {
            state.bring.notice = '剪贴板为空，请手动输入或粘贴';
          }
          notify();
        })
        .catch(() => {
          state.bring.notice = '无法读取剪贴板，请手动粘贴到下方文本框';
          notify();
        });
    }

    function closeBringDialog() {
      state.bring.open = false;
      state.bring.busy = false;
      state.bring.error = '';
      state.bring.notice = '';
      notify();
    }

    // 只插入草稿、不发送：用 captureInsertion + insertText 在光标处插入，
    // 避免 setDraft 整段替换覆盖用户已有内容。
    // 依据（research/extract/conversation-client.js）：
    //   - setDraft 会 root.clear() 后重写整段草稿（:14667-14688，注释 "Replace the whole draft"）；
    //   - insertText 带草稿版本守卫：span.draftRev 与当前 rev 不一致、或输入框正在提交/裁定/已销毁时
    //     返回 false（:14912-14921），因此用户改动过草稿时不会强行插入。
    // 返回 'ok' | 'no-session'（桥/会话不可用）| 'failed'（插入被拒绝）。
    function fillWorkDraft(text) {
      const actions = composerBridge.mounted ? composerBridge.actions : null;
      if (!actions || typeof actions.captureInsertion !== 'function' || typeof actions.insertText !== 'function') {
        return 'no-session';
      }
      try {
        const span = actions.captureInsertion();
        if (!span) return 'failed';
        const applied = actions.insertText(text, span);
        return applied === false ? 'failed' : 'ok';
      } catch {
        return 'failed';
      }
    }

    // 待带入草稿：只更新 UI 展示信息（字数/是否截断），正文仍在内存变量里。
    function refreshPendingBringState() {
      state.bring.pending = pendingBring
        ? { chars: pendingBring.chars, truncated: pendingBring.truncated }
        : null;
      notify();
    }

    // 清除待带入草稿（填入成功 / 取消 / 切回聊天模式 / 超时共用）；幂等，不写存储。
    function clearPendingBring() {
      if (pendingBringTimer) {
        clearTimeout(pendingBringTimer);
        pendingBringTimer = null;
      }
      if (pendingFillTimer) {
        clearTimeout(pendingFillTimer);
        pendingFillTimer = null;
      }
      state.bring.filling = false;
      if (!pendingBring) return;
      pendingBring = null;
      refreshPendingBringState();
    }

    // 暂存待带入草稿（新的覆盖旧的）；10 分钟后一次性定时器自动清除。
    // originSessionId 是点击「带入工作」时的当前会话（拿不到时为 null，表示带入时尚无会话）。
    function setPendingBring(composed, chars, truncated, originSessionId) {
      pendingBringSeq += 1;
      if (pendingFillTimer) {
        clearTimeout(pendingFillTimer);
        pendingFillTimer = null;
      }
      state.bring.filling = false;
      pendingBring = {
        id: pendingBringSeq,
        composed,
        chars,
        truncated,
        originSessionId: typeof originSessionId === 'string' && originSessionId ? originSessionId : null,
      };
      if (pendingBringTimer) {
        clearTimeout(pendingBringTimer);
        pendingBringTimer = null;
      }
      pendingBringTimer = setTimeout(() => {
        pendingBringTimer = null;
        if (!pendingBring) return;
        pendingBring = null;
        state.bring.pending = null;
        record('待带入草稿已过期清除'); // 只记录固定文字，不记录正文
      }, PENDING_BRING_TTL_MS);
      refreshPendingBringState();
    }

    // 提示条按钮「填入当前会话」：任何状态都可点（不再按「有没有会话」置灰）。
    //   - 桥接组件当前已挂载（有可用的会话输入框）：在光标处插入，不新建会话；
    //   - 桥接组件未挂载（新会话窗口 / 空白窗口）：调用 ctx.uiWorkspace.startSession(undefined)
    //     新建并打开一个空白会话，然后由 ComposerBridge 在新会话挂载后按自动填入规则填入一次。
    //     点击后按钮临时禁用（filling）直到填入完成或失败，防止连点。
    //   - startSession 不可用、同步抛错或 5 秒内没有等到会话：显示固定文案并保留草稿。
    // 只传无参数 startSession：不使用 prompt/其它 options，不会发送消息、不会启动 Agent。
    // 依据：research/extract/current/workspace-client.js:1500-1528（options 为空时 initializeDraft=false；
    // target 取「当前工作区 → 最近工作区」，没有工作区时 clearMain 回到新会话窗口）、
    // :1477-1491 openWorkspaceSession 只做 connectBlank + replaceMain（不发送、不启动 Agent）。
    function fillPendingFromBar() {
      if (!pendingBring || state.bring.filling) return;
      const pending = pendingBring;
      if (composerBridge.mounted && composerBridge.actions) {
        const result = fillWorkDraft(pending.composed);
        if (result === 'ok') {
          clearPendingBring();
          record('已填入待带入草稿（' + pending.chars + ' 字，未发送）');
          showBringToast('已填入（' + pending.chars + ' 字，未发送）');
          return;
        }
        if (result === 'failed') {
          showBringToast('填入失败：请等输入框就绪后再点一次（不会覆盖已有草稿）');
          return;
        }
        // 'no-session'：挂载状态刚好失效，改走新建空白会话路径
      }
      startSessionForPendingBring();
    }

    // 无挂载会话时：让 DSH 新建并打开一个空白会话（不传任何 options、不用 prompt），
    // 随后由 ComposerBridge 判定「来源是新会话窗口」时自动填入一次。
    // 服务通过 ctx.get('uiWorkspace') 惰性获取（该服务由官方 ui-workspace 包提供，
    // 第三方插件同样可用；参考 dsh-better-sidebar lib/client.js:18264-18265 的用法）。
    function startSessionForPendingBring() {
      let uiWorkspace = null;
      try {
        uiWorkspace = appCtx ? appCtx.get('uiWorkspace') : null;
      } catch {
        uiWorkspace = null;
      }
      if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
        showBringToast(BRING_NO_TARGET_TEXT);
        return;
      }
      state.bring.filling = true;
      notify();
      try {
        uiWorkspace.startSession(); // undefined：不传 options，不用 prompt，不发送消息
      } catch {
        state.bring.filling = false;
        notify();
        showBringToast(BRING_NO_TARGET_TEXT);
        return;
      }
      if (pendingFillTimer) clearTimeout(pendingFillTimer);
      pendingFillTimer = setTimeout(() => {
        pendingFillTimer = null;
        if (!state.bring.filling) return;
        state.bring.filling = false;
        notify();
        if (pendingBring) showBringToast(BRING_NO_TARGET_TEXT);
      }, 5000);
    }

    // 提示条按钮「取消」：立即丢弃内存中的待带入草稿。
    function cancelPendingBring() {
      if (!pendingBring) return;
      clearPendingBring();
      record('已取消待带入草稿');
    }

    function submitBring() {
      if (state.bring.busy) return;
      const text = typeof state.bring.text === 'string' ? state.bring.text.trim() : '';
      if (!text) {
        state.bring.error = '内容为空：请先输入，或从聊天页里选中文字后复制再粘贴';
        notify();
        return;
      }
      state.bring.busy = true;
      state.bring.error = '';
      notify();
      // 先切到工作模式，让输入框可见（切换只是 display 变化，不会重载任何页面）
      if (state.mode !== 'work') switchMode('work');
      // 给 React 一次提交/挂载的时机，再尝试填入
      setTimeout(() => {
        const result = fillWorkDraft(text);
        state.bring.busy = false;
        if (result === 'ok') {
          record('已把内容填入工作模式输入框（未发送）');
          closeBringDialog();
          return;
        }
        state.bring.error =
          result === 'no-session'
            ? '工作模式还没有打开的会话：请先在「工作」里新建或打开一个会话，再重新点「带入工作」。'
            : '填入失败：输入框暂时不可用，请重试或手动粘贴到输入框。';
        notify();
      }, 120);
    }

    // 一键带入的短暂提示（只显示固定文字；6 秒后自动消失）
    function showBringToast(text) {
      if (toastTimer) clearTimeout(toastTimer);
      state.bring.toast = typeof text === 'string' ? text : '';
      notify();
      toastTimer = setTimeout(() => {
        toastTimer = null;
        state.bring.toast = '';
        notify();
      }, 6000);
    }

    // 一键带入：用户点击「带入工作」时调用。
    // 只在官方 origin（完全相等）的 webview 上、由用户点击触发执行固定脚本；
    // 读到的选中文字只放内存，填入后立即丢弃，不写存储、不打印内容。
    function startBringFromSelection() {
      if (state.bring.busy) return;
      const view = element;
      let currentUrl = '';
      try {
        currentUrl = view && typeof view.getURL === 'function' ? view.getURL() : '';
      } catch {
        currentUrl = '';
      }
      if (!view || typeof view.executeJavaScript !== 'function' || !isChatOrigin(currentUrl)) {
        openBringDialog(
          '当前没有可用的官方聊天页面（或 webview 尚未创建）：未读取选中文字，请手动粘贴到下方文本框。',
        );
        return;
      }
      state.bring.busy = true;
      notify();
      Promise.resolve()
        .then(() => view.executeJavaScript(SCRIPT_READ_SELECTION))
        .then((raw) => {
          state.bring.busy = false;
          const selection = typeof raw === 'string' ? raw : '';
          if (!selection.trim()) {
            openBringDialog(
              '没有读到选中的文字：请先在网页里选中文字再点「带入工作」；也可以手动粘贴到下方文本框。',
            );
            return;
          }
          let text = selection;
          let truncated = false;
          if (text.length > BRING_SELECTION_MAX_CHARS) {
            text = text.slice(0, BRING_SELECTION_MAX_CHARS);
            truncated = true;
          }
          const template =
            typeof prefs.bringTemplate === 'string' ? prefs.bringTemplate : DEFAULT_BRING_TEMPLATE;
          deliverBringText(template + text, text.length, truncated);
        })
        .catch(() => {
          state.bring.busy = false;
          openBringDialog('读取选中文字失败：请手动粘贴到下方文本框。');
        });
    }

    // 每次「带入工作」都只把「模板 + 选中文字」放入内存待带入草稿，并切到工作模式显示提示条；
    // 不再立即插入当前会话。正文只在内存里，日志只记录固定文字与字数。
    function deliverBringText(composed, chars, truncated) {
      // 带入时的来源会话：只看桥接组件当前是否真的挂载（不要用可能过期的「最近一次会话」）。
      // mounted=true 表示带入发生在已有会话里；mounted=false 表示发生在「新会话窗口」，
      // 此时 originSessionId 记 null，之后在任意会话桥接挂载都算「选定」，允许自动填入。
      const originSessionId =
        composerBridge.mounted && composerBridge.sessionId ? composerBridge.sessionId : null;
      if (state.mode !== 'work') switchMode('work');
      setPendingBring(composed, chars, truncated, originSessionId);
      state.bring.busy = false;
      record('已带入选中文字（' + chars + ' 字，等待选择会话）');
      if (state.bring.open) closeBringDialog();
      if (truncated) {
        showBringToast(
          '选中文字超过 ' +
            BRING_SELECTION_MAX_CHARS +
            ' 字，已截断到 ' +
            BRING_SELECTION_MAX_CHARS +
            ' 字',
        );
      }
      notify();
    }

    // conversation.input.left 的桥接组件（session 作用域；hero 与 composer 两种输入条都会渲染，
    // 因此空白会话的新会话窗口也能挂上桥、拿到 inputActions + sessionId）。
    // 把「当前是否挂载」「当前会话 id」「inputActions」存到模块变量；绝不调用 submit。
    // 待带入草稿的自动填入规则：
    //   - 带入时已有会话（originSessionId 非空）：只有切到另一个/新建会话才自动填入一次；
    //   - 带入时在新会话窗口（originSessionId 为 null）：之后在任意会话挂载都算「选定」，自动填入一次；
    //   - 每个 pending 只自动尝试一次（模块级 pendingAutoAttemptedId，模式来回切换/重新挂载都不会重复）；
    //   - 失败不清除草稿，留给提示条手动重试；正文始终只在内存里。
    function ComposerBridge(props) {
      const actions = (props && props.inputActions) || null;
      const sessionId = (props && props.sessionId) || null;
      React.useEffect(() => {
        composerBridge = { mounted: true, sessionId, actions };
        notify();
        const pending = pendingBring;
        if (pending && sessionId && actions && pendingAutoAttemptedId !== pending.id) {
          const fromNewSessionWindow = pending.originSessionId === null;
          const switchedToAnotherSession =
            pending.originSessionId !== null && sessionId !== pending.originSessionId;
          if (fromNewSessionWindow || switchedToAnotherSession) {
            pendingAutoAttemptedId = pending.id; // 每个 pending 只自动尝试一次
            const result = fillWorkDraft(pending.composed);
            if (result === 'ok') {
              clearPendingBring();
              record('已自动填入待带入草稿（' + pending.chars + ' 字，未发送）');
              showBringToast('已填入（' + pending.chars + ' 字，未发送）');
            } else {
              record('待带入草稿自动填入未完成，等待手动重试');
            }
          }
        }
        return () => {
          if (composerBridge.mounted && composerBridge.sessionId === sessionId) {
            composerBridge = { mounted: false, sessionId: null, actions: null };
          }
        };
      }, [actions, sessionId]);
      return null;
    }

    function refreshGeometry() {
      const layer = hostContainer
        ? hostContainer.closest('[data-chat-layer]')
        : null;
      const rect = layer ? layer.getBoundingClientRect() : null;
      let clearance = '';
      try {
        clearance = getComputedStyle(document.documentElement)
          .getPropertyValue('--dsh-frame-top-clearance')
          .trim();
      } catch {
        clearance = '';
      }
      state.geometry = {
        layer: rect
          ? {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              w: Math.round(rect.width),
              h: Math.round(rect.height),
            }
          : null,
        viewport: { w: globalThis.innerWidth, h: globalThis.innerHeight },
        clearance: clearance || '(未定义)',
        chatVisible: state.mode === 'chat',
        chatWidth: element ? Math.round(element.getBoundingClientRect().width) : 0,
        chatHeight: element ? Math.round(element.getBoundingClientRect().height) : 0,
      };
      notify();
    }

    function startInspect() {
      if (state.mode !== 'chat') return;
      if (inspectTimer) clearTimeout(inspectTimer);
      state.inspecting = true;
      refreshGeometry();
      record('覆盖检查：聊天层半透明 3 秒');
      inspectTimer = setTimeout(() => {
        inspectTimer = null;
        state.inspecting = false;
        notify();
      }, 3000);
    }

    // ------------------------------------------------------------------
    // webview 生命周期：acquire → 创建元素 → 挂事件 → 首次 dom-ready 后 loadURL
    // ------------------------------------------------------------------
    function releaseWebview() {
      cancelVoice();
      if (inspectTimer) {
        clearTimeout(inspectTimer);
        inspectTimer = null;
      }
      if (element) {
        try {
          if (element.parentNode) element.parentNode.removeChild(element);
        } catch {
          // 忽略清理异常
        }
        element = null;
      }
      if (bridge && lease) {
        try {
          Promise.resolve(bridge.release(lease.lease)).catch(() => {});
        } catch {
          // 忽略释放异常
        }
      }
      lease = null;
      bridge = null;
      loadIssued = false;
      // 新 webview 生命周期：允许再次尝试一次登录恢复（savedUserToken 保留在插件 localStorage）
      restoreAttempted = false;
      restoreReloaded = false;
      // 下一轮加载前先盖住，避免重建过程中露出登录页/空白页
      state.mask = true;
      if (maskTimer) {
        clearTimeout(maskTimer);
        maskTimer = null;
      }
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      state.bring.toast = '';
    }

    function retryWebview() {
      if (element) return;
      releaseWebview();
      state.phase = 'idle';
      state.bridge = 'unknown';
      state.error = '';
      state.lease = '-';
      state.partition = '-';
      notify();
      if (hostContainer) ensureWebview(hostContainer);
    }

    // ------------------------------------------------------------------
    // 登录恢复（自动保存，仅限 userToken 一项；默认开启，可关闭）
    // ------------------------------------------------------------------
    // 说明：token 视为不透明字符串，不打印、不记录、不上报；只写进插件自己的
    // localStorage 键 LOGIN_KEY（明文，设置页有风险提示），只写回官方站点页面的
    // localStorage.userToken，不读 cookie / IndexedDB / 页面 DOM。
    // 脚本结构固定，token 只经 JSON.stringify 写进数据位（不是可执行代码拼接）。
    function writeTokenScript(token) {
      return (
        SCRIPT_WRITE_USER_TOKEN_PREFIX + JSON.stringify(token) + SCRIPT_WRITE_USER_TOKEN_SUFFIX
      );
    }

    function clearMask() {
      if (maskTimer) {
        clearTimeout(maskTimer);
        maskTimer = null;
      }
      if (state.mask) {
        state.mask = false;
        notify();
      }
    }

    // 清除已保存副本（token 无效/用户主动退出时调用），静默、不显示 token 值。
    function dropSavedLogin(reason) {
      clearLoginStore();
      savedUserToken = null;
      savedTokenAt = 0;
      state.login.saved = false;
      state.login.savedLength = 0;
      state.login.savedAt = 0;
      state.login.status = 'still-login';
      state.login.error = '';
      loginConfirmedThisRun = false;
      clearMask();
      record('已清除已保存的登录副本' + (reason ? '（' + reason + '）' : ''));
      notify();
    }

    // 仅在「webview 首次加载到聊天站点」后尝试一次恢复，不重试、不循环。
    function maybeRestoreLogin(view) {
      if (!view || restoreAttempted) return;
      if (!prefs.rememberLogin) return; // 开关关闭：不恢复
      if (loggedOutThisRun) return; // 本次运行已检测到主动退出：不再自动恢复
      if (!isOfficialChatSite()) return; // 自定义地址：不碰官方站点的登录令牌
      if (typeof view.executeJavaScript !== 'function') return;
      if (!savedUserToken) return;
      const currentUrl = typeof view.getURL === 'function' ? view.getURL() : '';
      if (!isChatOrigin(currentUrl)) return;
      restoreAttempted = true;
      state.login.status = 'restoring';
      state.mask = true; // 恢复期间保持遮罩，消除登录页闪烁
      record('登录恢复：检测到已保存 token，尝试写回');
      notify();
      Promise.resolve()
        .then(() => view.executeJavaScript(writeTokenScript(savedUserToken)))
        .then((ok) => {
          if (ok !== true) {
            dropSavedLogin('写回未生效');
            return;
          }
          restoreReloaded = true;
          record('登录恢复：写回完成，重新加载一次');
          try {
            view.reload();
          } catch {
            restoreReloaded = false;
            dropSavedLogin('重新加载失败');
          }
        })
        .catch(() => {
          // 静默：不显示错误细节、不影响其它功能
          dropSavedLogin('执行失败');
        });
    }

    // 开关开启时，在页面加载完成、主框架站内跳转和开启开关时自动保存。
    // 只读官方聊天页的 userToken；令牌未变化时不重复写入，不轮询。
    function autoSaveLogin(view) {
      if (!prefs.rememberLogin || !view || state.login.status === 'restoring') return;
      if (!isOfficialChatSite() || typeof view.executeJavaScript !== 'function') return;
      const currentUrl = typeof view.getURL === 'function' ? view.getURL() : '';
      if (!isChatOrigin(currentUrl) || isSignInPathname(currentUrl)) return;
      Promise.resolve()
        .then(() => view.executeJavaScript(SCRIPT_READ_USER_TOKEN))
        .then((token) => {
          // 读取可能等待页面加载：期间关闭开关或退出登录后，不再保存。
          if (!prefs.rememberLogin) return;
          const url = typeof view.getURL === 'function' ? view.getURL() : '';
          if (!isChatOrigin(url) || isSignInPathname(url)) return;
          if (typeof token !== 'string' || token.length === 0) return;
          loginConfirmedThisRun = true;
          loggedOutThisRun = false;
          restoreAttempted = true; // 本次已经登录，后续导航不再注入旧副本或重载。
          if (token === savedUserToken) return;
          const savedAt = writeLoginStore(token);
          if (savedAt <= 0) return;
          savedUserToken = token;
          savedTokenAt = savedAt;
          state.login.saved = true;
          state.login.savedLength = token.length;
          state.login.savedAt = savedAt;
          if (state.login.status !== 'restored') state.login.status = 'saved';
          state.login.error = '';
          record('已自动保存登录信息（长度 ' + token.length + '）');
          notify();
        })
        .catch(() => {
          // 自动保存失败保持静默，保留已有副本，后续正常导航时再检查。
        });
    }

    // 恢复写回并 reload 后，只读 location.pathname 判断是否仍在登录页。
    function checkLoginPageResult(view) {
      if (!view) return;
      if (!restoreReloaded) {
        // 恢复进行中（写回还没完成）：保持遮罩，不做判断
        if (state.login.status === 'restoring') return;
        // 非恢复流程的普通加载完成：撤掉遮罩
        clearMask();
        return;
      }
      restoreReloaded = false;
      if (typeof view.executeJavaScript !== 'function') {
        dropSavedLogin('页面不可用');
        return;
      }
      Promise.resolve()
        .then(() => view.executeJavaScript(SCRIPT_READ_PATHNAME))
        .then((pathname) => {
          const stillLogin = typeof pathname === 'string' && pathname.indexOf('/sign_in') === 0;
          if (stillLogin) {
            state.login.status = 'still-login';
            dropSavedLogin('恢复后仍在登录页');
            return;
          }
          state.login.status = 'restored';
          loginConfirmedThisRun = true; // 本次运行内确认已登录 → 之后才启用退出检测
          clearMask();
          record('登录恢复：已恢复');
          notify();
          // 恢复成功后刷新已保存副本（token 可能被站点轮换）
          autoSaveLogin(view);
        })
        .catch(() => {
          dropSavedLogin('路径检查失败');
        });
    }

    // 「保存登录」：只在用户点击时执行；只读 localStorage.userToken 一项。
    function saveLogin() {
      if (!prefs.rememberLogin) {
        state.login.status = 'error';
        state.login.error = '请先在「设置 → 聊天模式」中开启「记住登录」';
        record('保存登录：开关未开启，已拒绝');
        notify();
        return;
      }
      if (!element || typeof element.executeJavaScript !== 'function') {
        state.login.status = 'error';
        state.login.error = 'webview 尚未创建或不可用';
        record('保存登录：webview 不可用');
        notify();
        return;
      }
      const currentUrl = typeof element.getURL === 'function' ? element.getURL() : '';
      if (!isChatOrigin(currentUrl)) {
        state.login.status = 'error';
        state.login.error = '当前不在 chat.deepseek.com，已拒绝保存';
        record('保存登录：origin 不符，已拒绝');
        notify();
        return;
      }
      record('保存登录：读取 userToken（只读一项）');
      Promise.resolve()
        .then(() => element.executeJavaScript(SCRIPT_READ_USER_TOKEN))
        .then((token) => {
          if (!prefs.rememberLogin) return;
          if (typeof token !== 'string' || token.length === 0) {
            state.login.status = 'error';
            state.login.error = '页面中没有可读取的 userToken（可能尚未登录）';
            record('保存登录：未找到 userToken');
            notify();
            return;
          }
          const savedAt = writeLoginStore(token);
          if (savedAt <= 0) {
            state.login.status = 'error';
            state.login.error = '本地保存失败';
            record('保存登录：本地保存失败');
            notify();
            return;
          }
          savedUserToken = token;
          savedTokenAt = savedAt;
          state.login.saved = true;
          state.login.savedLength = token.length;
          state.login.savedAt = savedAt;
          state.login.status = 'saved';
          state.login.error = '';
          loginConfirmedThisRun = true;
          loggedOutThisRun = false;
          restoreAttempted = true;
          record('登录信息已保存（长度 ' + token.length + '）');
          notify();
        })
        .catch(() => {
          state.login.status = 'error';
          state.login.error = '读取失败（详情不记录）';
          record('保存登录：读取失败（静默）');
          notify();
        });
    }

    // 清除时同时关闭自动保存，避免仍登录的页面在下一次导航时把副本存回。
    function clearSavedLogin() {
      savePrefs({ rememberLogin: false });
      clearLoginStore();
      loginConfirmedThisRun = false;
      loggedOutThisRun = true;
      savedUserToken = null;
      savedTokenAt = 0;
      restoreAttempted = false;
      restoreReloaded = false;
      state.login.saved = false;
      state.login.savedLength = 0;
      state.login.savedAt = 0;
      state.login.status = 'cleared';
      state.login.error = '';
      record('已清除保存的登录信息');
      notify();
    }

    function ensureWebview(container) {
      if (!container) return;
      hostContainer = container;
      if (element) {
        if (element.parentNode !== container) container.appendChild(element);
        return;
      }
      if (state.phase !== 'idle') return;

      const carrier = globalThis.dshDesktop;
      const browser =
        carrier && carrier.protocolVersion === 1 && carrier.browser
          ? carrier.browser
          : undefined;
      if (!browser) {
        state.bridge = 'missing';
        state.phase = 'no-bridge';
        state.error = '当前环境没有 dshDesktop.browser（非桌面主窗口），无法创建 webview。';
        notify();
        return;
      }

      state.bridge = 'ok';
      state.phase = 'acquiring';
      notify();

      Promise.resolve()
        .then(() => browser.acquire(LEASE_WORKSPACE))
        .then((reservation) => {
          if (
            !reservation ||
            typeof reservation.lease !== 'string' ||
            typeof reservation.partition !== 'string'
          ) {
            throw new Error('acquire 返回值无效');
          }
          lease = { lease: reservation.lease, partition: reservation.partition };
          state.lease = reservation.lease;
          state.partition = reservation.partition;
          state.phase = 'created';
          record('acquire 成功');

          const view = document.createElement('webview');
          // about:blank#<lease> 是主进程 will-attach-webview 放行的握手条件
          view.setAttribute('name', reservation.lease);
          view.setAttribute('partition', reservation.partition);
          view.setAttribute('src', 'about:blank#' + reservation.lease);
          view.setAttribute('data-sidebar-browser-frame', 'webview');
          view.className = 'dsh-chat-mode-frame';
          view.setAttribute(
            'style',
            'display:flex;width:100%;height:100%;border:0;' +
              'background:var(--dsw-alias-bg-base,#fff);',
          );

          // —— 只监听事件与计数；不读页面内容、不注入脚本（登录恢复除外） ——
          view.addEventListener('did-start-loading', () => {
            state.counters.start += 1;
            record('did-start-loading');
          });
          view.addEventListener('did-stop-loading', () => {
            state.counters.stop += 1;
            if (loadIssued && state.phase !== 'failed') state.phase = 'ready';
            record('did-stop-loading');
            // 恢复写回后 reload 完成时只读 pathname 判断结果；恢复进行中继续保持遮罩
            checkLoginPageResult(view);
            autoSaveLogin(view);
          });
          view.addEventListener('did-navigate', (event) => {
            state.counters.navigate += 1;
            // 主框架跳转（含登录跳转）时取消正在进行的录音/识别，避免把文字写进新页面。
            cancelVoice();
            // webview 的 did-navigate 只代表主框架导航，不再区分子框架
            record('did-navigate（导航）');
            const target = event && typeof event.url === 'string' ? event.url : '';
            // 运行中检测到用户主动退出（进入 /sign_in）：清除已保存副本，本次运行不再自动恢复。
            // 仅当本次运行已确认登录后才生效（见 handleSignInNavigation），避免登录页先闪一下时误清副本。
            if (handleSignInNavigation(target)) return;
            // 首次导航到聊天站点后，若存在已保存 token 且开关开启则尝试恢复一次。
            // 注意：这里是登录恢复的触发点（spike 时期在另一处，后改为 did-navigate）；
            // 若恢复没有发生，这是第一个排查点（确认 did-navigate 是否到达、url 是否已是 chat 域）。
            maybeRestoreLogin(view);
          });
          // SPA 登录 / 退出不会触发 did-navigate；主框架跳转时检测退出或自动保存。
          view.addEventListener('did-navigate-in-page', (event) => {
            if (!event || event.isMainFrame !== true) return;
            // SPA 站内导航也视为离开当前会话；取消录音/识别，避免结果落入新会话。
            cancelVoice();
            state.counters.navigateInPage += 1;
            record('did-navigate-in-page（页面内导航）');
            if (!handleSignInNavigation(typeof event.url === 'string' ? event.url : '')) {
              autoSaveLogin(view);
            }
          });
          view.addEventListener('did-fail-load', (event) => {
            const code = event && typeof event.errorCode === 'number' ? event.errorCode : 0;
            cancelVoice();
            if (code === -3) return; // ERR_ABORTED：用户主动中断，不算失败
            state.counters.fail += 1;
            state.phase = 'failed';
            state.error = 'did-fail-load errorCode=' + code;
            record('did-fail-load', 'errorCode=' + code);
            clearMask();
          });
          view.addEventListener('dom-ready', () => {
            state.counters.domReady += 1;
            if (!loadIssued) {
              loadIssued = true;
              state.phase = 'loading';
              record('dom-ready → loadURL 开始');
              try {
                Promise.resolve(view.loadURL(currentChatUrl())).catch((error) => {
                  state.phase = 'failed';
                  state.error = firstLine(error);
                  record('loadURL 失败');
                  clearMask();
                });
              } catch (error) {
                state.phase = 'failed';
                state.error = firstLine(error);
                record('loadURL 抛错');
                clearMask();
              }
            } else {
              // webview 的 dom-ready 事件在每次新 document 就绪时触发；
              // 正常情况下首次加载完成后不应再出现第二次（出现即说明发生了重载）。
              record('dom-ready（第二次及以后）');
            }
          });
          view.addEventListener('render-process-gone', () => {
            state.counters.gone += 1;
            cancelVoice();
            record('render-process-gone');
          });
          view.addEventListener('destroyed', () => {
            cancelVoice();
            record('webview destroyed');
          });

          element = view;
          container.appendChild(view);
          record('webview 已挂载');
          // 遮罩兜底：8 秒还没撤掉就强制撤掉，避免一直挡住界面
          if (maskTimer) clearTimeout(maskTimer);
          maskTimer = setTimeout(() => {
            maskTimer = null;
            if (state.mask) {
              state.mask = false;
              record('遮罩兜底超时，已撤掉');
              notify();
            }
          }, 8000);
          notify();
        })
        .catch((error) => {
          state.phase = 'failed';
          state.bridge = state.bridge === 'unknown' ? 'missing' : state.bridge;
          state.error = firstLine(error);
          record('acquire / 创建失败');
        });
    }

    // ------------------------------------------------------------------
    // UI
    // ------------------------------------------------------------------
    function button(label, onClick, options) {
      const opts = options || {};
      const active = opts.active === true;
      const warn = opts.tone === 'warn';
      const disabled = opts.disabled === true;
      return h(
        'button',
        {
          type: 'button',
          title: opts.title || label,
          disabled,
          onClick: disabled ? undefined : onClick,
          style: {
            font: 'inherit',
            fontSize: 12,
            lineHeight: '18px',
            padding: '3px 10px',
            borderRadius: 6,
            cursor: disabled ? 'default' : 'pointer',
            opacity: disabled ? 0.5 : 1,
            border: '1px solid ' + (active ? 'transparent' : BORDER_COLOR),
            background: active
              ? warn
                ? 'var(--dsw-alias-state-warning-strong, #d97706)'
                : 'var(--dsw-alias-brand-primary, #4d6bfe)'
              : 'transparent',
            color: active ? '#fff' : LABEL_COLOR,
            whiteSpace: 'nowrap',
          },
        },
        label,
      );
    }

    function checkbox(label, checked, onChange) {
      return h(
        'label',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            cursor: 'pointer',
            userSelect: 'none',
          },
        },
        h('input', {
          type: 'checkbox',
          checked,
          onChange: (event) => onChange(event.target.checked),
        }),
        label,
      );
    }

    // -webkit-app-region 不是标准 CSSStyleDeclaration 属性，用 ref 直接 setProperty 最稳。
    function noDrag(node) {
      if (!node) return;
      try {
        node.style.setProperty('-webkit-app-region', 'no-drag');
      } catch {
        // 老环境忽略
      }
    }

    // 标题栏「聊天 / 工作」使用真正的滑动胶囊：两个标签保持透明，由同一个指示层在两段之间平移。
    // 稍微回弹的潮汐缓动 + 随宽度变化，滑动时像一滴水被推向另一侧，而不是底色瞬切。
    const MODE_CONTROL_GAP = 6;
    const MODE_THUMB_SLIDE_MS = 420;
    const MODE_THUMB_EASE = 'cubic-bezier(0.32, 1.18, 0.56, 1)';
    const MODE_THUMB_LABEL_MS = 300;
    const TIDE_BRING_OPEN_MAX_WIDTH = 64;
    const TIDE_BRING_HIDDEN_TRANSFORM = 'translate3d(-10px, 0, 0) scale(0.92)';
    const TIDE_BRING_ENTER_MS = 380;
    const TIDE_BRING_ENTER_DELAY_MS = 90;
    const TIDE_BRING_ENTER_OPACITY_MS = 260;
    const TIDE_BRING_EXIT_MS = 260;
    const TIDE_BRING_EXIT_OPACITY_MS = 200;

    function modeThumbStyle(thumb, animate, reducedMotion = false) {
      if (!thumb) {
        return {
          position: 'absolute',
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          opacity: 0,
          pointerEvents: 'none',
          transform: 'translate3d(0, 0, 0)',
        };
      }
      const sliderColor = sliderColorPreset();
      return {
        position: 'absolute',
        left: 0,
        top: 0,
        zIndex: 0,
        width: thumb.width,
        height: thumb.height,
        opacity: 1,
        pointerEvents: 'none',
        borderRadius: 4,
        background: sliderColor.color,
        boxShadow:
          '0 0 0 1px color-mix(in srgb, ' + sliderColor.color + ' 68%, ' + LABEL_COLOR + '), ' +
          '0 2px 8px color-mix(in srgb, ' + sliderColor.color +
          ' 34%, transparent), inset 0 1px 0 rgba(255,255,255,.16)',
        transform: 'translate3d(' + thumb.x + 'px, ' + thumb.y + 'px, 0)',
        willChange: 'transform',
        transition: animate && !reducedMotion
          ? 'transform ' + MODE_THUMB_SLIDE_MS + 'ms ' + MODE_THUMB_EASE +
            ', width ' + MODE_THUMB_SLIDE_MS + 'ms ' + MODE_THUMB_EASE +
            ', height ' + MODE_THUMB_SLIDE_MS + 'ms ' + MODE_THUMB_EASE
          : 'none',
      };
    }

    // 「带入工作」始终留在 DOM 中：进入聊天时像潮水漫上来一样向右展开并淡入，
    // 返回工作时向左收拢淡出。收起态的负外边距抵消 flex gap，不在顶栏留下空位。
    function bringButtonMotionStyle(open, reducedMotion = false) {
      if (reducedMotion) {
        return {
          maxWidth: open ? TIDE_BRING_OPEN_MAX_WIDTH + 'px' : '0px',
          marginLeft: open ? '0px' : '-' + MODE_CONTROL_GAP + 'px',
          opacity: open ? 0.85 : 0,
          transform: 'none',
          visibility: open ? 'visible' : 'hidden',
          pointerEvents: open ? 'auto' : 'none',
          transition: 'none',
        };
      }
      if (open) {
        return {
          maxWidth: TIDE_BRING_OPEN_MAX_WIDTH + 'px',
          marginLeft: '0px',
          opacity: 0.85,
          transform: 'translate3d(0, 0, 0) scale(1)',
          visibility: 'visible',
          pointerEvents: 'auto',
          transition:
            'max-width ' + TIDE_BRING_ENTER_MS + 'ms ' + TIDE_SWELL_EASE +
              ' ' + TIDE_BRING_ENTER_DELAY_MS + 'ms, ' +
            'opacity ' + TIDE_BRING_ENTER_OPACITY_MS + 'ms ease ' +
              TIDE_BRING_ENTER_DELAY_MS + 'ms, ' +
            'transform ' + TIDE_BRING_ENTER_MS + 'ms ' + TIDE_SWELL_EASE +
              ' ' + TIDE_BRING_ENTER_DELAY_MS + 'ms, ' +
            'margin-left ' + TIDE_BRING_ENTER_MS + 'ms ' + TIDE_SWELL_EASE +
              ' ' + TIDE_BRING_ENTER_DELAY_MS + 'ms, ' +
            'visibility 0s linear 0s',
        };
      }
      return {
        maxWidth: '0px',
        marginLeft: '-' + MODE_CONTROL_GAP + 'px',
        opacity: 0,
        transform: TIDE_BRING_HIDDEN_TRANSFORM,
        visibility: 'hidden',
        pointerEvents: 'none',
        transition:
          'max-width ' + TIDE_BRING_EXIT_MS + 'ms ' + TIDE_EBB_EASE + ', ' +
          'opacity ' + TIDE_BRING_EXIT_OPACITY_MS + 'ms ease, ' +
          'transform ' + TIDE_BRING_EXIT_MS + 'ms ' + TIDE_EBB_EASE + ', ' +
          'margin-left ' + TIDE_BRING_EXIT_MS + 'ms ' + TIDE_EBB_EASE + ', ' +
          'visibility 0s linear ' + TIDE_BRING_EXIT_MS + 'ms',
      };
    }

    function sliderSegmentButton(label, active, title, onClick, compact, reducedMotion) {
      const sliderColor = sliderColorPreset();
      return h(
        'button',
        {
          type: 'button',
          'data-mode-option': label === '聊天' ? 'chat' : 'work',
          title,
          onClick,
          ref: noDrag,
          style: {
            position: 'relative',
            zIndex: 1,
            font: 'inherit',
            fontSize: 12,
            lineHeight: compact ? '16px' : '18px',
            height: compact ? 18 : 22,
            padding: compact ? '0 8px' : '0 9px',
            borderRadius: 4,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            border: '1px solid transparent',
            background: 'transparent',
            color: active ? sliderColor.ink : LABEL_COLOR,
            fontWeight: active ? 600 : 400,
            opacity: active ? 1 : 0.66,
            transition: reducedMotion || sliderColor.ink !== '#fff'
              ? 'none'
              : 'color ' + MODE_THUMB_LABEL_MS + 'ms ' + TIDE_GLIDE_EASE +
                ', opacity ' + MODE_THUMB_LABEL_MS + 'ms ' + TIDE_GLIDE_EASE,
          },
        },
        label,
      );
    }

    function ModeSlider({ chat, compact = false }) {
      const groupRef = React.useRef(null);
      const [thumb, setThumb] = React.useState(null);
      const [animate, setAnimate] = React.useState(false);
      const reducedMotion = prefersReducedMotion();
      const measure = () => {
        const group = groupRef.current;
        if (!group) return;
        const target = group.querySelector('[data-mode-option="' + (chat ? 'chat' : 'work') + '"]');
        if (!target) return;
        const groupRect = group.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const next = {
          x: targetRect.left - groupRect.left - group.clientLeft,
          y: targetRect.top - groupRect.top - group.clientTop,
          width: targetRect.width,
          height: targetRect.height,
        };
        setThumb((current) =>
          current &&
          Math.abs(current.x - next.x) < 0.05 &&
          Math.abs(current.y - next.y) < 0.05 &&
          Math.abs(current.width - next.width) < 0.05 &&
          Math.abs(current.height - next.height) < 0.05
            ? current
            : next,
        );
      };
      React.useLayoutEffect(measure, [chat, compact]);
      React.useEffect(() => {
        if (animate || !thumb) return undefined;
        // 首帧完成定位后再开启过渡，避免首次挂载时胶囊从 0 滑到选中项。
        // 用定时器而非 rAF：窗口不在前台时机也能在下次可见前进入可过渡状态。
        const timer = setTimeout(() => setAnimate(true), 30);
        return () => clearTimeout(timer);
      }, [animate, thumb]);
      React.useEffect(() => {
        const group = groupRef.current;
        if (!group || typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(group);
        return () => observer.disconnect();
      }, [chat, compact]);

      return h(
        'div',
        {
          ref: (node) => {
            groupRef.current = node;
            noDrag(node);
          },
          'data-mode-slider': '1',
          style: {
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 2,
            height: compact ? 22 : 26,
            boxSizing: 'border-box',
            padding: compact ? 1 : 2,
            borderRadius: 6,
            border: '1px solid ' + BORDER_COLOR,
            background: 'transparent',
          },
        },
        h('span', {
          'data-mode-thumb': '1',
          'aria-hidden': 'true',
          style: modeThumbStyle(thumb, animate, reducedMotion),
        }),
        sliderSegmentButton('聊天', chat, '聊天模式', () => switchMode('chat'), compact, reducedMotion),
        sliderSegmentButton('工作', !chat, '工作模式会消耗 token', () => switchMode('work'), compact, reducedMotion),
      );
    }

    // 潮汐进退：聊天层从右侧（+CHAT_TIDE_DISTANCE）向左漫入，退潮时向右退回并淡出。
    // display 直接切换不会触发 CSS transition，因此隐藏态改用 opacity/transform/visibility，
    // 让 webview 始终留在 DOM 中（不卸载、不重载），并且快速反向切换时从当前进度折返。
    const CHAT_LAYER_HIDDEN_TRANSFORM = 'translate3d(' + CHAT_TIDE_DISTANCE + 'px, 0, 0)';
    // 随聊天层一起移动的「潮光」：只在层左侧离岸的空隙里露出，静止时完全在视口外，
    // 不挡任何点击；两团错开的主题强调色柔光像涌浪的浪脊，不给正文加滤镜。
    const CHAT_TIDE_WAKE_STYLE = {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: -CHAT_TIDE_WAKE_WIDTH,
      width: CHAT_TIDE_WAKE_WIDTH,
      pointerEvents: 'none',
      background:
        'radial-gradient(120% 62% at 100% 16%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 34%, transparent) 0%, transparent 70%), ' +
        'radial-gradient(135% 76% at 100% 84%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 24%, transparent) 0%, transparent 72%), ' +
        'linear-gradient(90deg, transparent 14%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 8%, transparent) 52%, color-mix(in srgb, ' + ACCENT_COLOR + ' 30%, transparent) 100%)',
    };
    // 进入聊天时从聊天层左侧扫向右侧的一线淡浪光：只做低透明度主题色叠加，不挡点击。
    // 动画由 CSS 在 html[data-chat-mode-chat-visible="1"] 期间播放一次；离开聊天时属性撤销，
    // 动画自然停止，下次进入重新播放（无需 JS 定时器或重新挂载节点）。
    const CHAT_TIDE_SHEEN_STYLE = {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: '38%',
      zIndex: 3,
      pointerEvents: 'none',
      opacity: 0,
      transform: 'translate3d(-130%, 0, 0) skewX(-12deg)',
      background:
        'linear-gradient(90deg, transparent 0%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 10%, transparent) 32%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 20%, transparent) 48%, rgba(255, 255, 255, 0.28) 53%, color-mix(in srgb, ' + ACCENT_COLOR +
        ' 14%, transparent) 68%, transparent 100%)',
    };
    function prefersReducedMotion() {
      try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      } catch {
        return false;
      }
    }

    function chatLayerMotionStyle(showChat, inspecting, reducedMotion = false) {
      const opacity = showChat ? (inspecting ? 0.45 : 1) : 0;
      if (reducedMotion) {
        return {
          opacity,
          transform: 'none',
          visibility: showChat ? 'visible' : 'hidden',
          transition: 'none',
        };
      }
      if (showChat) {
        return {
          opacity,
          transform: 'translate3d(0, 0, 0)',
          visibility: 'visible',
          transition:
            'opacity ' + CHAT_TIDE_ENTER_OPACITY_MS + 'ms ' + TIDE_SWELL_EASE + ', ' +
            'transform ' + CHAT_TIDE_ENTER_TRANSFORM_MS + 'ms ' + TIDE_SWELL_EASE + ', ' +
            'visibility 0s linear 0s',
        };
      }
      return {
        opacity,
        transform: CHAT_LAYER_HIDDEN_TRANSFORM,
        visibility: 'hidden',
        transition:
          'opacity ' + CHAT_TIDE_EXIT_OPACITY_MS + 'ms ' + TIDE_EBB_EASE + ', ' +
          'transform ' + CHAT_TIDE_EXIT_TRANSFORM_MS + 'ms ' + TIDE_EBB_EASE + ', ' +
          'visibility 0s linear ' + CHAT_TIDE_EXIT_TRANSFORM_MS + 'ms',
      };
    }

    // 标题栏控件的动态左偏移：测量原生菜单的宽度和该时刻的目标起点，
    // 让整组控件跟随菜单移动（收起侧栏时菜单从 48px 移到 84px，「新建聊天」按钮出现）。
    // 菜单自身用 CSS 过渡 left；这里读的是 DSH 变量给出的目标起点，而不是动画中途的 rect.left，
    // 否则只会采到旧的中间位置，控件无法和菜单一起滑到终点。
    // 不轮询：只在窗口尺寸变化、菜单自身尺寸变化、侧栏折叠状态变化时重新测量。
    // 测不到菜单（Web 环境 / preload 未注入）时回退到 TITLEBAR_LEFT_OFFSET。
    function useTitlebarLeftOffset() {
      const [left, setLeft] = React.useState(TITLEBAR_LEFT_OFFSET);
      // 首次测量完成前不启用 left 过渡，避免控件从兜底位置滑向真实位置。
      const [ready, setReady] = React.useState(false);
      React.useEffect(() => {
        let disposed = false;
        const timers = [];
        let menuNode = null;
        let menuObserver = null;
        let layoutObserver = null;
        let attributeObserver = null;

        const measure = () => {
          if (disposed) return;
          let next = TITLEBAR_LEFT_OFFSET;
          try {
            const menu = document.querySelector(WINDOWS_MENU_SELECTOR);
            if (menu) {
              const rect = menu.getBoundingClientRect();
              // width 为 0 说明菜单还没布局完成（或已隐藏），保留兜底值，等下一次测量。
              if (rect.width > 0) {
                // 展开态下 DSH 不会在 html 上声明该变量；此处使用 preload 的默认值。
                // 此时不能回退到 rect.right：菜单可能正处在 left 过渡中，读到的只是中间位置。
                let menuStart = WINDOWS_MENU_START_FALLBACK;
                try {
                  const configuredStart = parseFloat(
                    getComputedStyle(document.documentElement).getPropertyValue('--dsh-windows-menu-start'),
                  );
                  if (Number.isFinite(configuredStart)) menuStart = configuredStart;
                } catch {
                  // 读不到变量时使用 preload 的 48px 默认值
                }
                next = Math.round(menuStart + rect.width) + TITLEBAR_MENU_GAP;
                setReady(true);
              }
            }
          } catch {
            // 保持兜底值
          }
          setLeft((current) => (current === next ? current : next));
        };

        // 直接同步测量：窗口被遮挡时浏览器会节流 requestAnimationFrame，
        // 而侧栏折叠会立刻改变菜单右边界，必须当场跟随，否则会出现短暂重叠。
        const schedule = () => {
          if (disposed) return;
          measure();
        };

        // 菜单宿主可能因窗口重建而更换节点；尺寸变化（菜单文字/语言）时重新测量右边界。
        const watchMenu = () => {
          const menu = document.querySelector(WINDOWS_MENU_SELECTOR);
          if (menu === menuNode) return;
          if (menuObserver) menuObserver.disconnect();
          menuObserver = null;
          menuNode = menu;
          if (!menu || typeof ResizeObserver !== 'function') return;
          menuObserver = new ResizeObserver(schedule);
          try {
            menuObserver.observe(menu);
          } catch {
            menuObserver = null;
          }
        };

        // 首次挂载时菜单可能还没注入：做几次有界补偿测量（首屏布局稳定后即可量到）。
        const settleTimers = [0, 120, 500].map((delay) =>
          setTimeout(() => {
            watchMenu();
            schedule();
          }, delay),
        );
        timers.push(...settleTimers);

        // 窗口尺寸变化（含最大化/还原、显示缩放变化）。
        window.addEventListener('resize', schedule);

        // 侧栏折叠状态变化时，原生菜单左边界会变（CSS :has 改 --dsh-windows-menu-start），
        // 而菜单自身宽度可能完全不变（ResizeObserver 捕获不到纯位置平移），所以必须监听属性。
        // 同理，受控隐藏开关（data-chat-mode-hide-toggle）会把菜单左移 12px，
        // 这里也监听它，保证属性切换后立刻重新测量、不会沿用旧位置。
        if (typeof MutationObserver === 'function') {
          attributeObserver = new MutationObserver(() => {
            watchMenu();
            schedule();
          });
          try {
            attributeObserver.observe(document.documentElement, {
              attributes: true,
              subtree: true,
              attributeFilter: ['data-sidebar-collapsed', DSH_SIDEBAR_HIDE_ATTR, 'data-windows-titlebar'],
            });
          } catch {
            attributeObserver = null;
          }
        }

        // 标题栏区域尺寸变化（布局列宽变化等）。
        if (typeof ResizeObserver === 'function' && document.documentElement) {
          layoutObserver = new ResizeObserver(schedule);
          try {
            layoutObserver.observe(document.documentElement);
          } catch {
            layoutObserver = null;
          }
        }

        watchMenu();
        schedule();

        return () => {
          disposed = true;
          for (const timer of timers) clearTimeout(timer);
          window.removeEventListener('resize', schedule);
          if (menuObserver) menuObserver.disconnect();
          if (attributeObserver) attributeObserver.disconnect();
          if (layoutObserver) layoutObserver.disconnect();
        };
      }, []);
      return { left, ready };
    }

    // ------------------------------------------------------------------
    // 受控隐藏 DSH 左上控件 + 潮汐联动样式（属性开关，仍占位、布局不变）
    // ------------------------------------------------------------------
    // 为什么不用遮罩：该按钮 z-index:30，在 overlay 层（z-index:20）之上，遮罩盖不住也挡不到点击；
    // 这里改为在聊天层可见时隐藏它。
    // 选择器只认 aria-label（中英）与 data-sidebar-collapsed，不使用自动生成的 class，不修改其它元素。
    let sidebarHideStyle = null;

    function ensureTideStyles() {
      try {
        if (typeof document === 'undefined' || !document.documentElement) return;
        // 规则本身只匹配上述按钮，没有匹配对象时无副作用，因此不需要先 querySelector 探测。
        if (!sidebarHideStyle) {
          const style = document.createElement('style');
          style.setAttribute('data-chat-mode-style', 'tide-motion');
          style.textContent = DSH_TIDE_CSS;
          (document.head || document.documentElement).appendChild(style);
          sidebarHideStyle = style;
        }
      } catch {
        // 任何异常都按"撤销"处理，不影响插件其它功能
        clearSidebarToggleHiding();
      }
    }

    function applySidebarToggleHiding() {
      try {
        if (typeof document === 'undefined' || !document.documentElement) return;
        // 样式常驻以支持退出时的退潮过渡；只有属性随「聊天模式 + 桥可用」切换。
        ensureTideStyles();
        if (HIDE_DSH_SIDEBAR_BUTTON && state.mode === 'chat' && state.bridge === 'ok') {
          document.documentElement.setAttribute(DSH_SIDEBAR_HIDE_ATTR, '1');
        } else {
          document.documentElement.removeAttribute(DSH_SIDEBAR_HIDE_ATTR);
        }
      } catch {
        clearSidebarToggleHiding();
      }
    }

    // 插件卸载时的统一清理：移除 <html> 上的属性 + 删除注入的 <style>；幂等。
    function clearSidebarToggleHiding() {
      try {
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.removeAttribute(DSH_SIDEBAR_HIDE_ATTR);
        }
      } catch {
        // 忽略
      }
      try {
        if (sidebarHideStyle && sidebarHideStyle.parentNode) {
          sidebarHideStyle.parentNode.removeChild(sidebarHideStyle);
        }
      } catch {
        // 忽略
      }
      sidebarHideStyle = null;
    }

    // 无 UI 的同步组件：按「模式 / webview 桥 / 开关」启用或撤销受控隐藏。
    // 条件不满足时撤销隐藏属性，但保留动效样式让控件能平滑浮回；组件卸载时再统一清理。
    // 插件被整体卸载时的兜底清理在 apply 的 ctx.effect 里。
    function SidebarToggleHider() {
      useSpike();
      const active = HIDE_DSH_SIDEBAR_BUTTON && state.mode === 'chat' && state.bridge === 'ok';
      React.useEffect(() => {
        applySidebarToggleHiding();
      }, [active]);
      React.useEffect(() => () => clearSidebarToggleHiding(), []);
      return null;
    }

    // macOS 的会话标题栏和窗口按钮共用一行，不能套用 Windows 菜单的固定兜底位置。
    const macOS = document.documentElement?.dataset?.platform === 'darwin';
    let headerMounted = false;

    function HeaderControls() {
      // 切到插件管理等全局面板时，DSH 会卸载会话标题栏。此时由 overlay 接管切换入口。
      React.useLayoutEffect(() => {
        headerMounted = true;
        notify();
        return () => {
          headerMounted = false;
          notify();
        };
      }, []);
      return h(ModeControls, {
        compact: true,
        placement: {
          alignSelf: 'flex-start',
          marginTop: 2, // 标题栏上边距 10 + 2 + 控件高度 22 = 聊天层起点 34
          marginInlineEnd: 10,
          // 标题行已按同一变量留出窗口按钮的空间。相对移动控件，避免网格再多占一次。
          position: 'relative',
          insetInlineStart: 'max(0px, calc(var(--dsh-frame-leading-clearance, 0px) - 20px))',
        },
      });
    }

    function TitlebarControls() {
      const { left: menuLeft, ready: menuReady } = useTitlebarLeftOffset();
      const leftTransition = !menuReady || prefersReducedMotion()
        ? 'none'
        : 'left ' + TIDE_CHROME_MS + 'ms ' + TIDE_GLIDE_EASE;
      return h(ModeControls, {
        placement: {
          position: 'fixed',
          top: 'calc((var(--dsh-windows-titlebar-height, ' + TITLEBAR_HEIGHT_FALLBACK + 'px) - 26px) / 2)',
          left: menuLeft,
          zIndex: 45,
          transition: leftTransition,
        },
      });
    }

    function ModeControls({ placement, compact = false }) {
      useSpike();
      const chat = state.mode === 'chat';
      return h(
        'div',
        {
          ref: noDrag,
          style: {
            ...placement,
            display: 'flex',
            alignItems: 'center',
            gap: MODE_CONTROL_GAP,
            pointerEvents: 'auto',
            fontFamily: 'inherit',
          },
        },
        h(ModeSlider, { chat, compact }),
        // 「带入工作模式」：按钮常驻，在聊天模式以潮水展开的方式出现；离开时收拢淡出。
        // 这样既能过渡，又不会在切换瞬间增加/删除 flex 子项导致整排控件跳动。
        h(
          'button',
          {
            type: 'button',
            ref: noDrag,
            'data-bring-button': chat ? 'open' : 'closed',
            title: '把网页里选中的文字（加模板）填入工作模式输入框（只填入，不自动发送）',
            onClick: startBringFromSelection,
            tabIndex: chat ? undefined : -1,
            'aria-hidden': chat ? undefined : true,
            style: {
              font: 'inherit',
              fontSize: 11,
              lineHeight: '16px',
              height: compact ? 18 : 22,
              padding: compact ? '0 6px' : '0 7px',
              borderRadius: 4,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              border: '1px solid ' + BORDER_COLOR,
              background: 'transparent',
              color: LABEL_COLOR,
              flex: '0 0 auto',
              boxSizing: 'border-box',
              overflow: 'hidden',
              transformOrigin: 'left center',
              ...bringButtonMotionStyle(chat, prefersReducedMotion()),
            },
          },
          '带入工作',
        ),
      );
    }

    function DiagnosticsPanel() {
      useSpike();
      const panelRef = React.useRef(null);
      const [probeText, setProbeText] = React.useState('(面板打开后读取)');
      const probeNames = [
        '--dsw-alias-bg-base',
        '--dsw-alias-bg-raised',
        '--dsw-alias-label-primary',
        '--dsw-alias-border',
        '--dsw-alias-state-warning-strong',
      ];
      // 主题变量探测：读取**插件自己容器元素**的 getComputedStyle（只用于显示，不做样式判断）。
      React.useEffect(() => {
        if (!state.diagOpen || !panelRef.current) return;
        try {
          const computed = getComputedStyle(panelRef.current);
          setProbeText(
            probeNames
              .map((name) => name + '=' + (computed.getPropertyValue(name).trim() || '(空)'))
              .join('  '),
          );
        } catch {
          setProbeText('(读取失败)');
        }
      }, [state.diagOpen]);
      // 入口在「设置 → 聊天模式 → 诊断与排障」。收起后保留开关偏好；面板内也提供明确的「关闭」按钮。
      if (!state.diagOpen) return null;
      const rows = [];

      rows.push('主题变量(面板容器 getComputedStyle): ' + probeText);

      rows.push('模式: ' + (state.mode === 'chat' ? '聊天（不调用 API）' : '工作（消耗 token）'));
      rows.push(
        '桥: ' +
          (state.bridge === 'ok'
            ? '可用 (protocolVersion=1)'
            : state.bridge === 'missing'
              ? '不可用（没有 dshDesktop.browser）'
              : '未检测'),
      );
      rows.push('阶段: ' + state.phase + (state.error ? '  错误: ' + state.error : ''));
      rows.push('lease: ' + state.lease + '   partition: ' + state.partition);
      rows.push('目标网址: ' + currentChatUrl() + '（只在首次 dom-ready 后 loadURL 一次）');
      rows.push(
        '设置: 默认=' +
          prefs.defaultMode +
          ' | 记住上次=' +
          (prefs.rememberLast ? '开' : '关') +
          ' | 记住登录=' +
          (prefs.rememberLogin ? '开' : '关') +
          ' | 上次=' +
          prefs.lastMode,
      );
      rows.push(
        '计数: dom-ready ' +
          state.counters.domReady +
          ' | start ' +
          state.counters.start +
          ' | stop ' +
          state.counters.stop +
          ' | 导航 ' +
          state.counters.navigate +
          ' | 失败 ' +
          state.counters.fail +
          ' | 崩溃 ' +
          state.counters.gone,
      );
      // 登录恢复状态：只显示"是否保存/长度/结果"，不显示 token 值本身
      {
        const statusLabels = {
          idle: state.login.saved ? '已保存（长度 ' + state.login.savedLength + '）' : '未保存',
          saved: '已保存（长度 ' + state.login.savedLength + '）',
          cleared: '已清除',
          restoring: '恢复中',
          restored: '已恢复',
          'still-login': '仍在登录页',
          error: '操作未完成' + (state.login.error ? '：' + state.login.error : ''),
        };
        rows.push('登录恢复: ' + (statusLabels[state.login.status] || state.login.status));
      }
      rows.push(
        '最近事件:\n' +
          (state.events.length
            ? state.events.map((item) => '  ' + item.at + '  ' + item.label).join('\n')
            : '  (无)'),
      );
      if (state.geometry) {
        const g = state.geometry;
        rows.push(
          '几何: layer=' +
            (g.layer ? g.layer.x + ',' + g.layer.y + ' ' + g.layer.w + 'x' + g.layer.h : 'n/a') +
            ' | viewport=' +
            g.viewport.w +
            'x' +
            g.viewport.h +
            ' | --dsh-frame-top-clearance=' +
            g.clearance +
            ' | chat=' +
            g.chatWidth +
            'x' +
            g.chatHeight,
        );
      }

      const actionRow = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, rowGap: 6, marginBottom: 6 };
      return h(
        'div',
        {
          ref: panelRef,
          'data-diagnostics-panel': '1',
          style: {
            marginTop: 12,
            width: '100%',
            boxSizing: 'border-box',
            maxHeight: 440,
            overflowY: 'auto',
            overflowX: 'hidden',
            padding: '12px 14px',
            borderRadius: 10,
            background: 'color-mix(in srgb, ' + LABEL_COLOR + ' 4.5%, transparent)',
            border: '1px solid color-mix(in srgb, ' + LABEL_COLOR + ' 14%, transparent)',
            color: LABEL_COLOR,
            fontFamily: 'ui-monospace, Consolas, monospace',
            fontSize: 11,
            lineHeight: 1.55,
            userSelect: 'text',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('strong', { style: { fontFamily: 'system-ui, sans-serif', fontSize: 12.5, fontWeight: 650 } }, '诊断面板'),
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } },
              h('span', { 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor' } }),
              '实时状态',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              title: '关闭诊断面板',
              onClick: toggleDiag,
              style: {
                font: 'inherit',
                fontFamily: 'system-ui, sans-serif',
                fontSize: 11.5,
                fontWeight: 500,
                height: 26,
                padding: '0 10px',
                borderRadius: 7,
                cursor: 'pointer',
                border: '1px solid ' + BORDER_COLOR,
                background: 'transparent',
                color: LABEL_COLOR,
              },
            },
            '关闭',
          ),
        ),
        h(
          'div',
          { style: actionRow },
          button('覆盖检查(3s)', startInspect),
          button('刷新几何', refreshGeometry),
          button('重置计数', resetCounters),
          state.phase === 'failed' ? button('重试创建', retryWebview) : null,
          button('重置为聊天', () => switchMode('chat')),
        ),
        // 登录恢复：自动保存之外，仍提供立即保存与关闭并清除入口。
        h(
          'div',
          { style: actionRow },
          h('span', { style: { opacity: 0.8 } }, '登录恢复：'),
          button('立即保存登录', saveLogin),
          state.login.saved ? button('关闭并清除登录', clearSavedLogin) : null,
        ),
        h(
          'div',
          null,
          h(
            'pre',
            {
              style: {
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'inherit',
              },
            },
            rows.join('\n'),
          ),
          h(
            'details',
            { style: { marginTop: 8, paddingTop: 8, borderTop: '1px dashed ' + BORDER_COLOR } },
            h(
              'summary',
              { style: { cursor: 'pointer', userSelect: 'none', fontWeight: 600, opacity: 0.82 } },
              '判读说明与隐私声明',
            ),
            h(
              'div',
              { style: { marginTop: 7, opacity: 0.85, whiteSpace: 'pre-wrap', lineHeight: 1.65 } },
              '保活判断：切到「工作」再切回「聊天」后，首次加载完成后计数应保持不变（通常是 2：about:blank 占位 + 目标页），start 计数不增加；' +
                '页面里已输入的文字应仍在（请目视确认，本插件不读取页面内容）。\n' +
                '覆盖判断：点「覆盖检查(3s)」，聊天层变半透明，若能看到侧栏/标题栏/输入框说明未覆盖；' +
                '看不到则说明被覆盖（这正是聊天模式想要的效果）。\n' +
                '网络声明：本插件代码无 fetch / XHR / WebSocket / sendBeacon / window.open；' +
                'executeJavaScript 只用于登录恢复（固定脚本，token 仅作数据传入）与「带入工作」' +
                '读取 window.getSelection().toString()（用户点击、官方 origin 完全相等时，固定脚本）。\n' +
                '存储声明：只写插件自己的 localStorage 两个键——dsh-chat-mode:prefs:v1（设置/模式偏好/' +
                '带入模板）与 dsh-chat-mode:login:v1（仅 userToken 一项，明文，默认开启，可关闭）；' +
                '不读取 document.cookie、其它 localStorage 项、IndexedDB 或页面内容；' +
                '读到的选中文字只放内存，用完即清，不写任何存储。\n' +
                '带入工作模式：只调用 inputActions.captureInsertion + insertText 在光标处插入' +
                '（模板 + 选中文字），不覆盖输入框已有内容、绝不自动发送；没有可用会话时暂存为' +
                '内存中的待带入草稿（最多 10 分钟），由工作模式顶部提示条自动/手动填入；' +
                '不读取聊天记录或输入框已有内容；内容不保存、不上报。\n' +
                '登录恢复：默认开启，在官方聊天页加载完成或主框架站内跳转时自动保存 userToken；手动按钮可立即保存；' +
                '关闭或清除后停止保存；' +
                '恢复只在首次加载后尝试一次，失败自动清除副本并静默回到正常登录页，不弹错；' +
                '用户主动退出后本次运行不再自动恢复。',
            ),
          ),
        ),
      );
    }

    // 工作模式顶部「待带入草稿」提示条：
    // 每次带入都显示，让用户选择目标会话；按钮任何时候都可点（不再按有无会话置灰）。
    // 位置固定在标题栏下方居中（zIndex 35，低于诊断面板 40、高于聊天层），不遮挡标题栏控件。
    function PendingBringBar() {
      useSpike();
      const pending = state.bring.pending;
      if (state.mode !== 'work' || !pending) return null;
      // 当前是否已有挂载的会话输入框：只影响提示文案，不再影响按钮可用性。
      const bridgeMounted = !!(composerBridge && composerBridge.mounted && composerBridge.sessionId);
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            top:
              'calc(var(--dsh-windows-titlebar-height, ' +
              TITLEBAR_HEIGHT_FALLBACK +
              'px) + 8px)',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 35,
            pointerEvents: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            maxWidth: 'min(640px, calc(100vw - 32px))',
            boxSizing: 'border-box',
            padding: '7px 12px',
            borderRadius: 8,
            background: 'var(--dsw-alias-bg-base, #fff)',
            border: '1px solid ' + BORDER_COLOR,
            color: LABEL_COLOR,
            fontSize: 12,
            boxShadow: '0 8px 24px rgba(0,0,0,.18)',
          },
        },
        h(
          'span',
          { style: { whiteSpace: 'normal' } },
          bridgeMounted
            ? '已带入 ' + pending.chars + ' 字。请选择或新建一个会话，选定后自动填入；也可以点『填入当前会话』'
            : '已带入 ' + pending.chars + ' 字。点『填入当前会话』会新建一个空白会话并填入；也可以选择已有会话',
        ),
        button('填入当前会话', fillPendingFromBar, {
          disabled: state.bring.filling === true,
          title: state.bring.filling ? '正在新建会话，等待自动填入…' : '填入当前会话',
        }),
        button('取消', cancelPendingBring),
      );
    }

    // 「带入工作模式」确认对话框（悬浮在聊天层之上；只填入、不发送）
    function BringDialog() {
      useSpike();
      if (!state.bring.open) return null;
      return h(
        'div',
        {
          style: {
            position: 'absolute',
            top: 'var(--dsh-frame-overlay-top, 52px)',
            left: '50%',
            transform: 'translateX(-50%)',
            width: 'min(640px, calc(100vw - 32px))',
            zIndex: 60,
            pointerEvents: 'auto',
            boxSizing: 'border-box',
            padding: '12px 14px',
            borderRadius: 10,
            background: 'var(--dsw-alias-bg-base, #fff)',
            border: '1px solid ' + BORDER_COLOR,
            boxShadow: '0 12px 32px rgba(0,0,0,.28)',
            color: LABEL_COLOR,
            fontSize: 13,
            lineHeight: 1.6,
          },
        },
        h(
          'div',
          { style: { fontWeight: 600, fontSize: 14, marginBottom: 4 } },
          '带入工作模式（只填入，不发送）',
        ),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.8, marginBottom: 8 } },
          '检查 / 编辑下面的内容，确认后填入工作模式的输入框。发送由你自己决定，插件不会自动发送。',
        ),
        h('textarea', {
          value: state.bring.text,
          rows: 7,
          spellCheck: false,
          onChange: (event) => {
            state.bring.text = event.target.value;
            notify();
          },
          style: {
            width: '100%',
            boxSizing: 'border-box',
            resize: 'vertical',
            minHeight: 120,
            font: 'inherit',
            fontSize: 12,
            lineHeight: 1.6,
            padding: '8px',
            borderRadius: 6,
            border: '1px solid ' + BORDER_COLOR,
            background: 'transparent',
            color: 'inherit',
          },
        }),
        h(
          'div',
          { style: { display: 'flex', gap: 8, marginTop: 8 } },
          button('读取剪贴板', readClipboardIntoDialog),
        ),
        state.bring.notice
          ? h('div', { style: { fontSize: 12, opacity: 0.78, marginTop: 6 } }, state.bring.notice)
          : null,
        state.bring.error
          ? h('div', { style: { fontSize: 12, color: '#c2410c', marginTop: 6 } }, state.bring.error)
          : null,
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 } },
          button('取消', closeBringDialog),
          button(state.bring.busy ? '正在填入…' : '确认带入（不发送）', submitBring, { active: true }),
        ),
      );
    }

    // 设置页（注册到 settings.section）：启动行为、网页地址、登录恢复。
    function ChatSettingsPage() {
      useSpike();
      const [urlDraft, setUrlDraft] = React.useState(prefs.webUrl);
      const [urlError, setUrlError] = React.useState('');
      const [urlNotice, setUrlNotice] = React.useState('');
      const [urlWarning, setUrlWarning] = React.useState('');
      const [urlConfirmHost, setUrlConfirmHost] = React.useState('');
      const [templateDraft, setTemplateDraft] = React.useState(prefs.bringTemplate);
      const [templateNotice, setTemplateNotice] = React.useState('');

      // 设置页视觉层级：浅描边卡片 + 少量主题强调色，正文使用低对比次级文字；复杂说明收进原生 details。
      const muted = 'color-mix(in srgb, ' + LABEL_COLOR + ' 64%, transparent)';
      // DSH 设置面板 / 原生卡片的表面色：浅色为纯白，深色为与弹窗一致的 #2c2c2e。
      // 不使用 bg-base：它在深色下是更暗的画布色（#151517），会让卡片像一块黑斑。
      const settingsSurface = 'var(--dsw-alias-bg-layer-2, #fff)';
      const cardBorder = 'color-mix(in srgb, ' + LABEL_COLOR + ' 13%, transparent)';
      const divider = 'color-mix(in srgb, ' + LABEL_COLOR + ' 10%, transparent)';
      const accentSoft = 'color-mix(in srgb, ' + ACCENT_COLOR + ' 10%, transparent)';
      const accentLine = 'color-mix(in srgb, ' + ACCENT_COLOR + ' 36%, transparent)';
      const dangerColor = 'var(--dsw-alias-state-error-primary, #c2410c)';
      const successColor = 'var(--dsw-alias-state-success-primary, #1a7f37)';
      const warningColor = 'var(--dsw-alias-state-warn-primary, #b45309)';
      const cardStyle = {
        marginBottom: 12,
        padding: '15px 16px',
        borderRadius: 14,
        border: '1px solid ' + cardBorder,
        background: settingsSurface,
        boxSizing: 'border-box',
      };
      const actionRow = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 };
      const bodyText = { fontSize: 12.5, lineHeight: 1.6 };
      const hintText = { fontSize: 11.5, lineHeight: 1.55, color: muted };
      const inputStyle = {
        width: '100%',
        boxSizing: 'border-box',
        font: 'inherit',
        fontSize: 13,
        lineHeight: '20px',
        padding: '8px 10px',
        borderRadius: 9,
        border: '1px solid ' + cardBorder,
        background: settingsSurface,
        color: 'inherit',
      };

      function updatePrefs(patch) {
        savePrefs(patch);
        notify();
      }

      function actionButton(label, onClick, options = {}) {
        const primary = options.kind === 'primary';
        const danger = options.kind === 'danger';
        return h(
          'button',
          {
            type: 'button',
            title: options.title || label,
            onClick,
            style: {
              font: 'inherit',
              fontSize: 12,
              fontWeight: primary ? 600 : 500,
              height: 30,
              lineHeight: '18px',
              padding: '0 12px',
              borderRadius: 8,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              border: '1px solid ' + (primary ? 'transparent' : danger ? 'color-mix(in srgb, ' + dangerColor + ' 38%, transparent)' : cardBorder),
              background: primary ? ACCENT_COLOR : danger ? 'color-mix(in srgb, ' + dangerColor + ' 7%, transparent)' : 'transparent',
              color: primary ? '#fff' : danger ? dangerColor : LABEL_COLOR,
              boxShadow: primary ? '0 2px 8px color-mix(in srgb, ' + ACCENT_COLOR + ' 24%, transparent)' : 'none',
              transition: 'background-color 160ms ease, border-color 160ms ease, opacity 160ms ease',
            },
          },
          label,
        );
      }

      function noticeBox(kind, text) {
        const color = kind === 'error' ? dangerColor : kind === 'warning' ? warningColor : successColor;
        return h(
          'div',
          {
            role: kind === 'success' ? 'status' : 'alert',
            style: {
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              marginTop: 10,
              padding: '8px 10px',
              borderRadius: 8,
              fontSize: 12,
              lineHeight: 1.55,
              color,
              background: 'color-mix(in srgb, ' + color + ' 8%, transparent)',
              border: '1px solid color-mix(in srgb, ' + color + ' 24%, transparent)',
            },
          },
          h('span', { 'aria-hidden': 'true', style: { flex: '0 0 auto', width: 6, height: 6, marginTop: 6, borderRadius: '50%', background: 'currentColor' } }),
          h('span', null, text),
        );
      }

      function renderSection(title, description, badge, children) {
        return h(
          'section',
          { style: cardStyle },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: description ? 4 : 11 } },
            h('span', { 'aria-hidden': 'true', style: { width: 3, height: 14, borderRadius: 2, background: ACCENT_COLOR, flex: '0 0 auto' } }),
            h('span', { style: { fontSize: 13.5, fontWeight: 600, letterSpacing: '.01em' } }, title),
            badge ? h('span', { style: { fontSize: 10.5, fontWeight: 600, lineHeight: '17px', padding: '0 7px', borderRadius: 999, color: ACCENT_COLOR, background: accentSoft, border: '1px solid ' + accentLine } }, badge) : null,
          ),
          description ? h('div', { style: { ...hintText, marginBottom: 12 } }, description) : null,
          children,
        );
      }

      function choiceCard(mode, label, detail) {
        const selected = prefs.defaultMode === mode;
        return h(
          'button',
          {
            type: 'button',
            'aria-pressed': selected,
            title: label + '：' + detail,
            onClick: () => updatePrefs({ defaultMode: mode }),
            style: {
              flex: '1 1 180px',
              minWidth: 160,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 3,
              padding: '10px 12px',
              borderRadius: 10,
              border: '1px solid ' + (selected ? ACCENT_COLOR : cardBorder),
              background: selected ? accentSoft : settingsSurface,
              boxShadow: selected ? '0 2px 10px color-mix(in srgb, ' + ACCENT_COLOR + ' 20%, transparent)' : 'none',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: 'pointer',
              transition: 'border-color 180ms ease, background-color 180ms ease, box-shadow 180ms ease',
            },
          },
          h(
            'span',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', fontSize: 13, fontWeight: 600 } },
            h('span', null, label),
            h(
              'span',
              { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, borderRadius: 999, boxSizing: 'border-box', border: selected ? '1px solid ' + ACCENT_COLOR : '1px solid ' + cardBorder, background: selected ? ACCENT_COLOR : 'transparent', color: '#fff', fontSize: 10, fontWeight: 700, lineHeight: 1 } },
              selected ? '✓' : '',
            ),
          ),
          h('span', { style: { fontSize: 11.5, lineHeight: 1.5, color: muted } }, detail),
        );
      }

      function sliderColorCard() {
        const current = sliderColorPreset();
        return h(
          'section',
          {
            'data-slider-color-settings': '1',
            'aria-labelledby': 'chat-mode-slider-color-title',
            style: { ...cardStyle, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '14px 16px' },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 12, flex: '1 1 170px', minWidth: 0 } },
            h(
              'div',
              {
                'aria-hidden': 'true',
                'data-slider-color-icon': 'palette',
                style: {
                  flex: '0 0 auto',
                  width: 40,
                  height: 40,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxSizing: 'border-box',
                  borderRadius: 12,
                  border: '1px solid ' + accentLine,
                  background: accentSoft,
                  color: ACCENT_COLOR,
                },
              },
              h(
                'svg',
                {
                  viewBox: '0 0 24 24',
                  width: 22,
                  height: 22,
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  focusable: 'false',
                },
                h('path', {
                  d: 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z',
                }),
                h('circle', { cx: 13.5, cy: 6.5, r: 1.1, fill: 'currentColor', stroke: 'none' }),
                h('circle', { cx: 17.5, cy: 10.5, r: 1.1, fill: 'currentColor', stroke: 'none' }),
                h('circle', { cx: 8.5, cy: 7.5, r: 1.1, fill: 'currentColor', stroke: 'none' }),
                h('circle', { cx: 6.5, cy: 12.5, r: 1.1, fill: 'currentColor', stroke: 'none' }),
              ),
            ),
            h(
              'div',
              { style: { minWidth: 0 } },
              h('div', { id: 'chat-mode-slider-color-title', style: { fontSize: 13.5, fontWeight: 600, letterSpacing: '.01em' } }, '滑块颜色'),
              h('div', { style: { ...hintText, marginTop: 2 } }, '当前：' + current.label + (current.id === DEFAULT_SLIDER_COLOR ? '（默认）' : '')),
            ),
          ),
          h(
            'div',
            {
              role: 'group',
              'aria-label': '滑块颜色',
              'data-slider-color-options': '1',
              style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginLeft: 'auto' },
            },
            SLIDER_COLOR_PRESETS.map((preset) => {
              const selected = preset.id === current.id;
              const label = preset.label + (preset.id === DEFAULT_SLIDER_COLOR ? '（默认）' : '');
              return h(
                'button',
                {
                  key: preset.id,
                  type: 'button',
                  title: label,
                  'aria-label': label,
                  'aria-pressed': selected,
                  'data-slider-color-option': preset.id,
                  onClick: () => updatePrefs({ sliderColor: preset.id }),
                  style: {
                    appearance: 'none',
                    position: 'relative',
                    width: 30,
                    height: 30,
                    padding: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    boxSizing: 'border-box',
                    borderRadius: '50%',
                    border: '1px solid color-mix(in srgb, ' + LABEL_COLOR + ' 24%, transparent)',
                    background: preset.color,
                    color: preset.ink,
                    font: 'inherit',
                    fontSize: 15,
                    fontWeight: 700,
                    lineHeight: 1,
                    cursor: 'pointer',
                    boxShadow: selected
                      ? '0 0 0 2px ' + settingsSurface + ', 0 0 0 3.5px color-mix(in srgb, ' + LABEL_COLOR + ' 72%, transparent), 0 2px 6px color-mix(in srgb, ' + preset.color + ' 30%, transparent)'
                      : '0 1px 2px rgba(0,0,0,.12)',
                    transition: 'box-shadow 160ms ease, transform 160ms ease',
                  },
                },
                selected ? h('span', { 'aria-hidden': 'true', style: { transform: 'translateY(-.5px)' } }, '✓') : null,
              );
            }),
          ),
        );
      }

      function settingSwitch(label, description, checked, onChange) {
        return h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 18 } },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { style: { fontSize: 12.5, fontWeight: 500, lineHeight: 1.45 } }, label),
            description ? h('div', { style: { ...hintText, marginTop: 2 } }, description) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              role: 'switch',
              'aria-checked': checked,
              'aria-label': label,
              title: label,
              onClick: () => onChange(!checked),
              style: {
                flex: '0 0 auto',
                position: 'relative',
                width: 38,
                height: 22,
                padding: 0,
                border: '1px solid transparent',
                borderRadius: 999,
                cursor: 'pointer',
                background: checked ? ACCENT_COLOR : 'color-mix(in srgb, ' + LABEL_COLOR + ' 20%, transparent)',
                transition: 'background-color 180ms ease',
              },
            },
            h('span', {
              'aria-hidden': 'true',
              style: {
                position: 'absolute',
                top: 2,
                left: 2,
                width: 16,
                height: 16,
                borderRadius: '50%',
                background: '#fff',
                boxShadow: '0 1px 3px rgba(0,0,0,.25)',
                transform: checked ? 'translate3d(16px, 0, 0)' : 'translate3d(0, 0, 0)',
                transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
              },
            }),
          ),
        );
      }

      function helpDetails(summary, lines) {
        return h(
          'details',
          { style: { marginTop: 12, fontSize: 11.5, lineHeight: 1.65, color: muted } },
          h('summary', { style: { cursor: 'pointer', userSelect: 'none', color: LABEL_COLOR, opacity: 0.72, fontWeight: 500 } }, summary),
          h(
            'ul',
            { style: { margin: '7px 0 0', paddingLeft: 18 } },
            lines.map((line, index) => h('li', { key: 'line-' + index, style: { marginTop: index ? 3 : 0 } }, line)),
          ),
        );
      }

      function applyUrlValue(value, host) {
        updatePrefs({ webUrl: value, webUrlConfirmedHost: host });
        setUrlDraft(value);
        setUrlError('');
        setUrlWarning('');
        setUrlConfirmHost('');
        setUrlNotice('已保存。已打开的聊天页继续使用当前地址；重建 WebView 后生效。');
      }

      function applyUrl() {
        const next = normalizeWebUrl(urlDraft);
        if (!next) {
          setUrlError('地址不合法（只接受不带用户名/密码的 https 地址）。已恢复默认地址。');
          setUrlWarning('');
          setUrlConfirmHost('');
          setUrlDraft(DEFAULT_WEB_URL);
          updatePrefs({ webUrl: DEFAULT_WEB_URL, webUrlConfirmedHost: null });
          return;
        }
        const host = new URL(next).hostname.toLowerCase();
        if (isDeepseekHost(host)) {
          applyUrlValue(next, host);
          return;
        }
        // 非 DeepSeek 官方域名：显示黄色警告，需要再点一次「确认使用该地址」才保存
        if (urlConfirmHost !== host) {
          setUrlError('');
          setUrlNotice('');
          setUrlWarning('该地址不是 DeepSeek 官方域名（' + host + '）。确认要使用它，请再点一次「确认使用该地址」。');
          setUrlConfirmHost(host);
          return;
        }
        applyUrlValue(next, host);
      }

      function confirmUrl() {
        const next = normalizeWebUrl(urlDraft);
        if (!next) {
          applyUrl();
          return;
        }
        const host = new URL(next).hostname.toLowerCase();
        if (!urlConfirmHost || host !== urlConfirmHost) {
          applyUrl();
          return;
        }
        applyUrlValue(next, host);
      }

      function resetUrl() {
        setUrlDraft(DEFAULT_WEB_URL);
        setUrlError('');
        setUrlWarning('');
        setUrlConfirmHost('');
        updatePrefs({ webUrl: DEFAULT_WEB_URL, webUrlConfirmedHost: null });
        setUrlNotice('已恢复默认地址。');
      }

      const loginLabel = (() => {
        const labels = {
          idle: state.login.saved ? '已保存（长度 ' + state.login.savedLength + '）' : '未保存',
          saved: '已保存（长度 ' + state.login.savedLength + '）',
          cleared: '已清除',
          restoring: '恢复中',
          restored: '已恢复',
          'still-login': '未恢复（仍在登录页）',
          error: state.login.error ? '操作未完成：' + state.login.error : '操作未完成',
        };
        return labels[state.login.status] || state.login.status;
      })();

      return h(
        'div',
        { 'data-chat-settings-page': '1', style: { padding: '4px 0 14px', color: LABEL_COLOR, fontSize: 13, lineHeight: 1.65 } },
        h(
          'div',
          { style: { padding: '2px 0 16px' } },
          h('div', { style: { fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.35 } }, '聊天模式'),
          h('div', { style: { ...hintText, fontSize: 12.5, marginTop: 4 } }, '选择默认打开方式，调整滑块配色，管理网页入口、带入模板与登录恢复。'),
        ),
        sliderColorCard(),
        renderSection(
          '启动偏好',
          null,
          null,
          [
            h('div', { key: 'lead', style: { ...hintText, marginBottom: 10 } }, '每次打开 DSH 时，默认先看到哪个界面？'),
            h(
              'div',
              { key: 'choices', style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
              choiceCard('chat', '聊天', '打开即用 DeepSeek 网页版，不消耗 API token。'),
              choiceCard('work', '工作', '打开即用 DSH 原生 Agent，会消耗 token。'),
            ),
            h('div', { key: 'divider', style: { height: 1, background: divider, margin: '14px 0' } }),
            h(
              'div',
              { key: 'remember' },
              settingSwitch('记住上次使用的模式', '关闭时每次使用默认模式；开启后恢复上次离开时的模式。', prefs.rememberLast, (checked) =>
                updatePrefs({ rememberLast: checked }),
              ),
            ),
          ],
        ),
        renderSection(
          '网页入口',
          '聊天模式加载的网页地址。',
          'HTTPS',
          [
            h('input', {
              key: 'url',
              type: 'text',
              value: urlDraft,
              spellCheck: false,
              'aria-label': '聊天网页地址',
              onChange: (event) => {
                setUrlDraft(event.target.value);
                setUrlError('');
                setUrlWarning('');
                setUrlConfirmHost('');
              },
              style: inputStyle,
            }),
            h(
              'div',
              { key: 'actions', style: { ...actionRow, marginTop: 10 } },
              actionButton('保存', applyUrl, { kind: 'primary' }),
              urlWarning ? actionButton('确认使用该地址', confirmUrl, { kind: 'primary' }) : null,
              actionButton('恢复默认', resetUrl),
            ),
            urlError ? h('div', { key: 'url-error' }, noticeBox('error', urlError)) : null,
            urlWarning ? h('div', { key: 'url-warning' }, noticeBox('warning', urlWarning)) : null,
            urlNotice ? h('div', { key: 'url-notice' }, noticeBox('success', urlNotice)) : null,
            h('div', { key: 'help' }, helpDetails('地址规则', [
              '只接受不带用户名和密码的 HTTPS 地址。',
              'deepseek.com 及其子域名直接保存；其他域名需要二次确认。',
              '默认地址为 https://chat.deepseek.com/；已打开的聊天页在重建 WebView 后使用新地址。',
            ])),
          ],
        ),
        renderSection(
          '带入工作',
          '在聊天页选中文字，点标题栏「带入工作」，会把「模板 + 选中文字」填入工作输入框。',
          '只填不发',
          [
            h('textarea', {
              key: 'template',
              value: templateDraft,
              rows: 3,
              spellCheck: false,
              'aria-label': '带入工作模板',
              onChange: (event) => {
                setTemplateDraft(event.target.value);
                setTemplateNotice('');
              },
              style: {
                ...inputStyle,
                resize: 'vertical',
                minHeight: 74,
                fontSize: 12.5,
                lineHeight: 1.65,
                padding: '9px 10px',
              },
            }),
            h(
              'div',
              { key: 'actions', style: { ...actionRow, marginTop: 10 } },
              actionButton(
                '保存模板',
                () => {
                  updatePrefs({ bringTemplate: String(templateDraft || '').slice(0, 4000) });
                  setTemplateDraft(prefs.bringTemplate);
                  setTemplateNotice('已保存，下次点「带入工作」生效。');
                },
                { kind: 'primary' },
              ),
              actionButton('恢复默认模板', () => {
                updatePrefs({ bringTemplate: DEFAULT_BRING_TEMPLATE });
                setTemplateDraft(DEFAULT_BRING_TEMPLATE);
                setTemplateNotice('已恢复默认模板。');
              }),
            ),
            templateNotice ? h('div', { key: 'notice' }, noticeBox('success', templateNotice)) : null,
            h('div', { key: 'help' }, helpDetails('数据如何处理？', [
              '模板只保存在本机插件设置中，不会上传。',
              '选中的文字只放在内存里，用完即清，不写入存储。',
              '超过 ' + BRING_SELECTION_MAX_CHARS + ' 字会截断并提示；填入后不会自动发送。',
              '没有选中文字或读取失败时，会打开粘贴对话框让你手动确认。',
            ])),
          ],
        ),
        renderSection(
          '登录恢复',
          null,
          '可选',
          [
            settingSwitch(
              '自动记住登录',
              '仅保存 userToken，下次启动时尝试恢复；不保存密码。',
              prefs.rememberLogin,
              (checked) => {
                if (checked) {
                  updatePrefs({ rememberLogin: true });
                  autoSaveLogin(element);
                } else {
                  clearSavedLogin();
                }
              },
            ),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12, padding: '9px 10px', borderRadius: 9, background: settingsSurface, border: '1px solid ' + cardBorder } },
              h('span', { style: { ...hintText, fontSize: 11.5, fontWeight: 500 } }, '当前状态'),
              h(
                'span',
                { role: 'status', style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 } },
                h('span', { 'aria-hidden': 'true', style: { width: 6, height: 6, borderRadius: '50%', background: state.login.saved ? successColor : muted } }),
                loginLabel,
              ),
            ),
            h(
              'div',
              { style: { ...actionRow, marginTop: 10 } },
              actionButton('立即保存登录', saveLogin),
              state.login.saved ? actionButton('关闭并清除登录', clearSavedLogin, { kind: 'danger' }) : null,
            ),
            helpDetails('登录信息存在哪里？', [
              '默认开启：在官方聊天页登录后自动保存，也可手动立即保存；旧设置中明确关闭的值会保留。',
              '仅对官方 chat.deepseek.com 生效，仅保存 userToken，不保存密码。副本以明文保存在本机插件 localStorage，同源脚本理论上可读，不会上传。',
              '关闭或清除会停止自动保存并删除副本；恢复失败会自动清除副本；在网页里主动退出后，本次运行不会再自动登录。',
              'token 有效期尚未验证；怀疑凭据泄露时请清除本机副本，并在 DeepSeek 账号设置中处理。',
            ]),
          ],
        ),
        renderSection(
          '诊断与排障',
          '一般使用无需开启。排查网页加载、保活计数或登录恢复时使用。',
          '高级',
          [
            h(
              'div',
              { style: { ...actionRow } },
              actionButton(state.diagOpen ? '收起诊断面板' : '打开诊断面板', toggleDiag, {
                title: state.diagOpen ? '收起诊断面板' : '打开诊断面板',
              }),
              state.diagOpen ? h('span', { style: { ...hintText, fontSize: 11 } }, '实时更新中；也可以点面板内的「关闭」。') : null,
            ),
            state.diagOpen ? h(DiagnosticsPanel) : null,
          ],
        ),
      );
    }

    // ------------------------------------------------------------------
    // 聊天模式网页版语音输入（与 Harness Agent 同一套语音方案）
    // ------------------------------------------------------------------
    // 语音服务直接复用官方语音输入的 `ctx.remote.speech`（同一 provider 选择、同一
    // 本机 SenseVoice / 云端服务、同一 16 kHz 单声道 PCM16 WAV 格式与上限），
    // 不新增 Host 路由、不自己下载模型、不把音频发到插件自己的服务。
    //
    // 关键：`remote.speech` 只能通过 `ctx.inject(['remote', 'remote.speech'], ...)`
    // 惰性挂接，不能写进顶层 inject——否则用户停用官方语音输入时，聊天模式插件
    // 会一直等待语音服务、整个插件都不注册（聊天模式本身会消失）。
    //
    // 录音只在用户点击网页输入框右下角的麦克风之后发生：
    //   getUserMedia → MediaRecorder → 16 kHz 单声道 PCM16 WAV → speech.transcribe
    // 音频与识别文字只在内存中；识别文字只插入当前网页输入框，不自动发送、不写存储。
    const VOICE_MIC_SIZE = 34; // 与网页纸夹 / 发送按钮同尺寸（px）
    const VOICE_MIC_GAP = 10; // 与纸夹按钮的间距（px）
    const VOICE_MEASURE_INTERVAL_MS = 400; // 跟随网页输入框位置的测量间隔
    const VOICE_NOTICE_MS = 4000;
    let voiceScope = null; // ctx.inject(['remote', 'remote.speech']) 的作用域
    let voiceService = null; // ctx.remote.speech（惰性取得；不可用时为 null）
    let voiceCatalog = null; // 最近一次 catalog 快照（只读）
    let voiceSession = null; // 当前录音会话
    let voiceRun = 0; // 录音/识别代次；取消、切换模式时递增，丢弃迟到结果
    let voiceNoticeTimer = null;

    // 状态条里的实时声波：从 AnalyserNode 取时域采样换算 RMS，再滚入固定根数的柱子里。
    // 与官方语音输入的 Waveform 同一思路（RMS × 5、约 50ms 推一帧），只是缩小到状态条内。
    const VOICE_WAVE_BARS = 22;
    const VOICE_WAVE_WIDTH = 58;
    const VOICE_WAVE_HEIGHT = 18;
    const VOICE_WAVE_INTERVAL_MS = 60;
    const VOICE_LEVEL_GAIN = 5;

    // 把时域采样换算成 0..1 的声波振幅（RMS × 增益并截断）；静音为 0。
    function voiceLevelFromSamples(samples) {
      if (!samples || !samples.length) return 0;
      let sum = 0;
      for (let i = 0; i < samples.length; i++) {
        const value = samples[i] || 0;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / samples.length);
      return Math.max(0, Math.min(1, rms * VOICE_LEVEL_GAIN));
    }

    // 读取当前录音的实时振幅；AnalyserNode 未就绪或已释放时返回 0（不影响录音/识别）。
    function voiceSessionLevel() {
      const session = voiceSession;
      if (!session || !session.analyser || !session.levelSamples) return 0;
      try {
        session.analyser.getFloatTimeDomainData(session.levelSamples);
        return voiceLevelFromSamples(session.levelSamples);
      } catch (e) {
        return 0;
      }
    }

    // 在网页里运行：量出输入框右下角「纸夹 + 发送」按钮的位置。
    // 只在包含 textarea 的输入区容器内找按钮：会话页向上滚动时，网页会多出一个与发送按钮同列的
    // 「回到底部」浮动按钮（在输入框上方），全局扫描会把它混进纸夹 / 发送的配对里而测不到。
    // 不读取输入内容、不读取页面其它数据、不写任何东西；只返回位置与图标颜色。
    function voiceMeasureComposerInPage() {
      var ta = document.querySelector('textarea[name="search"]') || document.querySelector('textarea');
      if (!ta) return null;
      var taRect = ta.getBoundingClientRect();
      var all = document.querySelectorAll('[role="button"], button');
      function isSmallButton(el) {
        if (el === ta || (el.contains && el.contains(ta)) || (ta.contains && ta.contains(el))) return false;
        var b = el.getBoundingClientRect();
        if (!(b.width >= 24 && b.width <= 64 && b.height >= 24 && b.height <= 64)) return false;
        // 纸夹 / 发送在输入框下方的功能行里；输入框上方（「回到底部」、消息操作按钮等）一律排除。
        return b.top >= taRect.top - 4;
      }
      // 从 textarea 往上找第一个包含至少两个小按钮的输入区容器，只在该容器内配对。
      var scope = ta.parentElement;
      var candidates = [];
      while (scope && scope !== document.body) {
        candidates = Array.prototype.filter.call(all, function (el) {
          return scope.contains(el) && isSmallButton(el);
        });
        if (candidates.length >= 2) break;
        scope = scope.parentElement;
      }
      if (candidates.length < 2) return null;
      candidates.sort(function (a, b) {
        return a.getBoundingClientRect().left - b.getBoundingClientRect().left;
      });
      var send = null;
      var paperclip = null;
      var paperclipRect = null;
      for (var i = candidates.length - 1; i > 0; i--) {
        var a = candidates[i];
        var b = candidates[i - 1];
        var ra = a.getBoundingClientRect();
        var rb = b.getBoundingClientRect();
        if (
          Math.abs(ra.top - rb.top) <= 6 &&
          Math.abs(ra.height - rb.height) <= 6 &&
          ra.left - rb.right >= 0 &&
          ra.left - rb.right <= 24
        ) {
          send = a;
          paperclip = b;
          paperclipRect = rb;
          break;
        }
      }
      if (!send || !paperclip || !paperclipRect) return null;
      var style = window.getComputedStyle(paperclip);
      var bodyClass = document.body ? String(document.body.className || '') : '';
      return {
        href: location.href,
        x: Math.round(paperclipRect.left),
        y: Math.round(paperclipRect.top),
        w: Math.round(paperclipRect.width),
        h: Math.round(paperclipRect.height),
        color: (style && style.color) || '',
        theme: /(^|\s)dark(\s|$)/.test(bodyClass) ? 'dark' : 'light',
      };
    }

    // 在网页里运行：把识别出的文字插入输入框光标处；失败时追加到末尾。
    // 只做写入文字一件事，不读取、不发送、不点击任何按钮。text 作为数据参数传入。
    function voiceInsertTextInPage(text) {
      var ta = document.querySelector('textarea[name="search"]') || document.querySelector('textarea');
      if (!ta) return { ok: false, reason: 'no-textarea' };
      var before = ta.value;
      var inserted = false;
      try {
        ta.focus();
      } catch (e) {}
      try {
        inserted = document.execCommand('insertText', false, text);
      } catch (e) {}
      if (!inserted || ta.value === before) {
        try {
          var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          var next = before + text;
          setter.call(ta, next);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        } catch (e) {
          return { ok: false, reason: 'insert-failed' };
        }
      }
      return { ok: ta.value.indexOf(text) >= 0, valueLength: ta.value.length };
    }

    // 把 16 kHz 单声道浮点采样编码成规范 PCM16 WAV（与官方语音输入相同的格式）。
    function encodeVoiceWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2);
      const view = new DataView(bytes.buffer);
      const text = (at, value) => {
        for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i);
      };
      text(0, 'RIFF');
      view.setUint32(4, bytes.length - 8, true);
      text(8, 'WAVE');
      text(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, 16000, true);
      view.setUint32(28, 32000, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      text(36, 'data');
      view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      }
      return bytes;
    }

    function voiceBytesToBase64(bytes) {
      let text = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      return btoa(text);
    }

    function voiceCatalogProvider(catalog) {
      if (!catalog || !catalog.selection || !Array.isArray(catalog.providers)) return null;
      return catalog.providers.find((item) => item && item.id === catalog.selection.providerId) || null;
    }

    // 与官方语音输入一致：ready / standby / waking 都可录音；standby 在转写时拉起模型。
    function voiceCatalogUsable(catalog) {
      const provider = voiceCatalogProvider(catalog);
      const phase = provider && provider.preparation && provider.preparation.phase;
      return phase === 'ready' || phase === 'standby' || phase === 'waking';
    }

    function voiceCatalogSelection(catalog) {
      const selection = catalog && catalog.selection ? catalog.selection : {};
      const out = {};
      if (typeof selection.providerId === 'string') out.providerId = selection.providerId;
      if (typeof selection.language === 'string') out.language = selection.language;
      return out;
    }

    function voiceLimits(catalog) {
      const maxDuration = Number(catalog && catalog.maxDurationSeconds);
      const maxBytes = Number(catalog && catalog.maxAudioBytes);
      return {
        maxDurationSeconds:
          Number.isFinite(maxDuration) && maxDuration > 0
            ? Math.min(120, Math.max(1, Math.floor(maxDuration)))
            : 120,
        maxAudioBytes:
          Number.isFinite(maxBytes) && maxBytes > 0
            ? Math.min(8 * 1024 * 1024, Math.max(64 * 1024, Math.floor(maxBytes)))
            : 4 * 1024 * 1024,
      };
    }

    // 麦克风按钮放在纸夹按钮左侧 VOICE_MIC_GAP 处，与纸夹垂直居中对齐。
    function voiceButtonPlacement(composer, size = VOICE_MIC_SIZE, gap = VOICE_MIC_GAP) {
      const height = composer && Number.isFinite(composer.h) ? composer.h : size;
      const top = composer && Number.isFinite(composer.y) ? composer.y + Math.round((height - size) / 2) : 0;
      const left = composer && Number.isFinite(composer.x) ? composer.x - gap - size : 0;
      return { left, top, size };
    }

    function formatVoiceTime(seconds) {
      const value = Math.max(0, Math.floor(seconds || 0));
      const minutes = Math.floor(value / 60);
      const rest = value % 60;
      return minutes + ':' + (rest < 10 ? '0' : '') + rest;
    }

    function sameVoiceComposer(a, b) {
      if (a === b) return true;
      if (!a || !b) return false;
      return (
        a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h &&
        a.href === b.href && a.color === b.color && a.theme === b.theme
      );
    }

    async function refreshVoiceCatalog() {
      const speech = voiceService;
      if (!speech || typeof speech.catalog !== 'function') return null;
      try {
        const result = await speech.catalog();
        if (result && result.ok && result.value) {
          voiceCatalog = result.value;
          const usable = voiceCatalogUsable(voiceCatalog);
          if (state.voice.catalogUsable !== usable) {
            state.voice.catalogUsable = usable;
            notify();
          }
          return voiceCatalog;
        }
      } catch {
        // 语音服务暂不可用：按未就绪处理，不影响聊天模式
      }
      voiceCatalog = null;
      if (state.voice.catalogUsable) {
        state.voice.catalogUsable = false;
        notify();
      }
      return null;
    }

    function setVoicePhase(phase, message, error) {
      state.voice.phase = phase;
      state.voice.message = message || '';
      state.voice.error = !!error;
      notify();
    }

    function clearVoiceNoticeTimer() {
      if (voiceNoticeTimer) {
        clearTimeout(voiceNoticeTimer);
        voiceNoticeTimer = null;
      }
    }

    function showVoiceFeedback(message, error, ms) {
      clearVoiceNoticeTimer();
      state.voice.phase = 'feedback';
      state.voice.message = message || '';
      state.voice.error = !!error;
      notify();
      voiceNoticeTimer = setTimeout(() => {
        voiceNoticeTimer = null;
        if (state.voice.phase === 'feedback') {
          state.voice.phase = 'idle';
          state.voice.message = '';
          state.voice.error = false;
          notify();
        }
      }, ms || VOICE_NOTICE_MS);
    }

    function stopVoiceTracks(session) {
      try {
        if (session && session.stream) {
          session.stream.getTracks().forEach((track) => {
            try {
              track.stop();
            } catch (e) {}
          });
        }
      } catch (e) {}
      // 关闭只为声波服务的 AnalyserNode 音频上下文；录音/识别不受影响。
      try {
        if (session && session.audioContext) {
          const audioContext = session.audioContext;
          session.audioContext = null;
          session.analyser = null;
          session.levelSamples = null;
          if (audioContext.state !== 'closed' && typeof audioContext.close === 'function') {
            const pending = audioContext.close();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          }
        }
      } catch (e) {}
    }

    function cancelVoice() {
      voiceRun += 1;
      const session = voiceSession;
      voiceSession = null;
      if (session) {
        if (session.timer) {
          clearTimeout(session.timer);
          session.timer = null;
        }
        try {
          session.abort.abort();
        } catch (e) {}
        try {
          if (session.recorder && session.recorder.state !== 'inactive') session.recorder.stop();
        } catch (e) {}
        stopVoiceTracks(session);
      }
      clearVoiceNoticeTimer();
      if (state.voice.phase !== 'idle') {
        state.voice.phase = 'idle';
        state.voice.message = '';
        state.voice.error = false;
        notify();
      }
    }

    function settleVoiceSession(session) {
      if (!session) return;
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      if (voiceSession === session) voiceSession = null;
    }

    async function startVoice() {
      const currentPhase = state.voice.phase;
      if (currentPhase === 'requesting' || currentPhase === 'recording' || currentPhase === 'transcribing') return;
      clearVoiceNoticeTimer();
      const speech = voiceService;
      if (!speech || typeof speech.transcribe !== 'function') {
        showVoiceFeedback('语音服务不可用，请先在 Harness 中启用「语音输入」', true, 5000);
        return;
      }
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function' ||
        typeof MediaRecorder === 'undefined'
      ) {
        showVoiceFeedback('当前环境不支持录音', true, 5000);
        return;
      }
      // 在第一个 await 前占住代次：目录加载期间取消也必须让这次启动失效。
      const run = ++voiceRun;
      const catalog = await refreshVoiceCatalog();
      if (run !== voiceRun) return;
      if (!catalog || !voiceCatalogUsable(catalog)) {
        showVoiceFeedback('语音输入尚未就绪，请先在 Harness 设置中准备语音模型', true, 5000);
        return;
      }
      const limits = voiceLimits(catalog);
      const selection = voiceCatalogSelection(catalog);
      setVoicePhase('requesting', '正在请求麦克风…', false);
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        });
      } catch (error) {
        if (run !== voiceRun) return;
        const name = error && error.name;
        const message =
          name === 'NotAllowedError'
            ? '麦克风权限被拒绝，请在系统设置中允许 DSH 使用麦克风'
            : name === 'NotFoundError' || name === 'OverconstrainedError'
              ? '没有找到可用的麦克风'
              : '无法开始录音：' + firstLine(error);
        showVoiceFeedback(message, true, 5000);
        return;
      }
      if (run !== voiceRun) {
        stopVoiceTracks({ stream });
        return;
      }
      let recorder;
      try {
        recorder = new MediaRecorder(stream);
      } catch (error) {
        stopVoiceTracks({ stream });
        showVoiceFeedback('无法开始录音：' + firstLine(error), true, 5000);
        return;
      }
      const session = {
        run,
        stream,
        recorder,
        chunks: [],
        startedAt: Date.now(),
        timer: null,
        abort: new AbortController(),
        selection,
        maxDurationSeconds: limits.maxDurationSeconds,
        maxAudioBytes: limits.maxAudioBytes,
      };
      // 实时电平（AnalyserNode）只用于状态条里的声波；拿不到就不显示声波，录音照常。
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (AudioCtor) {
          const audioContext = new AudioCtor();
          try {
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.55;
            audioContext.createMediaStreamSource(stream).connect(analyser);
            session.audioContext = audioContext;
            session.analyser = analyser;
            session.levelSamples = new Float32Array(analyser.fftSize);
            if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
              Promise.resolve(audioContext.resume()).catch(() => {});
            }
          } catch (error) {
            try {
              const pending = audioContext.close();
              if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch (e) {}
          }
        }
      } catch (e) {
        // 电平动画不可用：不影响录音
      }
      recorder.ondataavailable = (event) => {
        if (event && event.data && event.data.size > 0) session.chunks.push(event.data);
      };
      recorder.onerror = () => {
        if (voiceSession === session) {
          settleVoiceSession(session);
          stopVoiceTracks(session);
          showVoiceFeedback('录音出错，请重试', true, 4500);
        }
      };
      try {
        recorder.start();
      } catch (error) {
        stopVoiceTracks(session);
        showVoiceFeedback('无法开始录音：' + firstLine(error), true, 5000);
        return;
      }
      voiceSession = session;
      session.timer = setTimeout(() => {
        if (voiceSession === session && state.voice.phase === 'recording') finishVoice();
      }, limits.maxDurationSeconds * 1000);
      setVoicePhase('recording', '', false);
    }

    function voiceStopAndEncode(session) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try {
          if (!session.recorder || session.recorder.state === 'inactive') {
            done();
            return;
          }
          session.recorder.onstop = done;
          session.recorder.onerror = () => {
            if (settled) return;
            settled = true;
            reject(new Error('record-failed'));
          };
          session.recorder.stop();
        } catch (error) {
          if (!settled) {
            settled = true;
            reject(error);
          }
        }
      }).then(() => {
        stopVoiceTracks(session);
        const blob = new Blob(session.chunks, { type: (session.recorder && session.recorder.mimeType) || 'audio/webm' });
        if (!blob.size) throw new Error('empty');
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx || typeof OfflineAudioContext === 'undefined') throw new Error('audio-context');
        const context = new Ctx();
        const close = () => {
          try {
            context.close();
          } catch (e) {}
        };
        return blob
          .arrayBuffer()
          .then((buffer) => context.decodeAudioData(buffer))
          .then((decoded) => {
            const seconds = Math.min(decoded.duration, session.maxDurationSeconds);
            const frames = Math.max(1, Math.floor(seconds * 16000));
            const offline = new OfflineAudioContext(1, frames, 16000);
            const source = offline.createBufferSource();
            source.buffer = decoded;
            source.connect(offline.destination);
            source.start();
            return offline.startRendering().then((rendered) => {
              close();
              return encodeVoiceWave(rendered.getChannelData(0));
            });
          })
          .catch((error) => {
            close();
            throw error;
          });
      });
    }

    async function insertVoiceText(text) {
      const view = element;
      if (!view || typeof view.executeJavaScript !== 'function') return false;
      try {
        const result = await view.executeJavaScript(
          '(' + voiceInsertTextInPage.toString() + ')(' + JSON.stringify(text) + ')',
        );
        return !!(result && result.ok);
      } catch {
        return false;
      }
    }

    async function finishVoice() {
      const session = voiceSession;
      if (!session || state.voice.phase !== 'recording') return;
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      setVoicePhase('transcribing', '', false);
      try {
        const bytes = await voiceStopAndEncode(session);
        if (session.run !== voiceRun) return;
        if (bytes.length > session.maxAudioBytes) {
          showVoiceFeedback('录音过长，请缩短后再试', true, 4500);
          return;
        }
        const speech = voiceService;
        if (!speech || typeof speech.transcribe !== 'function') {
          showVoiceFeedback('语音服务不可用，请重新打开聊天模式后再试', true, 5000);
          return;
        }
        const result = await speech.transcribe(
          Object.assign({ audioBase64: voiceBytesToBase64(bytes) }, session.selection),
          session.abort.signal,
        );
        if (session.run !== voiceRun) return;
        if (!result || !result.ok) {
          const detail = result && result.error && result.error.message ? '：' + result.error.message : '';
          showVoiceFeedback('语音识别失败' + detail, true, 5000);
          return;
        }
        const text = result.value && typeof result.value.text === 'string' ? result.value.text.trim() : '';
        if (!text) {
          showVoiceFeedback('没有识别到内容，请再试一次', true, 4000);
          return;
        }
        const inserted = await insertVoiceText(text);
        if (session.run !== voiceRun) return;
        if (!inserted) {
          showVoiceFeedback('识别成功，但未能写入网页输入框，请重试', true, 5000);
          return;
        }
        showVoiceFeedback('已插入 ' + text.length + ' 字', false, 1600);
      } catch (error) {
        if (session.run !== voiceRun) return;
        if (error && error.name === 'AbortError') {
          setVoicePhase('idle', '', false);
          return;
        }
        const message =
          error && error.message === 'empty'
            ? '没有录到声音，请再试一次'
            : '语音识别失败：' + firstLine(error);
        showVoiceFeedback(message, true, 5000);
      } finally {
        // 识别期间保留 session 让 cancelVoice 能中止请求；成功/失败收尾时才释放。
        if (session.run === voiceRun) settleVoiceSession(session);
      }
    }

    // 无 UI 的语音按钮：渲染在聊天层内（覆盖在 webview 上方），位置跟随网页输入框。
    // 未在聊天模式、网页未就绪、语音服务不可用或找不到输入区时不渲染。
    // 麦克风出现后保留在聊天层里：切到工作模式时让潮汐把聊天层和麦克风一起带走（不再瞬间卸载），
    // 回到聊天时也不用等测量完成才出现；工作模式下由聊天层负责淡出/淡入。
    function VoiceControls() {
      useSpike();
      const wrapperRef = React.useRef(null);
      const waveRef = React.useRef(null);
      const lastStatusRef = React.useRef('');
      const [composer, setComposer] = React.useState(null);
      const [elapsed, setElapsed] = React.useState(0);
      const [hovered, setHovered] = React.useState(false);
      const inChat = state.mode === 'chat';
      const live =
        state.bridge === 'ok' &&
        state.phase === 'ready' &&
        !state.mask &&
        state.voice.service &&
        state.voice.catalogUsable;
      const active = inChat && live;
      // 聊天模式里语音不可用时淡出；工作模式里保持渲染，由聊天层的潮汐淡出/淡入。
      const shown = inChat ? live : true;

      // 按钮不可用时清掉悬停态（切换模式/服务不可用时 mouseleave 未必触发）。
      React.useEffect(() => {
        if (!active) setHovered(false);
      }, [active]);

      React.useEffect(() => {
        if (!active) return undefined; // 保留上次位置：切模式时让麦克风跟着聊天层一起退潮
        let disposed = false;
        let busy = false;
        const measure = () => {
          if (disposed || busy) return;
          const view = typeof element !== 'undefined' ? element : null;
          if (!view || typeof view.executeJavaScript !== 'function') return;
          busy = true;
          Promise.resolve(view.executeJavaScript('(' + voiceMeasureComposerInPage.toString() + ')()'))
            .then((result) => {
              busy = false;
              if (disposed) return;
              const next = result && isChatOrigin(result.href) ? result : null;
              setComposer((prev) => (sameVoiceComposer(prev, next) ? prev : next));
            })
            .catch(() => {
              busy = false;
              if (!disposed) setComposer((prev) => (prev ? null : prev));
            });
        };
        measure();
        const timer = setInterval(measure, VOICE_MEASURE_INTERVAL_MS);
        window.addEventListener('resize', measure);
        return () => {
          disposed = true;
          clearInterval(timer);
          window.removeEventListener('resize', measure);
        };
      }, [active]);

      // 进入聊天模式 / 语音服务就绪时刷新目录，决定按钮是否显示；未就绪时定时重试，
      // 避免一次瞬时失败（或语音服务刚好在重启）让麦克风一直不出现。
      React.useEffect(() => {
        if (state.mode !== 'chat' || !state.voice.service) return undefined;
        refreshVoiceCatalog();
        if (state.voice.catalogUsable) return undefined;
        const timer = setInterval(() => refreshVoiceCatalog(), 5000);
        return () => clearInterval(timer);
      }, [state.mode, state.voice.service, state.voice.catalogUsable]);

      // 离开聊天模式时取消正在进行的录音/识别。
      React.useEffect(() => {
        if (state.mode !== 'chat' && state.voice.phase !== 'idle') cancelVoice();
      }, [state.mode, state.voice.phase]);

      // 录音计时（仅用于按钮旁的状态提示）。
      React.useEffect(() => {
        if (state.voice.phase !== 'recording') {
          setElapsed(0);
          return undefined;
        }
        const update = () => {
          if (voiceSession) setElapsed(Math.max(0, Math.round((Date.now() - voiceSession.startedAt) / 1000)));
        };
        update();
        const timer = setInterval(update, 250);
        return () => clearInterval(timer);
      }, [state.voice.phase]);

      // 录音时在状态条里滚动显示实时声波：直接画 canvas，不触发整棵树的 React 重渲染。
      React.useEffect(() => {
        if (state.voice.phase !== 'recording') return undefined;
        const canvas = waveRef.current;
        if (!canvas || typeof canvas.getContext !== 'function') return undefined;
        const ctx = canvas.getContext('2d');
        if (!ctx) return undefined;
        const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
        canvas.width = Math.round(VOICE_WAVE_WIDTH * dpr);
        canvas.height = Math.round(VOICE_WAVE_HEIGHT * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const history = new Array(VOICE_WAVE_BARS).fill(0);
        let frame = 0;
        let lastAt = 0;
        const draw = (now) => {
          if (now - lastAt >= VOICE_WAVE_INTERVAL_MS) {
            lastAt = now;
            history.shift();
            history.push(voiceSessionLevel());
          }
          ctx.clearRect(0, 0, VOICE_WAVE_WIDTH, VOICE_WAVE_HEIGHT);
          ctx.fillStyle = 'rgba(183, 197, 255, 0.96)';
          const barWidth = 2;
          const gap = (VOICE_WAVE_WIDTH - VOICE_WAVE_BARS * barWidth) / (VOICE_WAVE_BARS - 1);
          for (let i = 0; i < VOICE_WAVE_BARS; i++) {
            const barHeight = 2 + history[i] * (VOICE_WAVE_HEIGHT - 2);
            const x = i * (barWidth + gap);
            const y = (VOICE_WAVE_HEIGHT - barHeight) / 2;
            ctx.beginPath();
            if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, barWidth, barHeight, 1);
            else ctx.rect(x, y, barWidth, barHeight);
            ctx.fill();
          }
          frame = requestAnimationFrame(draw);
        };
        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
      }, [state.voice.phase]);

      if (!composer) return null;

      const placement = voiceButtonPlacement(composer);
      let offsetX = 0;
      let offsetY = 0;
      try {
        const wrapper = wrapperRef.current;
        const view = element;
        if (wrapper && view && typeof view.getBoundingClientRect === 'function') {
          const wr = wrapper.getBoundingClientRect();
          const vr = view.getBoundingClientRect();
          offsetX = vr.left - wr.left;
          offsetY = vr.top - wr.top;
        }
      } catch (e) {
        // 使用 0 偏移
      }
      const left = Math.round(placement.left + offsetX);
      const top = Math.round(placement.top + offsetY);
      const phase = state.voice.phase;
      const recording = phase === 'recording';
      const working = phase === 'requesting' || phase === 'transcribing';
      const statusText = recording
        ? '正在录音 ' + formatVoiceTime(elapsed) + ' · 再点一下结束'
        : phase === 'requesting'
          ? '正在请求麦克风…'
          : phase === 'transcribing'
            ? '正在识别…'
            : phase === 'feedback'
              ? state.voice.message
              : '';
      const showStatus = statusText.length > 0;
      // 淡出时保留上一条文案，气泡不会先变空再消失。
      if (statusText) lastStatusRef.current = statusText;
      const bubbleText = statusText || lastStatusRef.current;
      const dark = composer.theme === 'dark';
      const wrapperWidth = wrapperRef.current ? wrapperRef.current.clientWidth : window.innerWidth || 0;
      const bubbleWidth = 264;
      const statusLeft = Math.max(8, Math.min(left + VOICE_MIC_SIZE - bubbleWidth, Math.max(8, wrapperWidth - bubbleWidth - 8)));
      const statusTop = Math.max(8, top - 46);
      const idleColor = composer.color || '#5f6368';
      const buttonBackground = recording
        ? '#4d6bfe'
        : working
          ? dark
            ? 'rgba(124, 148, 255, 0.18)'
            : 'rgba(77, 107, 254, 0.10)'
          : hovered
            ? dark
              ? 'rgba(255, 255, 255, 0.12)'
              : 'rgba(0, 0, 0, 0.07)'
            : 'transparent';
      const buttonColor = recording
        ? '#ffffff'
        : working
          ? dark
            ? '#aebcff'
            : '#4d6bfe'
          : idleColor;
      const buttonTransform = hovered && !recording && !working ? 'scale(1.08)' : 'scale(1)';
      const pulseRings = recording
        ? [0, 1].map((index) =>
            h('span', {
              key: 'voice-pulse-' + index,
              'data-chat-mode-voice-pulse': '1',
              'aria-hidden': 'true',
              style: {
                position: 'absolute',
                left: left + VOICE_MIC_SIZE / 2,
                top: top + VOICE_MIC_SIZE / 2,
                width: VOICE_MIC_SIZE,
                height: VOICE_MIC_SIZE,
                marginLeft: -VOICE_MIC_SIZE / 2,
                marginTop: -VOICE_MIC_SIZE / 2,
                borderRadius: '50%',
                border: '1.5px solid rgba(77, 107, 254, 0.55)',
                pointerEvents: 'none',
                animation: 'dsh-chat-mode-voice-pulse 1800ms cubic-bezier(0.22, 0.61, 0.36, 1) ' + index * 900 + 'ms infinite',
              },
            }),
          )
        : null;
      const bubbleIndicator = recording
        ? h('canvas', {
            ref: waveRef,
            'data-chat-mode-voice-wave': '1',
            'aria-hidden': 'true',
            width: VOICE_WAVE_WIDTH,
            height: VOICE_WAVE_HEIGHT,
            style: { width: VOICE_WAVE_WIDTH, height: VOICE_WAVE_HEIGHT, display: 'block', flex: '0 0 auto' },
          })
        : working
          ? h(
              'span',
              { 'data-chat-mode-voice-dots': '1', 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', gap: 3, flex: '0 0 auto' } },
              [0, 1, 2].map((index) =>
                h('span', {
                  key: index,
                  'data-chat-mode-voice-dot': '1',
                  style: {
                    width: 4,
                    height: 4,
                    borderRadius: '50%',
                    background: 'rgba(199, 210, 255, 0.95)',
                    display: 'inline-block',
                    animation: 'dsh-chat-mode-voice-dot 1100ms ease-in-out infinite',
                    animationDelay: index * 160 + 'ms',
                  },
                }),
              ),
            )
          : h('span', {
              'data-chat-mode-voice-dot': '1',
              'aria-hidden': 'true',
              style: {
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: state.voice.error ? '#ffb4b4' : '#86e3b0',
                flex: '0 0 auto',
              },
            });
      const statusMotion = showStatus
        ? 'opacity 160ms ease, transform 200ms cubic-bezier(0.22, 0.9, 0.24, 1), visibility 0s linear 0s, left 220ms cubic-bezier(0.22, 0.9, 0.24, 1), top 220ms cubic-bezier(0.22, 0.9, 0.24, 1)'
        : 'opacity 180ms ease, transform 180ms ease, visibility 0s linear 180ms, left 220ms cubic-bezier(0.22, 0.9, 0.24, 1), top 220ms cubic-bezier(0.22, 0.9, 0.24, 1)';
      return h(
        'div',
        {
          ref: wrapperRef,
          'data-chat-mode-voice': '1',
          // 工作模式里保留节点让潮汐带走，但移出 Tab 顺序与无障碍树。
          inert: !active,
          'aria-hidden': active ? undefined : 'true',
          style: {
            position: 'absolute',
            inset: 0,
            zIndex: 5,
            pointerEvents: 'none',
            opacity: shown ? 1 : 0,
            transition: 'opacity 220ms ease',
          },
        },
        h(
          'div',
          {
            'data-chat-mode-voice-status': '1',
            'data-error': state.voice.error ? '1' : undefined,
            role: 'status',
            'aria-live': 'polite',
            style: {
              position: 'absolute',
              left: statusLeft,
              top: statusTop,
              width: bubbleWidth,
              boxSizing: 'border-box',
              padding: '6px 10px',
              borderRadius: 8,
              background: state.voice.error ? 'rgba(120, 28, 28, 0.92)' : 'rgba(24, 24, 28, 0.9)',
              color: '#fff',
              fontSize: 12,
              lineHeight: '18px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
              pointerEvents: 'none',
              boxShadow: '0 6px 18px rgba(0, 0, 0, 0.18)',
              wordBreak: 'break-word',
              opacity: showStatus ? 1 : 0,
              transform: showStatus ? 'translate3d(0, 0, 0) scale(1)' : 'translate3d(0, 6px, 0) scale(0.97)',
              visibility: showStatus ? 'visible' : 'hidden',
              transition: statusMotion,
            },
          },
          bubbleIndicator,
          bubbleText,
        ),
        pulseRings,
        h(
          'button',
          {
            type: 'button',
            'data-chat-mode-voice-button': '1',
            'data-state': recording ? 'recording' : working ? 'transcribing' : 'idle',
            'aria-label': recording ? '停止语音输入' : '语音输入',
            'aria-busy': working ? 'true' : undefined,
            'aria-disabled': working ? 'true' : undefined,
            title: recording ? '停止并识别' : '语音输入',
            disabled: !active,
            tabIndex: active ? 0 : -1,
            onClick: () => {
              if (!active) return;
              if (recording) finishVoice();
              else if (!working) startVoice();
            },
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            style: {
              position: 'absolute',
              left,
              top,
              width: VOICE_MIC_SIZE,
              height: VOICE_MIC_SIZE,
              padding: 0,
              margin: 0,
              border: 'none',
              borderRadius: '50%',
              background: buttonBackground,
              color: buttonColor,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: active ? (working ? 'default' : 'pointer') : 'default',
              pointerEvents: active ? 'auto' : 'none',
              boxShadow: recording ? '0 3px 12px rgba(77, 107, 254, 0.35)' : 'none',
              transform: buttonTransform,
              transition:
                'background-color 160ms ease, color 160ms ease, box-shadow 200ms ease, transform 220ms cubic-bezier(0.34, 1.56, 0.64, 1), left 220ms cubic-bezier(0.22, 0.9, 0.24, 1), top 220ms cubic-bezier(0.22, 0.9, 0.24, 1)',
              animation: 'dsh-chat-mode-voice-in 360ms cubic-bezier(0.34, 1.56, 0.64, 1)',
              boxSizing: 'border-box',
            },
          },
          recording
            ? h(
                'svg',
                { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true', style: { animation: 'dsh-chat-mode-voice-in 240ms ease-out' } },
                h('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.5, fill: 'currentColor' }),
              )
            : working
              ? h(
                  'span',
                  { 'aria-hidden': 'true', style: { position: 'relative', width: 18, height: 18, display: 'inline-block', flex: '0 0 auto' } },
                  h('span', {
                    style: {
                      position: 'absolute',
                      inset: 0,
                      borderRadius: '50%',
                      border: '2px solid ' + (dark ? 'rgba(174, 188, 255, 0.25)' : 'rgba(77, 107, 254, 0.22)'),
                    },
                  }),
                  h('span', {
                    'data-chat-mode-voice-spin': '1',
                    style: {
                      position: 'absolute',
                      inset: 0,
                      borderRadius: '50%',
                      border: '2px solid transparent',
                      borderTopColor: 'currentColor',
                      borderRightColor: 'currentColor',
                      animation: 'dsh-chat-mode-voice-spin 720ms linear infinite',
                    },
                  }),
                )
              : h(
                  'svg',
                  {
                    width: 18,
                    height: 18,
                    viewBox: '0 0 24 24',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: 1.8,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                    'aria-hidden': 'true',
                  },
                  h('path', { d: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z' }),
                  h('path', { d: 'M5 11a7 7 0 0 0 14 0' }),
                  h('path', { d: 'M12 18v3' }),
                ),
        ),
      );
    }

    function SpikeRoot() {
      useSpike();
      const containerRef = React.useRef(null);
      const rootRef = React.useRef(null);

      React.useEffect(() => {
        if (state.mode === 'chat' && containerRef.current) {
          ensureWebview(containerRef.current);
        }
      });

      const chatVisible = state.mode === 'chat';
      const showChat = chatVisible && state.bridge === 'ok';

      // 给 DSH 的工作主列（grid 第 2 列）打上插件私有标记，让潮汐样式只让它轻退/归位。
      // 不移动侧栏列：左上角的侧栏开关是 fixed，移动它的祖先会改变包含块并造成新的跳动。
      React.useEffect(() => {
        try {
          const rootNode = rootRef.current;
          const overlayLayer = rootNode && rootNode.closest ? rootNode.closest('[data-shell-overlay]') : null;
          const frame = overlayLayer && overlayLayer.parentElement;
          if (!frame) return undefined;
          let surface = null;
          for (const node of Array.from(frame.children)) {
            if (
              node === overlayLayer ||
              node.nodeType !== 1 ||
              node.hasAttribute('data-shell-leading') ||
              node.hasAttribute('data-shell-bottom')
            ) {
              continue;
            }
            try {
              if (getComputedStyle(node).gridColumnStart === '2') {
                surface = node;
                break;
              }
            } catch {
              // 继续找
            }
          }
          if (!surface) return undefined;
          surface.setAttribute(WORK_SURFACE_ATTR, '');
          return () => {
            try {
              surface.removeAttribute(WORK_SURFACE_ATTR);
            } catch {
              // 节点已卸载
            }
          };
        } catch {
          return undefined;
        }
      }, []);

      // 工作主列的状态：聊天层完全显现时后退并压暗；退潮时移除属性自然过渡回来。
      React.useEffect(() => {
        try {
          const html = document.documentElement;
          if (showChat) html.setAttribute(CHAT_VISIBLE_ATTR, '1');
          else html.removeAttribute(CHAT_VISIBLE_ATTR);
          return () => {
            try {
              html.removeAttribute(CHAT_VISIBLE_ATTR);
            } catch {
              // 忽略
            }
          };
        } catch {
          return undefined;
        }
      }, [showChat]);

      return h(
        'div',
        {
          ref: rootRef,
          style: CHAT_OVERLAY_ROOT_STYLE,
        },
        // 聊天层：始终存在于 DOM 中，只切换可见性/透明度，保证 webview 不被卸载/重载
        // 顶部从 CHAT_LAYER_TOP 开始，避免盖住标题栏（标题栏里的切换按钮仍在聊天层之上）
        h(
          'div',
          {
            'data-chat-layer': 'chat',
            style: {
              position: 'absolute',
              top: CHAT_LAYER_TOP,
              right: 0,
              bottom: 0,
              left: 0,
              display: 'block',
              background: 'var(--dsw-alias-bg-base, #fff)',
              outline: state.inspecting ? '3px dashed rgba(255,64,64,.95)' : 'none',
              pointerEvents: showChat ? 'auto' : 'none',
              zIndex: 1,
              ...chatLayerMotionStyle(showChat, state.inspecting, prefersReducedMotion()),
            },
          },
          h('div', { 'data-chat-tide-wake': '1', 'aria-hidden': 'true', style: CHAT_TIDE_WAKE_STYLE }),
          h('div', {
            ref: containerRef,
            style: { position: 'absolute', inset: 0 },
          }),
          // 加载遮罩：首次加载 / 登录恢复期间盖住聊天区域，消除登录页闪烁（8 秒兜底自动撤掉）
          state.mask
            ? h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    inset: 0,
                    zIndex: 2,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'var(--dsw-alias-bg-base, #fff)',
                    color: LABEL_COLOR,
                    fontSize: 13,
                    pointerEvents: 'auto',
                  },
                },
                '正在加载聊天页面…',
              )
            : null,
          // 进入聊天时扫过聊天层的一道淡浪光（只做低透明度叠加，不改动 webview 内容）
          h('div', { 'data-chat-tide-sheen': '1', 'aria-hidden': 'true', style: CHAT_TIDE_SHEEN_STYLE }),
          // 网页版语音输入：麦克风按钮叠在网页输入框右下角（纸夹左侧）
          h(VoiceControls),
        ),
        // 没有桌面桥时的提示（Web 环境），此时不覆盖应用
        chatVisible && state.bridge === 'missing'
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  top: 'var(--dsh-frame-overlay-top, 52px)',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 25,
                  pointerEvents: 'auto',
                  maxWidth: 560,
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-base, #fff)',
                  border: '1px solid ' + BORDER_COLOR,
                  color: LABEL_COLOR,
                  fontSize: 12,
                  lineHeight: 1.6,
                },
              },
              '未检测到桌面 webview 桥（dshDesktop.browser）：当前环境无法承载网页，' +
                '因此聊天模式不会覆盖应用。请确认在 DSH 桌面端主窗口运行。',
            )
          : null,
        // 聊天层可见时隐藏 DSH 标题栏「收起侧栏」按钮（受控样式，无 UI）
        h(SidebarToggleHider),
        macOS
          ? !headerMounted && h(ModeControls, {
              compact: true,
              placement: { position: 'fixed', top: 10, left: 'max(160px, 50% - 100px)', zIndex: 45 },
            })
          : h(TitlebarControls),
        h(PendingBringBar),
        h(BringDialog),
        // 一键带入的短暂提示（固定文字，不显示选中文字正文）
        state.bring.toast
          ? h(
              'div',
              {
                style: {
                  position: 'fixed',
                  top: 'calc(var(--dsh-windows-titlebar-height, ' +
                    TITLEBAR_HEIGHT_FALLBACK +
                    'px) + 8px)',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 62,
                  pointerEvents: 'none',
                  padding: '6px 12px',
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-base, #fff)',
                  border: '1px solid ' + BORDER_COLOR,
                  color: LABEL_COLOR,
                  fontSize: 12,
                  boxShadow: '0 8px 24px rgba(0,0,0,.18)',
                },
              },
              state.bring.toast,
            )
          : null,
      );
    }

    function apply(ctx) {
      appCtx = ctx;
      try {
        // 插件卸载 / apply 失败时的统一清理：撤销受控隐藏（属性 + <style>）+ 释放 webview 租约。
        // ctx.effect 的返回值即清理函数，插件卸载时由 Cordis 调用。
        ctx.effect(
          () => () => {
            appCtx = null;
            clearPendingBring();
            clearSidebarToggleHiding();
            cancelVoice();
            if (voiceScope && typeof voiceScope.dispose === 'function') {
              try {
                const pending = voiceScope.dispose();
                if (pending && typeof pending.catch === 'function') pending.catch(() => {});
              } catch {
                // 忽略
              }
            }
            voiceScope = null;
            voiceService = null;
            voiceCatalog = null;
            releaseWebview();
          },
          'dsh-chat-mode:cleanup',
        );
        // 网页版语音输入：惰性挂接官方语音服务（remote.speech），与 Harness Agent 同一套。
        // 不能写进顶层 inject：官方语音输入被停用或尚未就绪时，插件仍要正常加载、聊天模式照常可用。
        try {
          voiceScope = ctx.inject(['remote', 'remote.speech'], (scope) => {
            try {
              voiceService = scope && scope.remote && scope.remote.speech ? scope.remote.speech : null;
            } catch {
              voiceService = null;
            }
            if (voiceService) {
              state.voice.service = true;
              notify();
              refreshVoiceCatalog();
            }
            return () => {
              voiceService = null;
              voiceCatalog = null;
              state.voice.service = false;
              state.voice.catalogUsable = false;
              cancelVoice();
              notify();
            };
          });
        } catch {
          voiceService = null;
        }
        // 常驻 overlay：聊天层 + 标题栏切换控件 + 诊断面板 + 带入工作对话框
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            { name: 'shell.overlay', id: 'chat-mode', order: 60 },
            SpikeRoot,
          ),
        );
        if (macOS) {
          ctx.slots.inject('conversation.header.leading', () =>
            ctx.slots.register({ name: 'conversation.header.leading' }, HeaderControls),
          );
        }
        // 设置页：默认启动模式、网页版地址、记住上次模式、登录恢复
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'chat-mode', order: 80, label: '聊天模式' },
            ChatSettingsPage,
          ),
        );
        // 无 UI 桥接组件：挂到 session 作用域的 conversation.input.left。
        // 该位置在 hero 与 composer 两种输入条里都会渲染（空白会话的新会话窗口也能挂上桥），
        // 并通过标准 prop 提供 inputActions + sessionId，供「带入工作模式」在光标处插入草稿。
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            { name: 'conversation.input.left', id: 'chat-mode-input-bridge', order: 50 },
            ComposerBridge,
          ),
        );
      } catch (error) {
        // apply 出错：确保不留下受控隐藏的属性和样式
        clearSidebarToggleHiding();
        try {
          console.error('[chat-mode] apply 失败:', firstLine(error));
        } catch {
          // 忽略
        }
      }
    }

    return { inject: ['slots'], apply };
  },
});
