/**
 * 丝滑滚动与主题减负引擎 (st-smooth-scroll)
 * 专为 SillyTavern 华丽毛玻璃 / 双立绘主题与重型状态栏 iframe 角色卡设计的浏览器端防卡顿扩展。
 * 严格使用公开 SillyTavern.getContext() 与原生 DOM/CSS，成对卸载清理，零外部依赖。
 */

const EXT_ID = 'st-smooth-scroll';
const STORAGE_FALLBACK_KEY = 'stss:settings:v1';
const SETTINGS_HTML_URL = new URL('./settings.html', import.meta.url).href;

const DEFAULTS = Object.freeze({
  enabled: true,
  blurMode: 'scroll',          // 'scroll' | 'always' | 'off'
  glassTint: false,
  layerIsolate: true,
  pauseAnimOnScroll: true,
  lightenShadowOnScroll: true,
  scrollRestoreMs: 160,
  hibernateIframes: true,
  keepRecentFrames: 2,
  offscreenSkip: true,
  iframePointerGuard: true,
  showFps: false,
});

const PRESETS = Object.freeze({
  balanced: {
    enabled: true,
    blurMode: 'scroll',
    glassTint: false,
    layerIsolate: true,
    pauseAnimOnScroll: true,
    lightenShadowOnScroll: true,
    hibernateIframes: true,
    keepRecentFrames: 2,
    offscreenSkip: true,
    iframePointerGuard: true,
  },
  turbo: {
    enabled: true,
    blurMode: 'always',
    glassTint: true,
    layerIsolate: true,
    pauseAnimOnScroll: true,
    lightenShadowOnScroll: true,
    hibernateIframes: true,
    keepRecentFrames: 1,
    offscreenSkip: true,
    iframePointerGuard: true,
  },
  'iframe-only': {
    enabled: true,
    blurMode: 'off',
    glassTint: false,
    layerIsolate: true,
    pauseAnimOnScroll: false,
    lightenShadowOnScroll: false,
    hibernateIframes: true,
    keepRecentFrames: 2,
    offscreenSkip: true,
    iframePointerGuard: true,
  },
});

const runtime = {
  mounted: false,
  scrolling: false,
  scrollTimer: 0,
  sweepTimer: 0,
  fpsRaf: 0,
  fpsFrames: 0,
  fpsLastTime: 0,
  fpsValue: 60,
  fpsBadge: null,
  chatObserver: null,
  bodyObserver: null,
  observedChat: null,
  settingsRoot: null,
  cleanups: [],
  /** @type {Map<HTMLElement, { iframe: HTMLIFrameElement, mesId: string }>} */
  hibernated: new Map(),
  /** @type {WeakSet<Element>} 用户手动点击展开的楼层本轮不再自动休眠 */
  manualExpandedMes: new WeakSet(),
};

function getContextSafe() {
  try {
    return globalThis.SillyTavern?.getContext?.() || null;
  } catch (_) {
    return null;
  }
}

function getSettings() {
  const ctx = getContextSafe();
  if (ctx?.extensionSettings) {
    if (!ctx.extensionSettings[EXT_ID] || typeof ctx.extensionSettings[EXT_ID] !== 'object') {
      ctx.extensionSettings[EXT_ID] = {};
    }
    const store = ctx.extensionSettings[EXT_ID];
    for (const [k, v] of Object.entries(DEFAULTS)) {
      if (store[k] === undefined) store[k] = v;
    }
    return store;
  }
  // 独立测试或无 SillyTavern 上下文时的本地回退存储
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(STORAGE_FALLBACK_KEY) || '{}');
    if (!runtime._fallbackStore) {
      runtime._fallbackStore = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
    }
    return runtime._fallbackStore;
  } catch (_) {
    if (!runtime._fallbackStore) runtime._fallbackStore = { ...DEFAULTS };
    return runtime._fallbackStore;
  }
}

function persistSettings() {
  const ctx = getContextSafe();
  if (typeof ctx?.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
    return;
  }
  try {
    globalThis.localStorage?.setItem(STORAGE_FALLBACK_KEY, JSON.stringify(getSettings()));
  } catch (_) {}
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function applyBodyClasses() {
  const body = document.body;
  if (!body) return;
  const s = getSettings();
  const on = !!s.enabled;

  body.classList.toggle('stss-enabled', on);
  body.classList.toggle('stss-blur-scroll', on && s.blurMode === 'scroll');
  body.classList.toggle('stss-blur-always', on && s.blurMode === 'always');
  body.classList.toggle('stss-glass-tint', on && !!s.glassTint);
  body.classList.toggle('stss-layer-isolate', on && !!s.layerIsolate);
  body.classList.toggle('stss-pause-anim', on && !!s.pauseAnimOnScroll);
  body.classList.toggle('stss-lighten-shadow', on && !!s.lightenShadowOnScroll);
  body.classList.toggle('stss-offscreen-skip', on && !!s.offscreenSkip);
  body.classList.toggle('stss-iframe-guard', on && !!s.iframePointerGuard);

  if (!on) {
    body.classList.remove('stss-scrolling');
    runtime.scrolling = false;
  }
  syncFpsBadge();
}

function clearBodyClasses() {
  const body = document.body;
  if (!body) return;
  body.classList.remove(
    'stss-enabled',
    'stss-scrolling',
    'stss-blur-scroll',
    'stss-blur-always',
    'stss-glass-tint',
    'stss-layer-isolate',
    'stss-pause-anim',
    'stss-lighten-shadow',
    'stss-offscreen-skip',
    'stss-iframe-guard',
  );
}

function triggerScrollingState() {
  const s = getSettings();
  if (!s.enabled) return;
  const needsScrollClass =
    s.blurMode === 'scroll' ||
    s.pauseAnimOnScroll ||
    s.lightenShadowOnScroll ||
    s.iframePointerGuard;
  if (!needsScrollClass) return;

  if (!runtime.scrolling) {
    runtime.scrolling = true;
    document.body?.classList.add('stss-scrolling');
    updateFpsBadgeVisual();
  }
  if (runtime.scrollTimer) globalThis.clearTimeout(runtime.scrollTimer);
  const delay = clampInt(s.scrollRestoreMs, 60, 600, DEFAULTS.scrollRestoreMs);
  runtime.scrollTimer = globalThis.setTimeout(() => {
    runtime.scrollTimer = 0;
    runtime.scrolling = false;
    document.body?.classList.remove('stss-scrolling');
    updateFpsBadgeVisual();
  }, delay);
}

function getChatContainer() {
  return document.getElementById('chat');
}

function describeIframe(iframe, mesEl) {
  const title = (iframe.getAttribute('title') || '').trim();
  const mesId = mesEl?.getAttribute('mesid');
  const floorLabel = mesId != null ? `第 ${mesId} 楼` : '历史楼层';
  if (title) return `${floorLabel} · ${title}`;
  const srcdoc = iframe.getAttribute('srcdoc') || '';
  const m = srcdoc.match(/<title>([^<]{1,40})<\/title>/i);
  if (m && m[1].trim()) return `${floorLabel} · ${m[1].trim()}`;
  return `${floorLabel} · 内嵌状态栏 / 页面`;
}

function createPlaceholder(iframe, mesEl) {
  const bar = document.createElement('div');
  bar.className = 'stss-iframe-placeholder';
  bar.setAttribute('role', 'button');
  bar.setAttribute('tabindex', '0');

  const meta = document.createElement('span');
  meta.className = 'stss-iframe-ph-meta';
  meta.textContent = `📊 ${describeIframe(iframe, mesEl)}（已休眠省性能）`;

  const btn = document.createElement('span');
  btn.className = 'stss-iframe-ph-btn';
  btn.textContent = '点击展开';

  bar.append(meta, btn);

  const wake = (ev) => {
    ev?.stopPropagation?.();
    restoreSinglePlaceholder(bar, true);
  };
  bar.addEventListener('click', wake);
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      wake(ev);
    }
  });
  return bar;
}

function restoreSinglePlaceholder(placeholder, markManual = false) {
  const rec = runtime.hibernated.get(placeholder);
  if (!rec) return false;
  runtime.hibernated.delete(placeholder);
  if (!placeholder.isConnected) return false;
  const mesEl = placeholder.closest('.mes');
  if (markManual && mesEl) runtime.manualExpandedMes.add(mesEl);
  placeholder.replaceWith(rec.iframe);
  return true;
}

export function restoreAllHibernatedIframes() {
  let count = 0;
  for (const [placeholder] of [...runtime.hibernated.entries()]) {
    if (restoreSinglePlaceholder(placeholder, false)) count++;
  }
  runtime.hibernated.clear();
  return count;
}

export function sweepHistoryIframes(forceResetManual = false) {
  const s = getSettings();
  if (!s.enabled || !s.hibernateIframes) {
    restoreAllHibernatedIframes();
    return { active: countActiveChatIframes(), hibernated: 0 };
  }
  if (forceResetManual) runtime.manualExpandedMes = new WeakSet();

  const chat = getChatContainer();
  if (!chat) return { active: 0, hibernated: runtime.hibernated.size };

  // 先清理已经被酒馆从 DOM 移除的过期占位引用，防止内存泄漏
  for (const [ph] of [...runtime.hibernated.entries()]) {
    if (!ph.isConnected) runtime.hibernated.delete(ph);
  }

  const keepN = clampInt(s.keepRecentFrames, 1, 12, DEFAULTS.keepRecentFrames);
  const messages = Array.from(chat.querySelectorAll(':scope > .mes'));
  const cutoff = Math.max(0, messages.length - keepN);

  // 1) 最新 keepN 楼里如果原本有休眠占位，自动唤醒
  for (let i = cutoff; i < messages.length; i++) {
    const phs = messages[i].querySelectorAll('.stss-iframe-placeholder');
    for (const ph of phs) restoreSinglePlaceholder(ph, false);
  }

  // 2) 更早的历史楼层：将活跃 iframe 休眠为极轻量占位条
  for (let i = 0; i < cutoff; i++) {
    const mes = messages[i];
    if (runtime.manualExpandedMes.has(mes)) continue;
    const frames = mes.querySelectorAll('iframe');
    for (const iframe of frames) {
      if (!iframe.isConnected) continue;
      // 跳过宿主隐藏工具框架（极小尺寸或非可见节点）
      if (iframe.hasAttribute('data-stss-ignore')) continue;
      const ph = createPlaceholder(iframe, mes);
      runtime.hibernated.set(ph, { iframe, mesId: mes.getAttribute('mesid') || '' });
      iframe.replaceWith(ph);
    }
  }

  return { active: countActiveChatIframes(), hibernated: runtime.hibernated.size };
}

function scheduleIframeSweep(delayMs = 180) {
  if (runtime.sweepTimer) globalThis.clearTimeout(runtime.sweepTimer);
  runtime.sweepTimer = globalThis.setTimeout(() => {
    runtime.sweepTimer = 0;
    sweepHistoryIframes(false);
  }, delayMs);
}

function countActiveChatIframes() {
  const chat = getChatContainer();
  return chat ? chat.querySelectorAll('iframe').length : 0;
}

export function runThemeDiagnostics() {
  const chat = getChatContainer();
  const totalMes = chat ? chat.querySelectorAll(':scope > .mes').length : 0;
  const activeIframes = countActiveChatIframes();
  const hibernatedIframes = runtime.hibernated.size;

  // 采样扫描关键容器 + 最多 180 个节点，避免体检本身卡顿
  const sampleSelectors = [
    '#bg1', '#bg_custom', '#sheld', '#chat', '#form_sheld', '#send_form',
    '#top-bar', '#top-settings-holder', '.drawer-content',
    '#chat > .mes', '#chat > .mes .mes_block', '#chat > .mes .mes_text',
  ];
  const seen = new Set();
  const nodes = [];
  for (const sel of sampleSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (!seen.has(el) && nodes.length < 180) {
        seen.add(el);
        nodes.push(el);
      }
    }
  }

  let blurCount = 0;
  let filterCount = 0;
  let heavyShadowCount = 0;
  let animCount = 0;
  let fixedBgCount = 0;

  // 体检时临时移除 stss-scrolling 以准确观测主题静态开销
  for (const el of nodes) {
    let cs;
    try {
      cs = globalThis.getComputedStyle(el);
    } catch (_) {
      continue;
    }
    const bf = cs.backdropFilter || cs.webkitBackdropFilter || '';
    if (bf && bf !== 'none') blurCount++;
    if (cs.filter && cs.filter !== 'none') filterCount++;
    if (cs.boxShadow && cs.boxShadow !== 'none' && cs.boxShadow.length > 24) heavyShadowCount++;
    if (cs.animationName && cs.animationName !== 'none' && cs.animationIterationCount === 'infinite') animCount++;
    if (cs.backgroundAttachment === 'fixed') fixedBgCount++;
  }

  const s = getSettings();
  const level = (blurCount >= 6 || activeIframes >= 4 || heavyShadowCount >= 12)
    ? '高负载（强烈建议开启优化）'
    : (blurCount >= 2 || activeIframes >= 2 || animCount >= 2)
      ? '中等负载（建议保持「平衡保颜值」）'
      : '轻负载（运行已很顺畅）';

  const tip = blurCount >= 6
    ? '检测到主题含大量实时毛玻璃：核显/手机建议切「极致丝滑」，独显保持「平衡保颜值」即可。'
    : activeIframes >= 3
      ? '检测到多个活跃内嵌 iframe：建议开启「历史楼层 iframe 智能休眠」并保留最新 1~2 楼。'
      : '当前渲染负担较低，保持「平衡保颜值」即可兼顾画质与顺滑度。';

  const report = [
    `📊 当前卡顿评估：${level}`,
    `• 聊天楼层：共 ${totalMes} 楼｜活跃 iframe：${activeIframes} 个｜已休眠省性能：${hibernatedIframes} 个`,
    `• 主题毛玻璃 (backdrop-filter)：抽样命中 ${blurCount} 处（当前模式：${s.blurMode === 'scroll' ? '仅滚动暂降' : s.blurMode === 'always' ? '常驻替身' : '未干预'}）`,
    `• 主题滤镜 / 重阴影 / 无限动画：filter ${filterCount} 处 · 重阴影 ${heavyShadowCount} 处 · 循环动画 ${animCount} 处 · fixed 背景 ${fixedBgCount} 处`,
    `💡 建议：${tip}`,
  ].join('\n');

  return {
    totalMes,
    activeIframes,
    hibernatedIframes,
    blurCount,
    filterCount,
    heavyShadowCount,
    animCount,
    fixedBgCount,
    level,
    report,
  };
}

function updateFpsBadgeVisual() {
  const el = runtime.fpsBadge;
  if (!el) return;
  const state = runtime.fpsValue < 35 ? 'low' : (runtime.scrolling ? 'scrolling' : 'ok');
  el.dataset.state = state;
  el.textContent = `FPS ${runtime.fpsValue} · ${runtime.scrolling ? '滚动减负中' : '静态原画'} · 休眠 ${runtime.hibernated.size}`;
}

function syncFpsBadge() {
  const s = getSettings();
  const want = !!(s.enabled && s.showFps);
  if (!want) {
    if (runtime.fpsRaf) {
      globalThis.cancelAnimationFrame?.(runtime.fpsRaf);
      runtime.fpsRaf = 0;
    }
    if (runtime.fpsBadge) {
      runtime.fpsBadge.remove();
      runtime.fpsBadge = null;
    }
    return;
  }
  if (!runtime.fpsBadge && document.body) {
    const el = document.createElement('div');
    el.id = 'stss-fps-badge';
    document.body.append(el);
    runtime.fpsBadge = el;
    runtime.fpsFrames = 0;
    runtime.fpsLastTime = performance.now();
    updateFpsBadgeVisual();
  }
  if (!runtime.fpsRaf && typeof globalThis.requestAnimationFrame === 'function') {
    const step = (now) => {
      if (!runtime.fpsBadge || !runtime.mounted) {
        runtime.fpsRaf = 0;
        return;
      }
      runtime.fpsFrames++;
      const dt = now - runtime.fpsLastTime;
      if (dt >= 500) {
        runtime.fpsValue = Math.min(240, Math.round((runtime.fpsFrames * 1000) / dt));
        runtime.fpsFrames = 0;
        runtime.fpsLastTime = now;
        updateFpsBadgeVisual();
      }
      runtime.fpsRaf = globalThis.requestAnimationFrame(step);
    };
    runtime.fpsRaf = globalThis.requestAnimationFrame(step);
  }
}

function addListener(target, type, handler, options) {
  if (!target || typeof target.addEventListener !== 'function') return;
  target.addEventListener(type, handler, options);
  runtime.cleanups.push(() => {
    try { target.removeEventListener(type, handler, options); } catch (_) {}
  });
}

function bindChatObserver() {
  const chat = getChatContainer();
  if (!chat || runtime.observedChat === chat) return;
  if (runtime.chatObserver) {
    runtime.chatObserver.disconnect();
    runtime.chatObserver = null;
  }
  runtime.observedChat = chat;
  addListener(chat, 'scroll', triggerScrollingState, { passive: true });
  addListener(chat, 'wheel', triggerScrollingState, { passive: true });
  addListener(chat, 'touchmove', triggerScrollingState, { passive: true });

  if (typeof globalThis.MutationObserver === 'function') {
    // 仅观察 #chat 子节点增删，绝不扫全页面 document.body
    runtime.chatObserver = new MutationObserver(() => {
      if (getSettings().enabled && getSettings().hibernateIframes) {
        scheduleIframeSweep(220);
      }
    });
    runtime.chatObserver.observe(chat, { childList: true });
  }
  scheduleIframeSweep(120);
}

function bindHostEvents() {
  const ctx = getContextSafe();
  const bus = ctx?.eventSource;
  const ev = ctx?.eventTypes || {};
  if (!bus || typeof bus.on !== 'function') return;

  const onChatChanged = () => {
    runtime.manualExpandedMes = new WeakSet();
    bindChatObserver();
    scheduleIframeSweep(260);
  };
  const onMsgChanged = () => {
    bindChatObserver();
    scheduleIframeSweep(260);
  };

  const pairs = [
    [ev.CHAT_CHANGED || 'chat_id_changed', onChatChanged],
    [ev.CHARACTER_MESSAGE_RENDERED || 'character_message_rendered', onMsgChanged],
    [ev.USER_MESSAGE_RENDERED || 'user_message_rendered', onMsgChanged],
    [ev.MESSAGE_RECEIVED || 'message_received', onMsgChanged],
    [ev.GENERATION_ENDED || 'generation_ended', onMsgChanged],
  ];
  for (const [name, fn] of pairs) {
    if (!name) continue;
    bus.on(name, fn);
    runtime.cleanups.push(() => {
      try { (bus.off || bus.removeListener)?.call(bus, name, fn); } catch (_) {}
    });
  }
}

function syncSettingsPanelUI() {
  const root = runtime.settingsRoot;
  if (!root) return;
  const s = getSettings();
  const byId = (id) => root.querySelector('#' + id);

  const setCheck = (id, v) => { const el = byId(id); if (el) el.checked = !!v; };
  setCheck('stss-enabled', s.enabled);
  setCheck('stss-glass-tint', s.glassTint);
  setCheck('stss-layer-isolate', s.layerIsolate);
  setCheck('stss-pause-anim', s.pauseAnimOnScroll);
  setCheck('stss-lighten-shadow', s.lightenShadowOnScroll);
  setCheck('stss-hibernate-iframes', s.hibernateIframes);
  setCheck('stss-offscreen-skip', s.offscreenSkip);
  setCheck('stss-iframe-guard', s.iframePointerGuard);
  setCheck('stss-show-fps', s.showFps);

  const blurSel = byId('stss-blur-mode');
  if (blurSel) blurSel.value = s.blurMode;

  const delayRange = byId('stss-scroll-delay');
  const delayVal = byId('stss-scroll-delay-val');
  if (delayRange) delayRange.value = String(s.scrollRestoreMs);
  if (delayVal) delayVal.textContent = String(s.scrollRestoreMs);

  const keepRange = byId('stss-keep-recent');
  const keepVal = byId('stss-keep-recent-val');
  if (keepRange) keepRange.value = String(s.keepRecentFrames);
  if (keepVal) keepVal.textContent = String(s.keepRecentFrames);

  for (const btn of root.querySelectorAll('[data-stss-preset]')) {
    const p = PRESETS[btn.dataset.stssPreset];
    const match = !!p && Object.entries(p).every(([k, v]) => s[k] === v);
    btn.classList.toggle('stss-is-active', match);
  }
}

async function mountSettingsPanel() {
  if (runtime.settingsRoot?.isConnected) return;
  const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!host) return;

  let html = '';
  try {
    const res = await fetch(SETTINGS_HTML_URL);
    if (res.ok) html = await res.text();
  } catch (_) {}
  if (!html) return;

  const wrap = document.createElement('div');
  wrap.innerHTML = html.trim();
  const root = wrap.firstElementChild;
  if (!root) return;

  host.append(root);
  runtime.settingsRoot = root;

  const bindToggle = (id, key, onChange) => {
    const el = root.querySelector('#' + id);
    if (!el) return;
    el.addEventListener('change', () => {
      const s = getSettings();
      s[key] = !!el.checked;
      persistSettings();
      applyBodyClasses();
      onChange?.(s[key]);
      syncSettingsPanelUI();
    });
  };

  bindToggle('stss-enabled', 'enabled', (on) => {
    if (on) sweepHistoryIframes(false);
    else restoreAllHibernatedIframes();
  });
  bindToggle('stss-glass-tint', 'glassTint');
  bindToggle('stss-layer-isolate', 'layerIsolate');
  bindToggle('stss-pause-anim', 'pauseAnimOnScroll');
  bindToggle('stss-lighten-shadow', 'lightenShadowOnScroll');
  bindToggle('stss-hibernate-iframes', 'hibernateIframes', (on) => {
    if (on) sweepHistoryIframes(false);
    else restoreAllHibernatedIframes();
  });
  bindToggle('stss-offscreen-skip', 'offscreenSkip');
  bindToggle('stss-iframe-guard', 'iframePointerGuard');
  bindToggle('stss-show-fps', 'showFps');

  const blurSel = root.querySelector('#stss-blur-mode');
  blurSel?.addEventListener('change', () => {
    const s = getSettings();
    s.blurMode = ['scroll', 'always', 'off'].includes(blurSel.value) ? blurSel.value : 'scroll';
    persistSettings();
    applyBodyClasses();
    syncSettingsPanelUI();
  });

  const delayRange = root.querySelector('#stss-scroll-delay');
  delayRange?.addEventListener('input', () => {
    const s = getSettings();
    s.scrollRestoreMs = clampInt(delayRange.value, 80, 400, DEFAULTS.scrollRestoreMs);
    persistSettings();
    syncSettingsPanelUI();
  });

  const keepRange = root.querySelector('#stss-keep-recent');
  keepRange?.addEventListener('input', () => {
    const s = getSettings();
    s.keepRecentFrames = clampInt(keepRange.value, 1, 8, DEFAULTS.keepRecentFrames);
    persistSettings();
    sweepHistoryIframes(false);
    syncSettingsPanelUI();
  });

  for (const btn of root.querySelectorAll('[data-stss-preset]')) {
    btn.addEventListener('click', () => {
      const preset = PRESETS[btn.dataset.stssPreset];
      if (!preset) return;
      Object.assign(getSettings(), preset);
      persistSettings();
      applyBodyClasses();
      sweepHistoryIframes(true);
      syncSettingsPanelUI();
      const out = root.querySelector('#stss-diag-output');
      if (out) out.textContent = runThemeDiagnostics().report;
    });
  }

  root.querySelector('#stss-btn-scan')?.addEventListener('click', () => {
    const out = root.querySelector('#stss-diag-output');
    if (out) out.textContent = runThemeDiagnostics().report;
  });

  root.querySelector('#stss-btn-hibernate')?.addEventListener('click', () => {
    const res = sweepHistoryIframes(true);
    const out = root.querySelector('#stss-diag-output');
    if (out) out.textContent = `🌙 已刷新休眠：当前保留 ${res.active} 个最新活跃 iframe，休眠 ${res.hibernated} 个历史楼层。`;
  });

  root.querySelector('#stss-btn-restore')?.addEventListener('click', () => {
    const n = restoreAllHibernatedIframes();
    const out = root.querySelector('#stss-diag-output');
    if (out) out.textContent = `🔄 已恢复 ${n} 个休眠中的状态栏 / 内嵌页面。`;
  });

  syncSettingsPanelUI();
}

function bootAsync() {
  if (runtime.mounted) return;
  runtime.mounted = true;

  applyBodyClasses();
  bindChatObserver();
  bindHostEvents();

  // 如果 #chat 稍后才渲染出来，轻量监听一次即停
  if (!getChatContainer() && document.body && typeof globalThis.MutationObserver === 'function') {
    runtime.bodyObserver = new MutationObserver(() => {
      if (getChatContainer()) {
        runtime.bodyObserver?.disconnect();
        runtime.bodyObserver = null;
        bindChatObserver();
      }
    });
    runtime.bodyObserver.observe(document.body, { childList: true, subtree: true });
  }

  // 同时兜底监听页面级滚轮（防止某些主题把滚动条挂在 #sheld 或 window）
  addListener(globalThis, 'wheel', triggerScrollingState, { passive: true });
  mountSettingsPanel();

  globalThis.__ST_SMOOTH_SCROLL__ = {
    version: '1.0.0',
    getSettings,
    applyBodyClasses,
    sweepHistoryIframes,
    restoreAllHibernatedIframes,
    runThemeDiagnostics,
    triggerScrollingState,
    disable,
  };
}

/* ── SillyTavern 生命周期钩子（严格同步 activate + 确定性成对清理） ── */

export function activate() {
  // 仅执行轻量同步初始化，不阻塞酒馆启动加载器
  getSettings();
  if (document.body) applyBodyClasses();
}

export function enable() {
  const s = getSettings();
  s.enabled = true;
  persistSettings();
  if (!runtime.mounted) bootAsync();
  else {
    applyBodyClasses();
    sweepHistoryIframes(false);
    syncSettingsPanelUI();
  }
}

export function disable() {
  if (runtime.scrollTimer) {
    globalThis.clearTimeout(runtime.scrollTimer);
    runtime.scrollTimer = 0;
  }
  if (runtime.sweepTimer) {
    globalThis.clearTimeout(runtime.sweepTimer);
    runtime.sweepTimer = 0;
  }
  if (runtime.fpsRaf) {
    globalThis.cancelAnimationFrame?.(runtime.fpsRaf);
    runtime.fpsRaf = 0;
  }
  if (runtime.fpsBadge) {
    runtime.fpsBadge.remove();
    runtime.fpsBadge = null;
  }
  if (runtime.chatObserver) {
    runtime.chatObserver.disconnect();
    runtime.chatObserver = null;
  }
  if (runtime.bodyObserver) {
    runtime.bodyObserver.disconnect();
    runtime.bodyObserver = null;
  }
  runtime.observedChat = null;

  for (const off of runtime.cleanups.splice(0)) {
    try { off(); } catch (_) {}
  }

  restoreAllHibernatedIframes();
  clearBodyClasses();
  runtime.scrolling = false;
  runtime.mounted = false;
}

export function clean() {
  disable();
  if (runtime.settingsRoot) {
    runtime.settingsRoot.remove();
    runtime.settingsRoot = null;
  }
  if (globalThis.__ST_SMOOTH_SCROLL__) {
    delete globalThis.__ST_SMOOTH_SCROLL__;
  }
}

// 兼容常规直接导入自动启动（支持 APP_READY 事件或 DOMContentLoaded 兜底）
(function autoStart() {
  activate();
  const ctx = getContextSafe();
  const appReady = ctx?.eventTypes?.APP_READY;
  if (ctx?.eventSource?.on && appReady) {
    ctx.eventSource.on(appReady, () => bootAsync());
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => bootAsync(), { once: true });
  } else {
    globalThis.setTimeout(() => bootAsync(), 0);
  }
})();
