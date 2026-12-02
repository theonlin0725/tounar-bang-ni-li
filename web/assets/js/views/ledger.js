/* 单页台账：三统计 + 工具条 + 投递明细表 + 分页。
   口径：三统计来自同响应 stats（全台账，不随筛选变化）；筛选结果另显 filtered_total；
   所有天数按后台 Asia/Shanghai 口径；请求乱序用 reqSeq 丢弃旧响应。 */

import { api, errorText } from '../api.js';
import { App, isStale } from '../app.js?v=20261125-1';
import {
  h, clear, fmtDateTime, debounce, idemKey,
  STATUS_LABELS, STATUS_ORDER, toast, fmtDate
} from '../util.js';
import { openDetail } from './detail.js?v=20261125-1';
import { renderReviews } from './reviews.js?v=20261125-1';
import { mountOnboardingGuide } from './onboarding.js?v=20261125-1';
import { openManual } from './manual.js';
import { openSettings } from './settings.js?v=20261125-1';

export { openSettings };

const PAGE_SIZE = 20;
const LEDGER_STATUS_PRIORITY = {
  offer: 0,
  interview: 1,
  assessment: 2,
  applied: 3,
  pending: 4,
  rejected: 5,
  closed: 5
};

function statusPriority(status) {
  return Object.prototype.hasOwnProperty.call(LEDGER_STATUS_PRIORITY, status)
    ? LEDGER_STATUS_PRIORITY[status]
    : 99;
}

function sortLedgerItems(items) {
  return [...(items || [])].sort((a, b) => {
    const diff = statusPriority(a?.status) - statusPriority(b?.status);
    if (diff !== 0) return diff;
    const aTime = String(a?.updated_at || '');
    const bTime = String(b?.updated_at || '');
    if (aTime !== bTime) {
      const aMs = Date.parse(aTime);
      const bMs = Date.parse(bTime);
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return bMs - aMs;
      return bTime > aTime ? 1 : -1;
    }
    const aId = String(a?.id || '');
    const bId = String(b?.id || '');
    return aId === bId ? 0 : (bId > aId ? 1 : -1);
  });
}

export async function renderLedger(main, { gen, panel = null, applicationId = null, initialView = null } = {}) {
  const initial = panel === 'reviews'
    ? 'reviews'
    : (['applied', 'viewed', 'archived', 'reviews'].includes(initialView) ? initialView : 'applied');
  const state = {
    view: initial,
    q: '', status: '', source: '', due: false,
    cursor: null, cursorStack: [],
    items: [], stats: null, counts: null, filtered_total: null,
    page: { has_more: false, next_cursor: null },
    freshness: null, as_of: null, data_revision: null,
    loading: false, error: null, errorStale: false, lastLoadedAt: null
  };
  let reqSeq = 0;
  let mounted = true;
  let checkingUpdates = false;
  let highlighted = new Set();
  let updateMessage = '';
  let disposeOnboarding = null;
  let onboardingDismissed = false;

  const onboardingHost = h('div', { id: 'tn-onboarding', class: 'tn-onboarding-host' });
  main.append(
    onboardingHost,
    h('div', { class: 'tn-stats', id: 'tn-stats' }),
    h('div', { id: 'tn-banner' }),
    h('div', { class: 'tn-toolbar', id: 'tn-toolbar' }),
    h('div', { class: 'tn-ledger-sync-bar', 'data-test': 'ledger-mail-sync-bar', hidden: true }),
    h('div', { id: 'tn-content' }),
    h('div', { class: 'tn-freshness', id: 'tn-freshness' })
  );
  const statsEl = main.querySelector('#tn-stats');
  const bannerEl = main.querySelector('#tn-banner');
  const toolbarEl = main.querySelector('#tn-toolbar');
  const syncBarEl = main.querySelector('[data-test="ledger-mail-sync-bar"]');
  const contentEl = main.querySelector('#tn-content');
  const freshnessEl = main.querySelector('#tn-freshness');

  function syncOnboardingVisibility() {
    if (!mounted || isStale(gen) || !main.isConnected || state.view !== 'applied' || onboardingDismissed) {
      disposeOnboarding?.();
      disposeOnboarding = null;
      clear(onboardingHost);
      delete onboardingHost.dataset.onboardingActive;
      onboardingHost.hidden = true;
      return;
    }
    onboardingHost.hidden = false;
    if (!disposeOnboarding) {
      disposeOnboarding = mountOnboardingGuide(onboardingHost, {
        email: App.user?.email,
        onDismiss: () => {
          onboardingDismissed = true;
          disposeOnboarding = null;
          onboardingHost.hidden = true;
        }
      }) || null;
    }
  }
  syncOnboardingVisibility();

  /* ---------- 三统计 ---------- */
  function renderStats() {
    clear(statsEl);
    const stats = state.stats;
    const cards = [
      ['total', '累计投递', stats?.total_applied, '全部申请（含归档与终态），不随筛选变化'],
      ['in-progress', '进行中', stats?.in_progress, '已投且处于已投递/笔试/面试'],
      ['interview', '面试中', stats?.in_interview, '进行中的子集']
    ];
    for (const [key, label, value, note] of cards) {
      statsEl.append(h('div', { class: `tn-stat${state.loading && value == null ? ' is-loading' : ''}` },
        h('div', { class: 'tn-stat-num', 'data-test': `stat-${key}`, text: value == null ? '—' : String(value) }),
        h('div', { class: 'tn-stat-label', text: label }),
        h('div', { class: 'tn-stat-note', text: note })
      ));
    }
  }

  /* ---------- 工具条 ---------- */
  const searchInput = h('input', {
    class: 'tn-input tn-search', type: 'search', placeholder: '搜索公司 / 岗位 / 城市 / 批次',
    'data-test': 'toolbar-search'
  });
  const statusSelect = h('select', { class: 'tn-select', 'data-test': 'toolbar-status' });
  statusSelect.append(h('option', { value: '', text: '全部状态' }));
  for (const s of STATUS_ORDER) statusSelect.append(h('option', { value: s, text: STATUS_LABELS[s] }));
  const sourceSelect = h('select', { class: 'tn-select', 'data-test': 'toolbar-source' });
  sourceSelect.append(
    h('option', { value: '', text: '全部来源' }),
    h('option', { value: 'plugin', text: '插件' }),
    h('option', { value: 'mail', text: '招聘邮件' }),
    h('option', { value: 'manual', text: '手动' })
  );
  const dueCheck = h('input', { type: 'checkbox', 'data-test': 'toolbar-due' });
  const dueWrap = h('label', { class: 'tn-toggle', title: '业务到期记录（与 B 邮件基础集合一致，但不等于本次可发信名单）', 'data-test': 'toolbar-due-wrap' },
    dueCheck, '待回看');
  const clearBtn = h('button', { class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', text: '清除筛选', hidden: true, 'data-test': 'toolbar-clear' });

  let mailSyncButton = null;
  let mailSyncPollSeq = 0;

  function buildToolbar() {
    clear(toolbarEl);
    mailSyncButton = h('button', {
      class: 'tn-btn tn-btn-sm', text: '立即同步邮箱', 'data-test': 'ledger-mail-sync',
      onclick: () => { startLedgerMailSync(); }
    });
    toolbarEl.append(
      searchInput, statusSelect, sourceSelect, dueWrap, clearBtn,
      h('div', { class: 'tn-toolbar-right' },
        mailSyncButton,
        h('button', {
          class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'open-manual',
          title: '补录漏采岗位（与「已归档」记录入口不同）',
          onclick: () => openManual({
            onCreated: (appId) => { resetAndLoad(); if (appId) openDetailFor(appId); },
            onOpenReviews: () => switchView('reviews')
          })
        }, '+ 归档线索'),
        h('span', { class: 'tn-faint tn-tiny', text: '补录漏采岗位' })
      )
    );
  }

  /* ---------- 台账页邮件同步状态条 ---------- */
  function syncStats(c) { return c?.sync_stats || {}; }

  function renderLedgerSyncSyncing(connection, queued = false) {
    const stats = syncStats(connection);
    const total = Number(stats.total || 0);
    const scanned = Number(stats.scanned || 0);
    const pct = stats.percent == null ? null : Math.max(0, Math.min(100, Number(stats.percent)));
    let label = stats.phase_label || '';
    if (stats.phase === 'scanning' && total) {
      label = `正在扫描 ${scanned} / ${total} 封${pct == null ? '' : `（${pct}%）`}`;
    } else if (!label) {
      label = connection.status === 'connecting' || stats.phase === 'connecting'
        ? '正在连接邮箱…'
        : (total ? `正在扫描 ${scanned} / ${total} 封` : '正在获取邮件数量…');
    }
    const applied = Number(stats.applied || 0);
    const pending = Number(stats.pending || 0);
    const ignored = Number(stats.ignored || 0);
    const progressAttrs = { max: '100', 'data-test': 'ledger-mail-sync-progress' };
    if (pct != null) progressAttrs.value = String(pct);
    clear(syncBarEl);
    syncBarEl.hidden = false;
    syncBarEl.append(
      h('div', { class: 'tn-ledger-sync-head' },
        h('span', { class: 'tn-ledger-sync-text', 'data-test': 'ledger-mail-sync-text', text: label }),
        h('span', { class: 'tn-ledger-sync-pct', text: pct == null ? '…' : `${pct}%` })),
      h('progress', progressAttrs),
      h('div', { class: 'tn-ledger-sync-meta' },
        h('span', { 'data-test': 'ledger-mail-sync-counts', text: `已入账 ${applied} · 待确认 ${pending} · 忽略 ${ignored}` }),
        queued || stats.queued_resync === true
          ? h('span', { class: 'tn-ledger-sync-queued', 'data-test': 'ledger-mail-sync-queued', text: '已登记完成后自动补扫' })
          : null)
    );
  }

  function renderLedgerSyncDone(connection) {
    const stats = syncStats(connection);
    const total = Number(stats.total || 0);
    const applied = Number(stats.applied || 0);
    const pending = Number(stats.pending || 0);
    const ignored = Number(stats.ignored || 0);
    const summary = total
      ? `同步完成（扫描 ${total} 封）：自动入账 ${applied} 条 · 待确认 ${pending} 条 · 忽略 ${ignored} 条`
      : '同步完成：暂无新邮件';
    clear(syncBarEl);
    syncBarEl.hidden = false;
    syncBarEl.append(h('div', { class: 'tn-ledger-sync-done' },
      h('span', { 'data-test': 'ledger-mail-sync-summary', text: summary }),
      pending > 0
        ? h('button', {
          class: 'tn-btn tn-btn-sm tn-btn-primary', type: 'button', 'data-test': 'ledger-mail-sync-open-reviews',
          text: `去待确认（${pending}）`, onclick: () => switchView('reviews')
        })
        : null,
      h('button', {
        class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'ledger-mail-sync-close',
        text: '关闭', onclick: () => { syncBarEl.hidden = true; }
      })
    ));
  }

  function renderLedgerSyncError(connection) {
    const message = connection?.last_error_message || '邮箱同步未成功，请在「数据与授权」中查看原因';
    clear(syncBarEl);
    syncBarEl.hidden = false;
    syncBarEl.append(h('div', { class: 'tn-ledger-sync-error' },
      h('span', { 'data-test': 'ledger-mail-sync-error', text: message }),
      h('button', {
        class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'ledger-mail-sync-open-settings',
        text: '去数据与授权查看', onclick: () => openSettingsTab('data')
      }),
      h('button', {
        class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', text: '关闭',
        onclick: () => { syncBarEl.hidden = true; }
      })
    ));
  }

  function restoreMailSyncButton(seq) {
    if (seq != null && seq !== mailSyncPollSeq) return;
    if (!mailSyncButton) return;
    mailSyncButton.disabled = false;
    mailSyncButton.textContent = '立即同步邮箱';
  }

  async function startLedgerMailSync() {
    if (!mailSyncButton || mailSyncButton.disabled) return;
    const seq = ++mailSyncPollSeq;
    mailSyncButton.disabled = true;
    mailSyncButton.textContent = '同步中…';
    try {
      const connection = (await api.get('/api/v1/me')).data.mail_connection;
      if (isStale(gen) || !mounted || seq !== mailSyncPollSeq) return;
      if (!connection || connection.status === 'disconnected') {
        syncBarEl.hidden = true;
        toast('请先在数据与授权中连接邮箱');
        restoreMailSyncButton(seq);
        openSettingsTab('data');
        return;
      }
      const clickedAt = Date.now();
      const payload = (await api.post(`/api/v1/mail-connections/${encodeURIComponent(connection.id)}/sync`, {})).data || {};
      if (isStale(gen) || !mounted || seq !== mailSyncPollSeq) return;
      const syncRunId = payload.sync_run_id || null;
      const queued = payload.queued === true;
      renderLedgerSyncSyncing({
        ...connection, status: 'syncing',
        sync_stats: {
          ...(connection.sync_stats || {}), sync_run_id: syncRunId, queued_resync: queued,
          phase: 'connecting', phase_label: '正在连接邮箱…', percent: null,
          applied: 0, pending: 0, ignored: 0
        }
      }, queued);
      toast(queued ? '同步进行中，已登记完成后自动补扫一次' : '同步已启动，正在扫描新邮件');
      pollLedgerMailSync(connection.id, { syncRunId, clickedAt, queued, seq });
    } catch (err) {
      if (isStale(gen) || !mounted || seq !== mailSyncPollSeq) return;
      renderLedgerSyncError({ last_error_message: err?.message || '邮箱同步失败' });
      toast(err?.message || '邮箱同步失败', 'err');
      restoreMailSyncButton(seq);
    }
  }

  function pollLedgerMailSync(connectionId, { syncRunId = null, clickedAt = Date.now(), queued = false, seq = mailSyncPollSeq } = {}) {
    let attempts = 0;
    let lastApplied = 0;
    let finished = false;
    const tick = async () => {
      if (finished || seq !== mailSyncPollSeq || isStale(gen) || !mounted || !main.isConnected) return;
      attempts += 1;
      try {
        const c = (await api.get(`/api/v1/mail-connections/${encodeURIComponent(connectionId)}`)).data;
        if (finished || seq !== mailSyncPollSeq || isStale(gen) || !mounted) return;
        const stats = syncStats(c);
        const stillQueued = (queued && stats.sync_run_id !== syncRunId) || stats.queued_resync === true;
        renderLedgerSyncSyncing(c, stillQueued);
        // 边同步边刷新台账：入账数增加就立刻 checkUpdates，不必等整轮结束。
        const applied = Number(stats.applied || 0);
        if (applied > lastApplied) {
          lastApplied = applied;
          checkUpdates().catch(() => { /* 同步中的增量刷新失败不打断进度条 */ });
        }
        const terminal = ['connected', 'degraded', 'reauth_required', 'disconnected'].includes(c.status);
        const finishedRecently = Boolean(stats.finished_at && Date.parse(stats.finished_at) >= clickedAt - 2000);
        let ended = false;
        if (terminal) {
          if (!syncRunId) ended = true;
          else if (stats.sync_run_id) ended = stats.sync_run_id === syncRunId;
          else ended = finishedRecently || attempts > 5;
        }
        if (ended) {
          finished = true;
          await checkUpdates().catch(() => {});
          await doLoad({ silent: true });
          if (seq !== mailSyncPollSeq || isStale(gen) || !mounted) return;
          if (c.status === 'connected') {
            renderLedgerSyncDone(c);
            const total = Number(stats.total || 0);
            const pending = Number(stats.pending || 0);
            toast(total
              ? `同步完成：自动入账 ${Number(stats.applied || 0)} 条 · 待确认 ${pending} 条`
              : '同步完成：暂无新邮件', 'ok');
          } else {
            renderLedgerSyncError(c);
            toast(c.status === 'reauth_required' ? '邮箱授权失效，请到「数据与授权」重新授权' : '邮箱同步未成功，请查看原因', 'err');
          }
          restoreMailSyncButton(seq);
          return;
        }
        if (attempts >= 180) {
          finished = true;
          renderLedgerSyncError({ last_error_message: '同步耗时超过 3 分钟，请稍后刷新或到「数据与授权」查看。' });
          restoreMailSyncButton(seq);
          return;
        }
        setTimeout(() => tick().catch(() => {}), 1000);
      } catch {
        if (finished || seq !== mailSyncPollSeq || isStale(gen) || !mounted) return;
        if (attempts >= 180) {
          finished = true;
          renderLedgerSyncError({ last_error_message: '无法查询同步结果，请稍后刷新或到「数据与授权」查看。' });
          restoreMailSyncButton(seq);
          return;
        }
        setTimeout(() => tick().catch(() => {}), 1000);
      }
    };
    setTimeout(() => tick().catch(() => {}), 300);
  }

  async function resumeLedgerMailSync() {
    try {
      const me = (await api.get('/api/v1/me')).data;
      if (isStale(gen) || !mounted) return;
      const c = me.mail_connection;
      if (!c || !['connecting', 'syncing'].includes(c.status)) return;
      const seq = ++mailSyncPollSeq;
      if (mailSyncButton) { mailSyncButton.disabled = true; mailSyncButton.textContent = '同步中…'; }
      const stats = c.sync_stats || {};
      renderLedgerSyncSyncing(c, stats.queued_resync === true);
      pollLedgerMailSync(c.id, {
        syncRunId: stats.sync_run_id || null, clickedAt: Date.now(), queued: stats.queued_resync === true, seq
      });
    } catch { /* 自动接管失败不影响台账首屏 */ }
  }

  /* ---------- 表格 ---------- */
  function renderTable() {
    clear(contentEl);
    if (state.loading && !state.items.length) {
      contentEl.append(skeletonTable());
      return;
    }
    if (state.error && !state.items.length) {
      contentEl.append(h('div', { class: 'tn-table-card' }, emptyState({
        title: '数据暂不可用',
        body: state.error,
        action: h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '重试', onclick: () => doLoad() })
      })));
      return;
    }
    if (!state.items.length) {
      contentEl.append(h('div', { class: 'tn-table-card' }, emptyForView()));
      return;
    }
    const card = h('div', { class: 'tn-table-card' });
    const scroll = h('div', { class: 'tn-table-scroll' });
    const table = h('table', { class: 'tn-table', 'data-test': 'ledger-table' });
    table.append(h('thead', {}, h('tr', {},
      h('th', { text: '公司' }), h('th', { text: '岗位' }), h('th', { text: '状态' }),
      h('th', { text: '已投天数' }), h('th', { text: '更新时间' })
    )));
    const tbody = h('tbody', {});
    const rows = state.view === 'applied' ? sortLedgerItems(state.items) : state.items;
    for (const item of rows) tbody.append(renderRow(item));
    table.append(tbody);
    scroll.append(table);
    card.append(scroll, renderFooter());
    contentEl.append(card);
  }

  function dayText(days) {
    if (days === null || days === undefined) return '—';
    if (days <= 0) return '今天';
    return `${days} 天`;
  }
  function dayTitle(item) {
    if (!item.days_since_applied_anchor) return '没有可用的投递/进展日期';
    const basis = item.days_since_applied_basis === 'stage_received_at'
      ? '进展收件日期' : item.days_since_applied_basis === 'created_at'
        ? '加入投递明细日期' : item.applied_at_precision === 'inferred_before'
          ? '邮件收件日期' : '投递日期';
    return `基准日期：${fmtDate(item.days_since_applied_anchor)}（${basis}）`;
  }
  function renderRow(item) {
    const tr = h('tr', { class: `tn-row-click${highlighted.has(item.id) ? ' tn-row-updated' : ''}`, 'data-test': 'ledger-row', 'data-app-id': item.id });
    tr.addEventListener('click', () => openDetailFor(item.id));
    const subParts = [['recruitment_batch','批次'],['location','城市']].map(([field,label]) => item[field] && item.field_confidence?.[field] !== 'low' ? item[field] : `${label}待补充`);
    const roundText = item.round_label || (item.interview_round ? `${item.interview_round} 面` : null);
    const fieldNode = (field, className = '') => {
      const missing = !item[field] || item.field_confidence?.[field] === 'low';
      const placeholder = field === 'job_title' ? '岗位名称待核对' : '待补充';
      return h('div', { class: className + (missing ? ' tn-muted' : ''), text: missing ? placeholder : item[field], title: missing ? '插件没把握，点开可补' : item[field] });
    };
    tr.append(
      h('td', {}, fieldNode('company_name', 'tn-company'),
        needsSupplement(item) ? h('button', {
          class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'supplement-app', 'data-supplement-app-id': item.id,
          text: '补充信息', onclick: (e) => { e.stopPropagation(); openDetailFor(item.id, true); }
        }) : null),
      h('td', {}, fieldNode('job_title'), subParts.length ? h('div', { class: 'tn-job-sub', text: subParts.join(' · ') }) : null),
      h('td', {}, h('div', { class: 'tn-status-stack' },
        statusEditor(item),
        (roundText || (item.due_for_review && state.view === 'applied'))
          ? h('div', { class: 'tn-status-meta' },
            roundText ? h('span', { class: 'tn-round', title: roundText, text: roundText }) : null,
            item.due_for_review && state.view === 'applied' ? h('span', { class: 'tn-flag tn-flag-due', text: '待回看' }) : null
          )
          : null
      )),
      h('td', {}, h('span', {
        class: `tn-days${item.due_for_review ? ' tn-days-late' : ''}`,
        title: dayTitle(item),
        text: dayText(item.days_since_applied)
      })),
      h('td', {}, h('span', { title: fmtDateTime(item.updated_at), text: fmtDate(item.updated_at) }))
    );
    return tr;
  }

  function needsSupplement(item) {
    const text = `${item.company_name || ''} ${item.job_title || ''}`;
    return !item.company_name || !item.job_title
      || /待补充|未知|系统判断|^面试$|^通知$|^提醒$|加分项或注意事项|批次待补充|城市待补充/i.test(text)
      || item.company_name === '面试' || item.job_title === '面试';
  }

  function statusEditor(item) {
    const dateRequired = new Set(['applied', 'assessment', 'interview', 'offer', 'rejected']);
    const select = h('select', { class: `tn-select tn-select-sm tn-status-edit tn-status-pill status-${item.status}`, 'data-test': 'ledger-status-edit', 'data-status-app-id': item.id });
    const setStatusClass = (status) => {
      for (const value of new Set([...STATUS_ORDER, item.status])) select.classList.remove(`status-${value}`);
      select.classList.add(`status-${status}`);
    };
    const options = state.view === 'viewed'
      ? ['pending', 'applied', 'assessment', 'interview', 'offer', 'rejected', 'closed']
      : ['applied', 'assessment', 'interview', 'offer', 'rejected', 'closed'];
    for (const value of options) select.append(h('option', { value, text: STATUS_LABELS[value] || value }));
    select.value = item.status;
    const dateInput = h('input', { class: 'tn-input tn-status-date', type: 'date', 'data-test': 'ledger-status-date' });
    const save = h('button', { class: 'tn-btn tn-btn-sm tn-btn-primary', type: 'button', text: '保存', 'data-test': 'ledger-status-save', hidden: true });
    const dateWrap = h('div', { class: 'tn-status-date-wrap', hidden: true }, dateInput, save);
    const wrap = h('div', { class: 'tn-status-editor' }, select, dateWrap);
    let saving = false;

    function reset() {
      select.value = item.status;
      setStatusClass(item.status);
      dateWrap.hidden = true;
      save.hidden = true;
      dateInput.value = '';
    }
    async function persist(target, appliedAt) {
      if (saving || target === item.status) { reset(); return; }
      if (dateRequired.has(target) && !item.applied_at && !appliedAt) {
        dateWrap.hidden = false; save.hidden = false; dateInput.focus();
        return;
      }
      saving = true; select.disabled = true; save.disabled = true;
      try {
        await api.post(`/api/v1/applications/${encodeURIComponent(item.id)}/status`, {
          status: target,
          expected_version: item.version,
          ...(appliedAt ? { applied_at: appliedAt, applied_at_precision: 'date' } : {})
        }, { idempotencyKey: idemKey('app-status-' + item.id) });
        if (state.view === 'viewed' && target !== 'pending' && target !== 'closed') {
          state.view = 'applied'; state.cursor = null; state.cursorStack = []; state.items = [];
          notifyView('applied');
          syncOnboardingVisibility();
        }
        await doLoad();
        toast('状态已更新', 'ok');
      } catch (err) {
        reset();
        if (err?.code === 'D12_NOT_FROZEN' || err?.code === 'APPLIED_AT_REQUIRED') {
          dateWrap.hidden = false; save.hidden = false; dateInput.focus();
          toast('请填写实际投递日期', 'err');
        } else {
          toast(err?.message || '状态保存失败，原状态已保留', 'err');
        }
        if (err?.status === 409) await doLoad({ silent: true });
      } finally {
        saving = false; select.disabled = false; save.disabled = false;
      }
    }
    select.addEventListener('click', (e) => e.stopPropagation());
    select.addEventListener('change', () => {
      const target = select.value;
      setStatusClass(target);
      if (dateRequired.has(target) && !item.applied_at) {
        dateWrap.hidden = false; save.hidden = false; dateInput.focus();
      } else {
        persist(target, null);
      }
    });
    dateWrap.addEventListener('click', (e) => e.stopPropagation());
    save.addEventListener('click', () => {
      const iso = dateInput.value ? new Date(dateInput.value + 'T12:00:00+08:00').toISOString() : null;
      if (!iso) { toast('请选择实际投递日期', 'err'); return; }
      persist(select.value, iso);
    });
    return wrap;
  }

  function renderFooter() {
    const f = h('div', { class: 'tn-table-footer' });
    const total = state.filtered_total ?? state.items.length;
    f.append(
      h('span', { 'data-test': 'filtered-total', text: `筛选结果 ${total} 条` }),
      h('span', { class: 'tn-spacer' }),
      h('button', {
        class: 'tn-btn tn-btn-sm', type: 'button', text: '上一页', disabled: !state.cursorStack.length,
        onclick: () => { if (!state.cursorStack.length) return; state.cursor = state.cursorStack.pop(); doLoad(); }
      }),
      h('span', { class: 'tn-faint', text: `每页 ${PAGE_SIZE} 条` }),
      h('button', {
        class: 'tn-btn tn-btn-sm', type: 'button', text: '下一页', disabled: !state.page.has_more, 'data-test': 'page-next',
        onclick: () => {
          if (!state.page.has_more) return;
          state.cursorStack.push(state.cursor);
          state.cursor = state.page.next_cursor;
          doLoad();
        }
      }),
      h('button', {
        class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', text: '刷新', 'data-test': 'refresh',
        onclick: () => doLoad({ silent: true })
      })
    );
    return f;
  }

  function skeletonTable() {
    const card = h('div', { class: 'tn-table-card' });
    const table = h('table', { class: 'tn-table' });
    const tbody = h('tbody', {});
    for (let i = 0; i < 6; i += 1) {
      tbody.append(h('tr', { class: 'tn-skeleton-row' },
        ...Array.from({ length: 5 }, () => h('td', {}, h('div', { class: 'tn-skeleton', style: { width: `${60 + Math.random() * 120}px` } })))
      ));
    }
    table.append(tbody);
    card.append(table);
    return card;
  }

  function emptyForView() {
    if (state.q || state.status || state.source || state.due) {
      return emptyState({
        title: '没有符合筛选的记录',
        body: '当前筛选条件下没有结果；这并不代表你尚未投递。',
        action: h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '清除筛选', onclick: () => { resetFilters(); doLoad(); } })
      });
    }
    if (state.view === 'viewed') {
      return emptyState({
        title: '还没有「看过没投」的线索',
        body: '插件只在页面可见累计 ≥3 秒后才记为浏览线索；3 秒浏览不会计入投递，也不会出现在「投递明细」。'
      });
    }
    if (state.view === 'archived') {
      return emptyState({
        title: '没有已归档记录',
        body: '归档不等于拒绝；归档后「累计投递」可能不变。你可以在详情里恢复归档。'
      });
    }
    return emptyState({
      title: '还没有投递记录',
      body: '安装浏览器插件后，浏览与投递会被自动记录；也可以授权招聘邮箱辅助更新。',
      action: h('div', { class: 'tn-action-row', style: { justifyContent: 'center' } },
        h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '查看安装与授权', onclick: () => openSettingsTab('data') }),
        h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '手动补录（次要）', onclick: () => openManual({ onCreated: () => resetAndLoad(), onOpenReviews: () => switchView('reviews') }) })
      )
    });
  }

  function emptyState({ title, body, action }) {
    return h('div', { class: 'tn-empty' }, h('h3', { text: title }), body ? h('p', { text: body }) : null, action || null);
  }

  /* ---------- 数据请求 ---------- */
  async function doLoad({ silent = false } = {}) {
    const seq = ++reqSeq;
    const myGen = gen;
    state.loading = true;
    if (!silent) { renderStats(); }
    /* 复核视图复用 contentEl：这里的空 items 只代表台账数据被清空，不能销毁复核视图。
       refreshChrome 对 reviews 提前返回，一旦清空就没有任何代码会重建它。 */
    if (!state.items.length && state.view !== 'reviews') renderTable();
    const params = new URLSearchParams();
    params.set('view', state.view === 'reviews' ? 'applied' : state.view);
    params.set('limit', String(PAGE_SIZE));
    if (state.cursor) params.set('cursor', state.cursor);
    if (state.q) params.set('q', state.q);
    if (state.status) params.set('status', state.status);
    if (state.source) params.set('source', state.source);
    if (state.due) params.set('due_for_review', 'true');
    try {
      const res = await api.get(`/api/v1/ledger?${params.toString()}`, { timeoutMs: 15000 });
      if (seq !== reqSeq || isStale(myGen) || !mounted) return;
      const data = res.data;
      state.items = data.items;
      state.stats = data.stats;
      state.counts = data.counts;
      window.dispatchEvent(new CustomEvent('tounar:counts', { detail: data.counts || {} }));
      state.filtered_total = data.filtered_total;
      state.page = data.page;
      state.freshness = data.freshness;
      state.as_of = data.as_of;
      state.data_revision = data.data_revision;
      state.error = null;
      state.lastLoadedAt = new Date();
    } catch (err) {
      if (seq !== reqSeq || isStale(myGen) || !mounted) return;
      state.error = errorText(err);
    } finally {
      if (seq === reqSeq && myGen === App.gen && mounted) {
        state.loading = false;
        refreshChrome();
      }
    }
  }

  function refreshChrome() {
    renderStats();
    renderBanner();
    if (state.view === 'reviews') return;
    renderTable();
    renderFreshness();
  }

  function renderBanner() {
    clear(bannerEl);
    if (updateMessage) bannerEl.append(h('div', { class: 'tn-banner info', 'data-test': 'mail-update-banner', text: updateMessage }));
    if (state.error) {
      if (state.items.length && state.view !== 'reviews') {
        const when = state.lastLoadedAt ? `截至 ${fmtDateTime(state.lastLoadedAt.toISOString())} 的数据` : '上一次成功加载的数据';
        bannerEl.append(h('div', { class: 'tn-banner warn', 'data-test': 'stale-banner' },
          h('div', { class: 'tn-banner-body' },
            h('div', { text: `显示${when}；刷新失败：${state.error}` }),
            h('div', { class: 'tn-small', text: '页面不会把失败转成 0，也不会塞入演示数据。' })
          ),
          h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '重试', onclick: () => doLoad() })
        ));
      }
    }
    const f = state.freshness;
    if (f && (f.mail_status === 'reauth_required' || f.mail_status === 'degraded')) {
      bannerEl.append(h('div', { class: 'tn-banner warn', 'data-test': 'mail-banner' },
        h('div', { class: 'tn-banner-body', text: f.mail_status === 'reauth_required'
          ? '招聘邮箱授权已失效，台账可能没有新邮件更新；请到「数据与授权」重新授权。'
          : '招聘邮箱同步暂受阻；最近成功同步时间见页脚。' }),
        h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '去处理', onclick: () => openSettingsTab('data') })
      ));
    }
  }

  function renderFreshness() {
    clear(freshnessEl);
    const f = state.freshness || {};
    freshnessEl.append(
      h('div', { 'data-test': 'freshness', text: `数据截至 ${fmtDateTime(state.as_of)}（台账修订 r${state.data_revision ?? '—'}）` }),
      h('div', { text: `官网状态仅在你访问时采集 · 邮箱最近成功同步：${f.mail_last_success_at ? fmtDateTime(f.mail_last_success_at) : '无记录'} · 插件最近采集：${f.plugin_last_received_at ? fmtDateTime(f.plugin_last_received_at) : '无记录'}。插件写入到页面显示可能有延迟。` })
    );
  }

  /* ---------- 交互 ---------- */
  function notifyView(id) {
    const url = new URL(location.href);
    if (id === 'reviews') {
      url.searchParams.set('panel', 'reviews'); url.searchParams.delete('view');
    } else if (id === 'applied') {
      url.searchParams.delete('panel'); url.searchParams.delete('view');
    } else {
      url.searchParams.set('panel', 'ledger'); url.searchParams.set('view', id);
    }
    url.searchParams.delete('app'); url.searchParams.delete('apps');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
    window.dispatchEvent(new CustomEvent('tounar:view', { detail: { view: id } }));
  }

  function switchView(id) {
    if (state.view === id) return;
    state.view = id;
    state.cursor = null;
    state.cursorStack = [];
    state.items = [];
    state.error = null;
    notifyView(id);
    syncOnboardingVisibility();
    if (id === 'reviews') {
      renderBanner();
      clear(contentEl);
      renderReviews(contentEl, {
        gen,
        onChanged: () => { state.items = []; doLoad({ silent: true }); }
      });
      return;
    }
    doLoad();
  }

  function resetFilters() {
    state.q = ''; state.status = ''; state.source = ''; state.due = false;
    searchInput.value = ''; statusSelect.value = ''; sourceSelect.value = ''; dueCheck.checked = false;
    updateClearBtn();
  }

  function resetAndLoad() {
    state.cursor = null; state.cursorStack = []; state.items = [];
    doLoad();
  }

  function updateClearBtn() {
    const any = !!(state.q || state.status || state.source || state.due);
    clearBtn.hidden = !any;
  }

  function openDetailFor(id, autoCorrect = false) {
    openDetail(id, { gen, onChanged: () => doLoad({ silent: true }), autoCorrect });
  }

  function openSettingsTab(tab) {
    openSettings({ tab, onChanged: () => doLoad({ silent: true }) });
  }

  const debouncedSearch = debounce(() => {
    state.q = searchInput.value.trim();
    state.cursor = null; state.cursorStack = [];
    updateClearBtn();
    doLoad();
  }, 300);

  searchInput.addEventListener('input', debouncedSearch);
  statusSelect.addEventListener('change', () => { state.status = statusSelect.value; state.cursor = null; state.cursorStack = []; updateClearBtn(); doLoad(); });
  sourceSelect.addEventListener('change', () => { state.source = sourceSelect.value; state.cursor = null; state.cursorStack = []; updateClearBtn(); doLoad(); });
  dueCheck.addEventListener('change', () => { state.due = dueCheck.checked; state.cursor = null; state.cursorStack = []; updateClearBtn(); doLoad(); });
  clearBtn.addEventListener('click', () => { resetFilters(); resetAndLoad(); });

  async function checkUpdates() {
    if (checkingUpdates || isStale(gen) || !main.isConnected || document.visibilityState !== 'visible') return;
    checkingUpdates = true;
    try {
      const result = (await api.get('/api/v1/ledger-updates?since=' + encodeURIComponent(state.as_of || new Date().toISOString()))).data;
      if (isStale(gen) || !main.isConnected) return;
      if (String(result.data_revision) !== String(state.data_revision)) {
        highlighted = new Set(result.mail_updates);
        updateMessage = highlighted.size ? `刚刚根据邮件更新了 ${highlighted.size} 条记录` : '';
        await doLoad({ silent: true });
      }
    } catch (err) { if (!isStale(gen)) { state.error = err.message || '检查新进展失败'; renderBanner(); } }
    finally { checkingUpdates = false; }
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible' && mounted) checkUpdates();
  };
  const onMailSynced = () => {
    if (!mounted) return;
    doLoad({ silent: true }).catch(() => { /* 台账刷新失败不覆盖邮件同步结果 */ });
  };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onVisible);
  window.addEventListener('tounar:mail-synced', onMailSynced);
  const updatesTimer = setInterval(() => {
    if (isStale(gen) || !main.isConnected) {
      mounted = false;
      clearInterval(updatesTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('tounar:mail-synced', onMailSynced);
      disposeOnboarding?.();
      disposeOnboarding = null;
    } else checkUpdates();
  }, 2000);

  /* ---------- 首次加载 ---------- */
  buildToolbar();
  renderStats();
  await doLoad();
  void resumeLedgerMailSync();
  if ((state.view === 'reviews' || panel === 'reviews') && !isStale(gen)) {
    state.view = 'reviews';
    syncOnboardingVisibility();
    renderBanner();
    clear(contentEl);
    renderReviews(contentEl, {
      gen,
      onChanged: () => { state.items = []; doLoad({ silent: true }); }
    });
  }
  if (applicationId && !isStale(gen)) openDetailFor(applicationId);
  if (panel === 'settings' && mounted) openSettingsTab('reminder');
}
