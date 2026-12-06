import { confirmPluginConnection, openSiteManager, promptPluginConnection } from './views/plugin-access.js?v=20261206-1';
/* 应用壳：会话代际守卫、路由（/ 与 /r/<token>）、顶栏、视图挂载。
   要求：退出/换号立即作废旧请求（gen 校验），不把 A 用户的数据渲染给 B。 */

import { api, onUnauthorized, errorText } from './api.js';
import { h, clear, toast, confirmDialog } from './util.js';
import { renderHome } from './views/home.js?v=20261206-1';
import { renderLogin } from './views/login.js?v=20261206-1';
import { renderLedger } from './views/ledger.js?v=20261206-1';
import { renderLanding } from './views/landing.js?v=20261206-1';
import { renderCareer } from './views/career.js?v=20261206-1';
import { renderAssistant } from './views/assistant.js?v=20261125-1';
import { renderSettingsPage } from './views/settings.js?v=20261206-1';
import { startTaskManager, stopTaskManager } from './tasks.js?v=20261125-1';

export const App = {
  gen: 0,
  user: null,
  view: 'boot',
  loggedIn: false
};

export function isStale(gen) { return gen !== App.gen; }

function route() {
  const match = location.pathname.match(/^\/r\/([^/]+)$/);
  if (match) return { name: 'landing', token: decodeURIComponent(match[1]) };
  const params = new URLSearchParams(location.search);
  return {
    name: 'app', panel: params.get('panel'), applicationId: params.get('app') || params.get('applicationId'),
    apps: params.get('apps'), view: params.get('view'), section: params.get('section'), tab: params.get('tab'), autorun: params.get('autorun'), resume: params.get('resume'), report: params.get('report'), onboarding: params.get('onboarding'), draft: params.get('draft')
  };
}

function rootEl() { return document.getElementById('tn-root'); }

/* 视图级清理：官网首页的 ScrollSpy / 定时器 / 滚动监听必须在切换视图时断开。 */
let homeCleanup = null;
function cleanupView() {
  if (typeof homeCleanup === 'function') {
    try { homeCleanup(); } catch { /* 清理失败不阻断路由 */ }
  }
  homeCleanup = null;
}

/* 保留托管平台的 ?sharecode=…，避免官网/登录分流把分享码丢掉。 */
function currentShareCode() {
  try { return new URLSearchParams(location.search).get('sharecode') || ''; } catch { return ''; }
}
function loginUrl() {
  const share = currentShareCode();
  return share ? `/?view=login&sharecode=${encodeURIComponent(share)}` : '/?view=login';
}
function homeUrl() {
  const share = currentShareCode();
  return share ? `/?sharecode=${encodeURIComponent(share)}` : '/';
}

/* 判断当前 URL 是否只是主站入口（没有深链参数）。 */
function isPlainEntry(routeInfo) {
  return !routeInfo.panel && !routeInfo.applicationId && !routeInfo.apps && !routeInfo.view
    && !routeInfo.section && !routeInfo.tab && !routeInfo.autorun && !routeInfo.resume
    && !routeInfo.report && !routeInfo.onboarding && !routeInfo.draft;
}

function showHomePage(loggedIn) {
  cleanupView();
  stopTaskManager();
  App.gen += 1;
  App.loggedIn = Boolean(loggedIn);
  if (!loggedIn) App.user = null;
  App.view = 'home';
  resetOverlays();
  const root = rootEl();
  clear(root);
  homeCleanup = renderHome(root, {
    loggedIn: Boolean(loggedIn),
    loginHref: loginUrl(),
    onLogin: () => {
      history.pushState({}, '', loginUrl());
      showLogin();
    },
    onEnterApp: () => { void enterApp(); }
  });
}

/* 登录/换号时清空抽屉与弹窗，防止上一账号的数据残留 */
function resetOverlays() {
  document.body.classList.remove('tn-resizing-drawer');
  for (const id of ['tn-modal-layer', 'tn-drawer-layer']) {
    const layer = document.getElementById(id);
    if (layer) { layer.hidden = true; layer.replaceChildren(); }
  }
}

export function showLogin(message, { url = null } = {}) {
  cleanupView();
  stopTaskManager();
  App.loggedIn = false;
  App.gen += 1;
  App.view = 'login';
  resetOverlays();
  if (url) history.replaceState({}, '', url);
  const root = rootEl();
  clear(root);
  renderLogin(root, {
    notice: message || null,
    onBack: () => {
      history.pushState({}, '', homeUrl());
      showHomePage(false);
    },
    onSuccess: (data) => {
      if (data?.user) App.user = data.user;
      return enterApp();
    }
  });
}

export async function enterApp(panel = null) {
  cleanupView();
  const gen = ++App.gen;
  App.loggedIn = true;
  App.view = 'app';
  resetOverlays();
  const root = rootEl();
  clear(root);
  try {
    const me = await api.get('/api/v1/me');
    if (isStale(gen)) return;
    App.user = me.data.user;
  } catch (err) {
    if (isStale(gen)) return;
    if (err.status === 401) {
      showLogin('登录状态已失效，请重新登录', { url: loginUrl() });
      return;
    }
    root.append(h('p', { text: errorText(err) }));
    return;
  }
  const currentRoute = route();
  // 从官网预览 / 登录页进入工作台后，去掉仅用于视图分流的 view 参数，
  // 保证刷新仍是工作台。注意：view=viewed / archived 是台账自身的合法视图，
  // 不能一并删除。
  if (currentRoute.view === 'login' || currentRoute.view === 'home') {
    const url = new URL(location.href);
    url.searchParams.delete('view');
    history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    currentRoute.view = null;
  }
  if (currentRoute.panel === 'career' && (currentRoute.apps || currentRoute.autorun)) {
    const url = new URL(location.href);
    url.searchParams.delete('apps');
    url.searchParams.delete('autorun');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
    currentRoute.apps = null;
    currentRoute.autorun = null;
  }
  const requestedPanel = panel || currentRoute.panel;
  const isAssistantLink = requestedPanel === 'assistant';
  // v1.1.5: panel=assistant is a compatibility deep link only. The main
  // workspace always stays on the ledger and the assistant opens as a drawer.
  const activePanel = isAssistantLink ? 'ledger' : requestedPanel;
  const shell = buildShell({ panel: activePanel, view: currentRoute.view, section: currentRoute.section, gen });
  root.append(shell);
  startTaskManager();
  const main = shell.querySelector('#tn-main');
  if (isAssistantLink) {
    const assistantContext = {
      applicationId: currentRoute.applicationId,
      resumeId: currentRoute.resume,
      onboarding: currentRoute.onboarding
    };
    const url = new URL(location.href);
    for (const key of ['panel', 'app', 'applicationId', 'resume', 'onboarding']) url.searchParams.delete(key);
    history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    await renderLedger(main, { gen, panel: 'ledger', initialView: 'applied' });
    if (isStale(gen)) return;
    await window.__tounarOpenAssistant?.(assistantContext);
    return;
  }
  if (['settings', 'mail-admin', 'plugin-connect', 'plugin-sites'].includes(activePanel)) {
    const requestedTab = activePanel === 'mail-admin' ? 'mail-admin'
      : ['plugin-connect', 'plugin-sites'].includes(activePanel) ? 'data' : currentRoute.tab;
    await renderSettingsPage(main, {
      tab: requestedTab || 'reminder',
      isCurrent: () => !isStale(gen),
      onChanged: () => {}
    });
    if (isStale(gen)) return;
    if (activePanel === 'plugin-connect') confirmPluginConnection();
    else if (activePanel === 'plugin-sites') openSiteManager();
    return;
  }
  if (activePanel === 'career') {
    await renderCareer(main, {
      gen, apps: currentRoute.apps, applicationId: currentRoute.applicationId,
      section: currentRoute.section, autorun: currentRoute.autorun, reportId: currentRoute.report, draftId: currentRoute.draft
    });
    if (!isStale(gen)) promptPluginConnection({automatic:true});
    return;
  }
  await renderLedger(main, {
    gen, panel: activePanel, applicationId: currentRoute.applicationId, initialView: currentRoute.view
  });
  if (isStale(gen)) return;
  if (activePanel === 'plugin-connect') confirmPluginConnection();
  else if (activePanel === 'plugin-sites') openSiteManager();
  else promptPluginConnection({automatic:true});
}

const NAV_ICONS = {
  ledger: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3.5h12v13H4zM7 7h6M7 10h6M7 13h4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  reviews: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4h12v9H9l-4 3v-3H4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M7 8h6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  match: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="7" cy="10" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="13" cy="10" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M9.2 10h1.6" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  resume: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3.5h7l3 3v10H5zM12 3.5v3h3M7.5 9h5M7.5 12h5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  assistant: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4.5h12v8H9l-4 3v-3H4z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M7 7.5h6M7 10h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  settings: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="2.4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 2.8v2M10 15.2v2M2.8 10h2M15.2 10h2M4.9 4.9l1.4 1.4M13.7 13.7l1.4 1.4M15.1 4.9l-1.4 1.4M6.3 13.7l-1.4 1.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'
};
function navIcon(name) {
  const node = h('span', { class: 'tn-nav-icon' });
  node.innerHTML = NAV_ICONS[name] || '';
  return node;
}
function navLink({ href, label, test, active = false, icon = null, count = null, sub = false }) {
  return h('a', {
    class: `tn-nav-item${active ? ' active' : ''}${sub ? ' tn-nav-sub' : ''}`,
    href, ...(test ? { 'data-test': test } : {}),
    ...(active ? { 'aria-current': 'page' } : {})
  }, icon ? navIcon(icon) : h('span', { class: 'tn-nav-icon tn-nav-icon-empty' }),
  h('span', { class: 'tn-nav-label', text: label }),
  count == null ? null : h('span', { class: 'tn-nav-count', 'data-test': test ? `${test}-count` : null, text: String(count) }));
}
function navButton({ label, test, icon = null, onclick, sub = false }) {
  return h('button', {
    class: `tn-nav-item tn-nav-button${sub ? ' tn-nav-sub' : ''}`, type: 'button',
    'data-test': test,
    onclick
  }, icon ? navIcon(icon) : h('span', { class: 'tn-nav-icon tn-nav-icon-empty' }),
  h('span', { class: 'tn-nav-label', text: label }));
}
function navGroup(label) { return h('div', { class: 'tn-nav-group-label', text: label }); }

function navState({ panel, view, section }) {
  if (panel === 'career') return ['resume', 'rewrite'].includes(section) ? 'resume' : 'match';
  if (panel === 'reviews' || view === 'reviews') return 'reviews';
  if (view === 'viewed') return 'viewed';
  if (view === 'archived') return 'archived';
  if (['settings', 'mail-admin', 'plugin-connect', 'plugin-sites'].includes(panel)) return 'settings';
  return 'applied';
}

function buildShell({ panel, view, section, gen }) {
  const nav = navState({ panel, view, section });
  const sidebar = h('aside', { class: 'tn-sidebar', id: 'tn-sidebar', 'aria-label': '主导航' });
  const brand = h('a', { class: 'tn-sidebar-brand', href: '/', 'aria-label': 'TOUNAR 帮你理首页' },
    h('span', { class: 'tn-brand-mark', text: 'T' }),
    h('span', { class: 'tn-brand-word' }, h('strong', { text: 'TOUNAR' }), h('span', { text: '帮你理' }))
  );
  const counts = { pending: null, viewed: null, archived: null };
  const pendingBadge = h('span', { class: 'tn-nav-count', 'data-test': 'sidebar-pending-count', hidden: true });
  const viewedBadge = h('span', { class: 'tn-nav-count', 'data-test': 'sidebar-viewed-count', hidden: true });
  const archivedBadge = h('span', { class: 'tn-nav-count', 'data-test': 'sidebar-archived-count', hidden: true });
  function withBadge(href, label, test, badge, icon, active = false) {
    return h('a', {
      class: `tn-nav-item${active ? ' active' : ''}`, href, 'data-test': test,
      ...(active ? { 'aria-current': 'page' } : {}),
      onclick: closeMobileNav
    }, navIcon(icon), h('span', { class: 'tn-nav-label', text: label }), badge);
  }
  const work = h('div', { class: 'tn-nav-section' },
    navGroup('工作台'),
    withBadge('/', '投递台账', 'nav-ledger', null, 'ledger', nav === 'applied'),
    withBadge('/?panel=ledger&view=viewed', '看过没投', 'nav-viewed', viewedBadge, null, nav === 'viewed'),
    withBadge('/?panel=ledger&view=archived', '已归档', 'nav-archived', archivedBadge, null, nav === 'archived')
  );
  // 待确认是一级入口，徽标只使用服务端的 counts.pending_review；失败时不显示假 0。
  const pendingLink = h('a', {
    class: `tn-nav-item${nav === 'reviews' ? ' active' : ''}`, href: '/?panel=reviews', 'data-test': 'nav-reviews',
    ...(nav === 'reviews' ? { 'aria-current': 'page' } : {}), onclick: closeMobileNav
  }, navIcon('reviews'), h('span', { class: 'tn-nav-label', text: '待确认' }), pendingBadge);
  // v1.1.5: assistant is no longer an analysis sub-page. It becomes a
  // bottom entry above the account area and toggles the half-screen drawer.
  const analysis = h('div', { class: 'tn-nav-section' },
    navGroup('分析'),
    navLink({ href: '/?panel=career&section=match', label: '匹配分析', test: 'nav-match', active: nav === 'match', icon: 'match' }),
    navLink({ href: '/?panel=career&section=resume', label: '简历库', test: 'nav-resume', active: nav === 'resume', icon: 'resume' })
  );
  const tools = h('div', { class: 'tn-nav-section' },
    navGroup('设置'),
    navLink({ href: '/?panel=settings', label: '设置', test: 'nav-settings', active: nav === 'settings', icon: 'settings' })
  );
  const assistantEntry = navButton({
    label: 'AI 投递助理', test: 'nav-assistant', icon: 'assistant',
    onclick: () => toggleAssistantDrawer()
  });
  assistantEntry.classList.add('tn-assistant-entry');
  assistantEntry.setAttribute('aria-controls', 'tn-assistant-drawer');
  assistantEntry.setAttribute('aria-expanded', 'false');
  const account = h('div', { class: 'tn-account' },
    h('div', { class: 'tn-account-label', text: App.user?.is_admin ? '当前账号 · 管理员' : '当前账号' }),
    h('div', { class: 'tn-account-email', 'data-test': 'header-email', title: App.user?.email || '', text: App.user?.email || '' }),
    h('button', {
      class: 'tn-btn tn-btn-sm tn-btn-block', type: 'button', text: '退出登录', 'data-test': 'logout',
      onclick: async () => {
        const ok = await confirmDialog({
          title: '退出登录？',
          message: '退出后本页会清除台账缓存与在途请求。已绑定的插件设备与历史台账不受影响。',
          detail: '如需停止采集或删除数据，请到「数据与授权」面板操作。',
          confirmLabel: '退出登录'
        });
        if (!ok) return;
        try { await api.post('/api/v1/auth/logout'); } catch { /* 退出失败也回登录页 */ }
        App.user = null;
        showLogin('已退出登录', { url: loginUrl() });
      }
    })
  );
  sidebar.append(brand, work, pendingLink, analysis, tools,
    h('div', { class: 'tn-sidebar-bottom' }, assistantEntry, account));

  const menuButton = h('button', {
    class: 'tn-menu-button', type: 'button', 'data-test': 'sidebar-open',
    'aria-controls': 'tn-sidebar', 'aria-expanded': 'false', 'aria-label': '打开导航菜单',
    onclick: () => toggleMobileNav(true)
  }, h('span', { class: 'tn-menu-lines', 'aria-hidden': 'true' }));
  const titleFor = (view) => view === 'reviews' ? '待确认' : view === 'match' ? '匹配分析' : view === 'resume' ? '简历库'
    : view === 'viewed' ? '看过没投' : view === 'archived' ? '已归档'
      : view === 'settings' ? '设置' : '投递台账';
  const pageTitleEl = h('h1', { class: 'tn-topbar-title', 'data-test': 'page-title', text: titleFor(nav) });
  const topbar = h('header', { class: 'tn-topbar' },
    h('div', { class: 'tn-topbar-left' }, menuButton,
      h('div', {}, h('div', { class: 'tn-topbar-kicker', text: 'TOUNAR · 帮你理' }), pageTitleEl)),
    h('div', { class: 'tn-topbar-note', text: '台账与求职进展' })
  );
  const main = h('div', { class: 'tn-main', id: 'tn-main' });
  const workspace = h('div', { class: 'tn-workspace' }, topbar, main);
  const shell = h('div', { class: 'tn-shell' }, sidebar, h('div', { class: 'tn-nav-scrim', onclick: () => toggleMobileNav(false) }), workspace);
  const mobileQuery = window.matchMedia('(max-width: 900px)');
  const assistantDrawer = h('aside', { class: 'tn-assistant-drawer', id: 'tn-assistant-drawer', 'data-test': 'assistant-drawer', 'aria-label': 'AI 投递助理', hidden: true });
  const assistantMask = h('div', { class: 'tn-assistant-drawer-mask', hidden: true, onclick: () => closeAssistantDrawer() });
  const assistantBody = h('div', { class: 'tn-assistant-drawer-body' });
  const drawerContext = h('div', { class: 'tn-assistant-drawer-context', 'data-test': 'assistant-drawer-context' });
  const drawerResizer = h('div', {
    class: 'tn-assistant-resizer',
    'data-test': 'assistant-drawer-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-label': '拖拽调整 AI 投递助理宽度',
    title: '拖拽调整宽度（双击恢复默认）',
    tabindex: '0'
  });
  let assistantOpen = false;
  let assistantWide = false;
  let assistantReady = false;
  let assistantRenderSeq = 0;
  let assistantContextKey = null;
  const DRAWER_WIDTH_STORAGE_KEY = 'tounar.assistant.drawerWidth.v1';
  const DRAWER_MIN_W = 380;
  const drawerMaxWidth = () => Math.max(DRAWER_MIN_W, Math.min(Math.round(window.innerWidth * 0.88), window.innerWidth - 120));
  let rememberedDrawerWidth = (() => {
    try {
      const raw = localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY);
      if (raw == null || raw === '') return null;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch { return null; }
  })();
  const drawerClose = h('button', { class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'assistant-drawer-close', text: '关闭', onclick: () => closeAssistantDrawer() });
  const drawerWide = h('button', {
    class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'assistant-drawer-wide',
    'aria-pressed': 'false', text: '加宽',
    onclick: () => {
      const nextWide = !assistantWide;
      applyDrawerWidth(null, { persist: true });
      assistantWide = nextWide;
      assistantDrawer.classList.toggle('wide', assistantWide);
      drawerWide.textContent = assistantWide ? '半屏' : '加宽';
      drawerWide.setAttribute('aria-pressed', assistantWide ? 'true' : 'false');
    }
  });
  function syncDrawerWide(wide) {
    assistantWide = Boolean(wide);
    assistantDrawer.classList.toggle('wide', assistantWide);
    drawerWide.textContent = assistantWide ? '半屏' : '加宽';
    drawerWide.setAttribute('aria-pressed', assistantWide ? 'true' : 'false');
  }
  function applyDrawerWidth(px, { persist = false, remember = persist } = {}) {
    if (mobileQuery.matches) {
      assistantDrawer.style.removeProperty('--assistant-drawer-width');
      drawerResizer.removeAttribute('aria-valuenow');
      drawerResizer.removeAttribute('aria-valuemin');
      drawerResizer.removeAttribute('aria-valuemax');
      return;
    }
    const maxW = drawerMaxWidth();
    drawerResizer.setAttribute('aria-valuemin', String(DRAWER_MIN_W));
    drawerResizer.setAttribute('aria-valuemax', String(maxW));
    if (px == null) {
      rememberedDrawerWidth = null;
      assistantDrawer.style.removeProperty('--assistant-drawer-width');
      drawerResizer.removeAttribute('aria-valuenow');
      if (persist) {
        try { localStorage.removeItem(DRAWER_WIDTH_STORAGE_KEY); } catch { /* ignore */ }
      }
      return;
    }
    const clamped = Math.max(DRAWER_MIN_W, Math.min(maxW, Math.round(Number(px))));
    assistantDrawer.style.setProperty('--assistant-drawer-width', `${clamped}px`);
    drawerResizer.setAttribute('aria-valuenow', String(clamped));
    syncDrawerWide(clamped >= Math.min(Math.round(window.innerWidth * 0.68), 960));
    if (remember) rememberedDrawerWidth = clamped;
    if (persist) {
      try { localStorage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(clamped)); } catch { /* ignore */ }
    }
  }
  if (rememberedDrawerWidth != null) {
    applyDrawerWidth(rememberedDrawerWidth, { persist: false, remember: false });
  }
  let drawerDrag = null;
  drawerResizer.addEventListener('pointerdown', (e) => {
    if (mobileQuery.matches) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    const initial = Math.round(assistantDrawer.getBoundingClientRect().width) || rememberedDrawerWidth || DRAWER_MIN_W;
    drawerDrag = { pointerId: e.pointerId, lastWidth: initial };
    try { drawerResizer.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    assistantDrawer.classList.add('is-resizing');
    document.body.classList.add('tn-resizing-drawer');
  });
  const onDrawerPointerMove = (e) => {
    if (isStale(gen) || !shell.isConnected || !drawerDrag || e.pointerId !== drawerDrag.pointerId) return;
    const next = window.innerWidth - e.clientX;
    drawerDrag.lastWidth = next;
    applyDrawerWidth(next, { persist: false, remember: false });
  };
  const onDrawerPointerEnd = (e) => {
    if (!drawerDrag || (e && e.pointerId !== drawerDrag.pointerId)) return;
    const finalWidth = drawerDrag.lastWidth;
    try { drawerResizer.releasePointerCapture?.(drawerDrag.pointerId); } catch { /* ignore */ }
    drawerDrag = null;
    assistantDrawer.classList.remove('is-resizing');
    document.body.classList.remove('tn-resizing-drawer');
    if (!isStale(gen) && shell.isConnected) applyDrawerWidth(finalWidth, { persist: true });
  };
  window.addEventListener('pointermove', onDrawerPointerMove);
  window.addEventListener('pointerup', onDrawerPointerEnd);
  window.addEventListener('pointercancel', onDrawerPointerEnd);
  drawerResizer.addEventListener('dblclick', () => {
    if (mobileQuery.matches) return;
    syncDrawerWide(false);
    applyDrawerWidth(null, { persist: true });
  });
  drawerResizer.addEventListener('keydown', (e) => {
    if (mobileQuery.matches) return;
    const step = e.shiftKey ? 64 : 24;
    const current = Math.round(assistantDrawer.getBoundingClientRect().width) || rememberedDrawerWidth || Math.min(Math.round(window.innerWidth * 0.5), 760);
    if (e.key === 'ArrowLeft') { e.preventDefault(); applyDrawerWidth(current + step, { persist: true }); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); applyDrawerWidth(current - step, { persist: true }); }
    else if (e.key === 'Home') { e.preventDefault(); applyDrawerWidth(DRAWER_MIN_W, { persist: true }); }
    else if (e.key === 'End') { e.preventDefault(); applyDrawerWidth(drawerMaxWidth(), { persist: true }); }
  });
  const assistantFab = h('button', {
    class: 'tn-assistant-fab', type: 'button', 'data-test': 'assistant-fab',
    title: '打开 AI 投递助理', 'aria-label': '打开 AI 投递助理',
    onclick: () => toggleAssistantDrawer()
  }, h('span', { text: 'AI' }), h('span', { class: 'tn-assistant-fab-label', text: '投递助理' }));
  assistantDrawer.append(drawerResizer, h('header', { class: 'tn-assistant-drawer-head' },
    h('div', {}, h('strong', { text: 'AI 投递助理' }), drawerContext),
    h('div', { class: 'tn-action-row' }, drawerWide, drawerClose)), assistantBody);
  shell.append(assistantMask, assistantDrawer, assistantFab);

  function setAssistantEntryState(open) {
    assistantEntry.classList.toggle('active', open);
    assistantEntry.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) assistantEntry.setAttribute('aria-current', 'page');
    else assistantEntry.removeAttribute('aria-current');
  }
  function focusAssistantInput() {
    requestAnimationFrame(() => {
      const input = assistantBody.querySelector('[data-test="assistant-input"]');
      input?.focus({ preventScroll: true });
    });
  }
  function assistantContextFrom(options = {}) {
    const hasOptions = Boolean(options && Object.keys(options).length > 0);
    const params = new URLSearchParams(location.search);
    const linked = window.__tounarAssistantContext?.type === 'application' ? window.__tounarAssistantContext : null;
    const pageContext = {
      applicationId: params.get('app') || params.get('applicationId') || linked?.id || null,
      resumeId: params.get('resume') || null,
      onboarding: params.get('onboarding') || null
    };
    // Re-opening with the bottom entry must not discard an in-progress
    // conversation. Reuse the mounted instance when the page adds no context.
    if (!hasOptions && assistantReady && !pageContext.applicationId && !pageContext.resumeId && !pageContext.onboarding) {
      try { return JSON.parse(assistantContextKey) || pageContext; } catch { return pageContext; }
    }
    if (!hasOptions) return pageContext;
    return {
      applicationId: options.applicationId ?? null,
      resumeId: options.resumeId ?? null,
      onboarding: options.onboarding ?? null
    };
  }
  function describeAssistantContext(ctx) {
    if (ctx.applicationId) {
      const linked = window.__tounarAssistantContext;
      return linked?.id === ctx.applicationId ? `当前查看：${linked.label}` : '当前上下文：岗位对话';
    }
    if (ctx.onboarding === 'profile') return '当前上下文：求职画像';
    return `当前页面：${titleFor(nav)}`;
  }
  async function openAssistantDrawer(options = {}) {
    closeMobileNav();
    const context = assistantContextFrom(options);
    const key = JSON.stringify(context);
    drawerContext.textContent = describeAssistantContext(context);
    assistantOpen = true;
    assistantDrawer.hidden = false;
    assistantMask.hidden = false;
    shell.classList.add('assistant-drawer-open');
    setAssistantEntryState(true);
    if (assistantReady && key === assistantContextKey) {
      focusAssistantInput();
      return;
    }
    assistantReady = true;
    assistantContextKey = key;
    const renderSeq = ++assistantRenderSeq;
    // assistant.js clears its container before mounting. Never leave a loading
    // placeholder outside the assistant flex column: it squeezes the composer.
    clear(assistantBody);
    try {
      await renderAssistant(assistantBody, { gen, ...context });
      if (renderSeq !== assistantRenderSeq) return;
      if (assistantOpen) focusAssistantInput();
    } catch (error) {
      if (renderSeq !== assistantRenderSeq) return;
      assistantReady = false;
      clear(assistantBody);
      assistantBody.append(h('div', { class: 'tn-inline-msg err', text: 'AI 助手加载失败：' + errorText(error) }));
    }
  }
  function closeAssistantDrawer() {
    assistantOpen = false;
    assistantDrawer.hidden = true;
    assistantMask.hidden = true;
    shell.classList.remove('assistant-drawer-open');
    setAssistantEntryState(false);
    // Keep the assistant mounted so closing/reopening never drops a streaming
    // reply. Context switches and account changes remount it explicitly.
  }
  function toggleAssistantDrawer(options = {}) {
    if (assistantOpen) closeAssistantDrawer();
    else openAssistantDrawer(options);
  }
  setAssistantEntryState(false);

  function syncMobileFocus() {
    const mobile = mobileQuery.matches;
    const open = shell.classList.contains('nav-open');
    if (!mobile) {
      sidebar.inert = false;
      workspace.inert = false;
      sidebar.removeAttribute('aria-hidden');
      return;
    }
    sidebar.inert = !open;
    workspace.inert = open;
    if (open) sidebar.removeAttribute('aria-hidden');
    else sidebar.setAttribute('aria-hidden', 'true');
  }
  function toggleMobileNav(open) {
    const hadFocus = sidebar === document.activeElement || sidebar.contains(document.activeElement);
    shell.classList.toggle('nav-open', open);
    menuButton.setAttribute('aria-expanded', open ? 'true' : 'false');
    syncMobileFocus();
    if (open) {
      sidebar.setAttribute('tabindex', '-1');
      sidebar.focus({ preventScroll: true });
    } else if (hadFocus) {
      menuButton.focus({ preventScroll: true });
    }
  }
  function closeMobileNav() {
    if (shell.classList.contains('nav-open')) toggleMobileNav(false);
  }
  function setViewChrome(view) {
    if (!view) return;
    const activeTest = { applied: 'nav-ledger', viewed: 'nav-viewed', archived: 'nav-archived', reviews: 'nav-reviews' }[view];
    for (const test of ['nav-ledger', 'nav-viewed', 'nav-archived', 'nav-reviews']) {
      const node = sidebar.querySelector(`[data-test="${test}"]`);
      if (!node) continue;
      const isActive = test === activeTest;
      node.classList.toggle('active', isActive);
      if (isActive) node.setAttribute('aria-current', 'page');
      else node.removeAttribute('aria-current');
    }
    for (const test of ['nav-match', 'nav-resume', 'nav-settings']) {
      const node = sidebar.querySelector(`[data-test="${test}"]`);
      if (!node) continue;
      node.classList.remove('active');
      node.removeAttribute('aria-current');
    }
    pageTitleEl.textContent = titleFor(view);
  }
  const onKey = (e) => {
    // A modal inside the assistant (job picker, history, confirmation) owns
    // Escape first; otherwise closing it would also collapse the drawer.
    if (e.key === 'Escape' && assistantOpen) {
      if (document.querySelector('.tn-modal-layer:not([hidden])')) return;
      e.preventDefault(); closeAssistantDrawer(); return;
    }
    if (e.key === 'Escape' && shell.classList.contains('nav-open')) { e.preventDefault(); toggleMobileNav(false); return; }
    if (e.key !== 'Tab' || !mobileQuery.matches || !shell.classList.contains('nav-open')) return;
    const focusables = [...sidebar.querySelectorAll('a[href], button:not([disabled]), input, select, textarea, [tabindex="0"]')]
      .filter((node) => !node.hidden && node.getClientRects().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!sidebar.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const onView = (event) => { if (!isStale(gen) && shell.isConnected) setViewChrome(event.detail?.view); };
  const onOpenAssistant = (event) => {
    if (isStale(gen) || !shell.isConnected) return;
    openAssistantDrawer(event.detail || {});
  };
  document.addEventListener('keydown', onKey);
  window.addEventListener('tounar:view', onView);
  window.addEventListener('tounar:open-assistant', onOpenAssistant);
  window.__tounarOpenAssistant = (options = {}) => {
    if (isStale(gen) || !shell.isConnected) return undefined;
    return openAssistantDrawer(options);
  };
  window.__tounarCloseAssistant = () => {
    if (!isStale(gen) && shell.isConnected) closeAssistantDrawer();
  };
  const onResize = () => {
    if (isStale(gen) || !shell.isConnected) return;
    if (mobileQuery.matches) {
      assistantDrawer.style.removeProperty('--assistant-drawer-width');
      drawerResizer.removeAttribute('aria-valuenow');
      drawerResizer.removeAttribute('aria-valuemin');
      drawerResizer.removeAttribute('aria-valuemax');
    } else if (rememberedDrawerWidth != null) {
      applyDrawerWidth(rememberedDrawerWidth, { persist: false, remember: false });
    }
  };
  window.addEventListener('resize', onResize);
  mobileQuery.addEventListener('change', () => { syncMobileFocus(); onResize(); });
  syncMobileFocus();
  // 侧栏计数使用与台账相同的服务端口径；加载失败保持未知，绝不显示假 0。
  function applyCounts(next) {
    if (!next) return;
    counts.pending = next.pending_review ?? null;
    counts.viewed = next.viewed ?? null;
    counts.archived = next.archived ?? null;
    for (const [node, value] of [[pendingBadge, counts.pending], [viewedBadge, counts.viewed], [archivedBadge, counts.archived]]) {
      node.hidden = value == null;
      node.textContent = value == null ? '' : String(value);
    }
  }
  const onCounts = (event) => { if (!isStale(gen) && shell.isConnected) applyCounts(event.detail); };
  window.addEventListener('tounar:counts', onCounts);
  window.addEventListener('tounar:data-changed', () => {
    if (isStale(gen) || !shell.isConnected) return;
    api.get('/api/v1/ledger?view=applied&limit=1')
      .then((res) => { if (!isStale(gen) && shell.isConnected) applyCounts(res.data?.counts); })
      .catch(() => { /* 保持未知，不显示假 0 */ });
  });
  api.get('/api/v1/ledger?view=applied&limit=1').then((res) => {
    if (!isStale(gen) && shell.isConnected) applyCounts(res.data?.counts);
  }).catch(() => { /* 保持未知，不显示 0 */ });
  return shell;
}

/* 顶栏在进入台账前挂载（登录页/落地页无顶栏） */

async function boot() {
  cleanupView();
  const r = route();
  if (r.name === 'landing') {
    App.view = 'landing';
    await renderLanding(rootEl(), r.token);
    return;
  }

  // 官网预览：显式 ?view=home 时无论是否登录都展示首页。
  // 已登录用户的主按钮显示「进入工作台」，不会误触登录流程。
  if (r.view === 'home') {
    let loggedIn = false;
    try {
      const me = await api.get('/api/v1/me', { silent401: true });
      App.user = me.data.user;
      loggedIn = true;
    } catch {
      App.user = null;
    }
    showHomePage(loggedIn);
    return;
  }

  // 登录深链：已登录直接进入工作台，未登录停留在登录页。
  if (r.view === 'login') {
    try {
      const me = await api.get('/api/v1/me', { silent401: true });
      App.user = me.data.user;
      await enterApp(r.panel);
    } catch (err) {
      if (err.status === 401) showLogin();
      else showLogin(`无法连接服务：${errorText(err)}`);
    }
    return;
  }

  // 主应用：先查会话，未登录不闪现上一用户台账。
  try {
    const me = await api.get('/api/v1/me', { silent401: true });
    App.user = me.data.user;
    await enterApp(r.panel);
  } catch (err) {
    if (err.status === 401) {
      // 未登录访问 / 默认进入官网首页；带 panel/app 等深链参数时保持原行为，
      // 先登录，登录成功后恢复进入对应面板。
      if (isPlainEntry(r)) showHomePage(false);
      else showLogin();
    } else if (isPlainEntry(r)) {
      // 官网是静态落地页；即使接口暂不可用也应可阅读。
      showHomePage(false);
    } else {
      // 网络/503：保留会话判断，显示错误登录页（不塞演示数据）
      showLogin(`无法连接服务：${errorText(err)}`);
    }
  }
}

/* 401 全局处理：只在已登录且仍是当前代际时回落一次 */
onUnauthorized(() => {
  if (App.loggedIn) {
    const params = new URLSearchParams(location.search);
    const viewParam = params.get('view');
    const deepLink = Boolean(params.get('panel') || params.get('app') || params.get('apps') || params.get('applicationId'))
      || (viewParam && !['login', 'home'].includes(viewParam))
      || location.pathname.startsWith('/r/');
    showLogin('登录状态已失效，请重新登录', deepLink ? {} : { url: loginUrl() });
    toast('登录状态已失效，请重新登录', 'err');
  }
});

export function setUser(user) { App.user = user; }

export const appExports = { buildShell, toast };

window.addEventListener('popstate', () => {
  // popstate 统一走 boot：既支持工作台内部前进/后退，也支持官网 ↔ 登录页 ↔
  // 深链之间的浏览器后退，不会因为 App.loggedIn 残留而跳过官网预览。
  void boot();
});

boot();
