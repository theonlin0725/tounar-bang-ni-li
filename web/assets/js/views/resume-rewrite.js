/* 简历改写：素材库 + 30秒闪问 + 岗位配置 → A4 审阅 → 新版本 + Word。 */
import { api, errorText } from '../api.js';
import { isStale } from '../app.js?v=20261125-1';
import { h, clear, toast, fmtDateTime, openModal, idemKey } from '../util.js';
import { openJobPicker } from './job-picker.js?v=20261125-1';
import { hasResumeDescriptionChange } from './resume-diff.js';

const MAX_RESUME_BYTES = 5 * 1024 * 1024;
const EXPERIENCE_SECTIONS = ['实习经历', '项目经历', '工作经历', '校园经历', '研究经历', '科研经历', '实践经历', '相关经历'];
const PREVIEW_DATE_RE = /(?:\s+|(?<=[\p{Script=Han}A-Za-z)）]))((?:(?:\d{1,2}\/20\d{2}|20\d{2}[./-]\d{1,2}(?:[./-]\d{1,2})?|20\d{2}年\d{1,2}月(?:\d{1,2}日)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2})(?:\s*[-–—至~]\s*(?:\d{1,2}\/20\d{2}|20\d{2}[./-]\d{1,2}(?:[./-]\d{1,2})?|20\d{2}年\d{1,2}月(?:\d{1,2}日)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+20\d{2}|[\d./-]+|至今|今|Present))?|20\d{2}\s*[-–—至~]\s*(?:20\d{2}|至今|今|Present))(?:\s+[\p{Script=Han}A-Za-z]{2,8})?)$/iu;

const FACT_CATEGORY_LABELS = {
  project: '项目细节',
  experience: '工作/实习',
  metric: '量化指标',
  skill: '技能工具',
  highlight: '个人亮点'
};
const MATCH_TIER_LABELS = {
  low: '跨领域可迁移桥接',
  medium: '视角重构',
  high: '精准深化'
};

function resumeFormatLabel(format) {
  return { pdf: 'PDF', docx: 'Word', image: '图片', text: '文本', rewritten_text: '改写版' }[format] || format || '';
}
function splitDescription(value) {
  const str = String(value || '');
  const bulletMatch = str.match(/^(?:[·•●▪◦]|[-*]\s|\d+[.)、]\s|[①②③④⑤⑥⑦⑧⑨⑩])\s*/);
  const start = bulletMatch ? bulletMatch[0].length : 0;
  const labelMatch = str.slice(start).match(/^([\p{L}\p{N}][\p{L}\p{N}\s/&+·（）()_-]{0,23})([：:]\s*)/u);
  const bulletMarker = str.slice(0, start);
  const labelText = labelMatch ? labelMatch[1].trim() : '';
  const body = labelMatch ? str.slice(start + labelMatch[0].length) : str.slice(start);
  return { bulletMarker, labelText, body };
}
function base64FromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || '');
      resolve(value.slice(value.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

export async function openFactBankModal({ initialItems = null, onChange = null } = {}) {
  let items = Array.isArray(initialItems) ? [...initialItems] : [];
  let loading = !Array.isArray(initialItems);
  let saving = false;
  let editingId = null;
  let closed = false;

  const titleInput = h('input', { class: 'tn-input', placeholder: '素材标题（如：用户分层指标看板项目）', 'data-test': 'fact-bank-title' });
  const categorySelect = h('select', { class: 'tn-select', 'data-test': 'fact-bank-category' },
    ...Object.entries(FACT_CATEGORY_LABELS).map(([val, label]) => h('option', { value: val, text: label })));
  const orgInput = h('input', { class: 'tn-input', placeholder: '关联公司 / 项目名称（选填）', 'data-test': 'fact-bank-org' });
  const contentInput = h('textarea', { class: 'tn-input', rows: '3', placeholder: '填写真实做过的项目细节、数据规模、工具方法或难点攻克（4–2000 字）', 'data-test': 'fact-bank-content' });
  const cancelEditBtn = h('button', {
    class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', text: '取消编辑', hidden: true,
    onclick: () => resetForm()
  });
  const saveBtn = h('button', {
    class: 'tn-btn tn-btn-primary tn-btn-sm', type: 'button', 'data-test': 'fact-bank-save', text: '新增素材',
    onclick: () => submitForm()
  });
  const listWrap = h('div', { class: 'tn-fact-bank-list', 'data-test': 'fact-bank-list' });
  const bodyWrap = h('div', { class: 'tn-fact-bank-modal-body' },
    h('div', { class: 'tn-fact-bank-form' },
      h('div', { class: 'tn-fact-bank-form-row' }, titleInput, categorySelect, orgInput),
      contentInput,
      h('div', { class: 'tn-action-row' }, cancelEditBtn, saveBtn)),
    listWrap);

  function resetForm() {
    editingId = null;
    titleInput.value = '';
    categorySelect.value = 'project';
    orgInput.value = '';
    contentInput.value = '';
    cancelEditBtn.hidden = true;
    saveBtn.textContent = '新增素材';
  }

  function renderList() {
    clear(listWrap);
    if (loading) {
      listWrap.append(h('div', { class: 'tn-small tn-muted', text: '正在加载个人项目素材库…' }));
      return;
    }
    if (!items.length) {
      listWrap.append(h('div', { class: 'tn-small tn-muted', text: '还没有沉淀素材；可在此手动添加，或在「AI 闪问深改」中自动沉淀。' }));
      return;
    }
    for (const item of items) {
      const sourceText = item.source === 'flash_qa' ? '闪问沉淀' : '手动录入';
      const catText = FACT_CATEGORY_LABELS[item.category] || '项目细节';
      listWrap.append(h('div', { class: 'tn-fact-bank-item', 'data-test': 'fact-bank-item', 'data-fact-id': item.id },
        h('div', { class: 'tn-fact-bank-item-head' },
          h('strong', { text: item.title }),
          h('span', { class: 'tn-state-pill', text: catText }),
          h('span', { class: `tn-state-pill ${item.source === 'flash_qa' ? 'state-ok' : ''}`, text: sourceText }),
          item.related_organization ? h('span', { class: 'tn-tiny tn-muted', text: item.related_organization }) : null),
        h('p', { class: 'tn-small tn-fact-bank-content', text: item.content }),
        h('div', { class: 'tn-fact-bank-item-foot' },
          h('span', { class: 'tn-tiny tn-faint', text: fmtDateTime(item.updated_at || item.created_at) }),
          h('div', { class: 'tn-action-row' },
            h('button', {
              class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'fact-bank-edit', text: '编辑',
              onclick: () => {
                editingId = item.id;
                titleInput.value = item.title || '';
                categorySelect.value = item.category || 'project';
                orgInput.value = item.related_organization || '';
                contentInput.value = item.content || '';
                cancelEditBtn.hidden = false;
                saveBtn.textContent = '保存修改';
                titleInput.focus();
              }
            }),
            h('button', {
              class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', 'data-test': 'fact-bank-delete', text: '删除',
              onclick: async () => {
                try {
                  await api.delete(`/api/v1/career-ai/fact-bank/${encodeURIComponent(item.id)}`);
                  if (closed) return;
                  items = items.filter((it) => it.id !== item.id);
                  if (editingId === item.id) resetForm();
                  renderList();
                  onChange?.(items);
                  toast('已删除素材', 'ok');
                } catch (err) {
                  toast('删除失败：' + errorText(err), 'err');
                }
              }
            })))));
    }
  }

  async function submitForm() {
    if (saving) return;
    const title = titleInput.value.trim();
    const content = contentInput.value.trim();
    if (!title || title.length > 120) { toast('素材标题需在 1–120 字之间', 'err'); return; }
    if (content.length < 4 || content.length > 2000) { toast('素材内容需在 4–2000 字之间', 'err'); return; }
    saving = true;
    saveBtn.disabled = true;
    try {
      const payload = {
        title,
        category: categorySelect.value,
        related_organization: orgInput.value.trim() || null,
        content
      };
      if (editingId) {
        const res = await api.patch(`/api/v1/career-ai/fact-bank/${encodeURIComponent(editingId)}`, payload);
        if (closed) return;
        items = items.map((it) => (it.id === editingId ? res.data : it));
        toast('素材已更新', 'ok');
      } else {
        const res = await api.post('/api/v1/career-ai/fact-bank', payload);
        if (closed) return;
        items = [res.data, ...items];
        toast('已保存到个人项目素材库', 'ok');
      }
      resetForm();
      renderList();
      onChange?.(items);
    } catch (err) {
      toast('保存失败：' + errorText(err), 'err');
    } finally {
      saving = false;
      saveBtn.disabled = false;
    }
  }

  const handle = openModal({
    title: '个人项目素材库',
    subtitle: '沉淀你在简历之外做过的真实项目、量化规模与技能细节；每次改写会自动带入上下文，避免重复提问。',
    testid: 'fact-bank-modal',
    body: bodyWrap,
    onClose: () => { closed = true; },
    footer: h('div', { class: 'tn-action-row' }, h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '完成', onclick: () => handle.close() }))
  });

  renderList();
  try {
    const res = await api.get('/api/v1/career-ai/fact-bank?limit=100');
    if (!closed) {
      items = res.data || [];
      loading = false;
      renderList();
      onChange?.(items);
    }
  } catch (err) {
    if (!closed) {
      loading = false;
      clear(listWrap);
      listWrap.append(h('div', { class: 'tn-inline-msg err', text: '加载失败：' + errorText(err) }));
    }
  }
}

export async function renderResumeRewrite(container, { gen, applicationId = null, draftId = null } = {}) {
  const root = h('div', { class: 'tn-rewrite-workbench', 'data-test': 'resume-rewrite-view' });
  container.append(root);
  const active = () => !isStale(gen) && root.isConnected;
  let resumes = [];
  let selectedResume = null;
  let selectedApp = null;
  let profile = null;
  let requirements = '';
  let intensity = 'deep';
  let draft = null;
  let busy = false;
  let flashLoading = false;
  let flashSession = null;
  let flashAnswersMap = {};
  let flashSaveToBank = true;
  let factBankItems = [];
  let saveTimer = null;
  let saveInFlight = Promise.resolve();
  let pollTimer = null;
  let historyItems = [];
  let historyStatus = 'all';
  let historyLoading = false;
  let historyError = '';

  function tabs() {
    return h('div', { class: 'tn-career-subtabs', 'data-test': 'resume-subtabs' },
      h('a', { href: '/?panel=career&section=resume', class: 'tn-career-subtab', text: '我的简历' }),
      h('a', { href: '/?panel=career&section=rewrite', class: 'tn-career-subtab active', text: '简历改写' })
    );
  }
  async function loadHistory({ status = historyStatus } = {}) {
    historyStatus = status;
    historyLoading = true;
    historyError = '';
    if (!draft) renderConfig({ skipHistoryFetch: true });
    try {
      const response = await api.get(`/api/v1/resumes/rewrite/drafts?limit=20&status=${encodeURIComponent(status)}`);
      if (!active()) return;
      historyItems = response.data || [];
    } catch (err) {
      if (!active()) return;
      historyError = errorText(err);
    } finally {
      historyLoading = false;
      if (active() && !draft) renderConfig({ skipHistoryFetch: true });
    }
  }
  async function openHistoryDraft(id) {
    try {
      const response = await api.get(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`);
      if (!active()) return;
      draft = response.data;
      const url = new URL(location.href); url.searchParams.set('draft', draft.id); history.replaceState({}, '', url);
      if (draft.status === 'confirmed' || (draft.status === 'ready' && Number(draft.progress_percent ?? 100) >= 100 && draft.blocks?.length)) {
        renderDraft();
      } else {
        renderProgress();
        pollDraft();
      }
    } catch (err) {
      toast('读取改写记录失败：' + errorText(err), 'err');
    }
  }
  async function deleteHistoryDraft(id) {
    try {
      await api.delete(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`);
      if (!active()) return;
      historyItems = historyItems.filter((item) => item.id !== id);
      toast('已删除改写草稿', 'ok');
      renderConfig({ skipHistoryFetch: true });
    } catch (err) {
      toast('删除失败：' + errorText(err), 'err');
    }
  }
  function historyStatusBadge(item) {
    if (item.status === 'confirmed') return h('span', { class: 'tn-state-pill state-ok', text: '已定稿' });
    if (item.status === 'failed') return h('span', { class: 'tn-state-pill state-err', text: '生成失败' });
    if (Number(item.progress_percent ?? 100) < 100) return h('span', { class: 'tn-state-pill state-warn', text: '生成中' });
    return h('span', { class: 'tn-state-pill state-warn', text: '草稿待确认' });
  }
  function renderHistoryBlock() {
    const filterTabs = [
      ['all', '全部'],
      ['ready', '草稿待确认'],
      ['confirmed', '已定稿']
    ];
    const head = h('div', { class: 'tn-rewrite-history-head' },
      h('h3', { text: '改写历史记录' }),
      h('div', { class: 'tn-rewrite-history-tabs' },
        ...filterTabs.map(([key, label]) => h('button', {
          class: `tn-btn tn-btn-sm${historyStatus === key ? ' tn-btn-primary' : ''}`,
          type: 'button',
          'data-test': `rewrite-history-filter-${key}`,
          text: label,
          onclick: () => loadHistory({ status: key })
        }))));
    let body;
    if (historyLoading && !historyItems.length) {
      body = h('div', { class: 'tn-small tn-muted', text: '正在加载改写历史…' });
    } else if (historyError) {
      body = h('div', { class: 'tn-inline-msg err', text: '加载改写历史失败：' + historyError });
    } else if (!historyItems.length) {
      body = h('div', { class: 'tn-small tn-muted', text: '暂无改写历史记录；发起改写后会自动保存到这里。' });
    } else {
      body = h('div', { class: 'tn-rewrite-history-list' }, ...historyItems.map((item) => {
        const running = item.status === 'ready' && Number(item.progress_percent ?? 100) < 100;
        const jobTitle = item.application ? `${item.application.company_name || ''} · ${item.application.job_title || ''}` : '关联岗位已删除';
        const resumeName = item.source_resume?.filename || '原简历已删除';
        const actions = h('div', { class: 'tn-rewrite-history-actions' });
        if (item.status === 'ready' || item.status === 'confirmed') {
          actions.append(h('button', {
            class: 'tn-btn tn-btn-sm',
            type: 'button',
            'data-test': 'rewrite-history-open',
            text: item.status === 'confirmed' ? '查看改写' : (running ? '查看进度' : '继续审阅'),
            onclick: () => openHistoryDraft(item.id)
          }));
        }
        if (item.status === 'confirmed' && item.download_url) {
          actions.append(h('a', {
            class: 'tn-btn tn-btn-sm tn-btn-ghost',
            'data-test': 'rewrite-history-download',
            href: item.download_url,
            text: '下载 Word'
          }));
        }
        if (item.status === 'failed') {
          actions.append(h('button', {
            class: 'tn-btn tn-btn-sm tn-btn-primary',
            type: 'button',
            'data-test': 'rewrite-history-retry',
            text: '重新生成',
            onclick: async () => {
              if (item.source_resume?.id) {
                selectedResume = resumes.find((r) => r.id === item.source_resume.id) || selectedResume;
              }
              if (item.application?.id) {
                try { selectedApp = (await api.get(`/api/v1/applications/${encodeURIComponent(item.application.id)}`)).data; } catch { /* ignore */ }
              }
              if (selectedResume && selectedApp) startRewrite();
              else renderConfig({ skipHistoryFetch: true });
            }
          }));
        }
        if (!running && (item.status === 'ready' || item.status === 'failed')) {
          actions.append(h('button', {
            class: 'tn-btn tn-btn-sm tn-btn-ghost',
            type: 'button',
            'data-test': 'rewrite-history-delete',
            text: '删除',
            onclick: () => deleteHistoryDraft(item.id)
          }));
        }
        return h('div', { class: 'tn-rewrite-history-row', 'data-test': 'rewrite-history-item', 'data-draft-id': item.id },
          h('div', { class: 'tn-rewrite-history-main' },
            h('div', { class: 'tn-rewrite-history-title' },
              h('strong', { text: jobTitle }),
              historyStatusBadge(item)),
            h('div', { class: 'tn-small tn-muted', text: `原简历：${resumeName} · 改动 ${item.optimized_count || 0} 条 · ${fmtDateTime(item.updated_at || item.created_at)}` }),
            item.proposed_name ? h('div', { class: 'tn-tiny tn-faint', text: `目标版本名：${item.proposed_name}` }) : null),
          actions);
      }));
    }
    return h('section', { class: 'tn-rewrite-history', 'data-test': 'rewrite-history' }, head, body);
  }

  function renderFlashCard() {
    if (!flashSession) return null;
    const before = flashSession.before_coverage || { percent: 0, missing: [] };
    const tierLabel = MATCH_TIER_LABELS[flashSession.match_tier] || '精准深化';
    const saveCheckbox = h('input', {
      type: 'checkbox',
      'data-test': 'flash-save-to-bank',
      checked: flashSaveToBank
    });
    saveCheckbox.addEventListener('change', () => { flashSaveToBank = saveCheckbox.checked; });

    const qNodes = (flashSession.questions || []).map((q, idx) => {
      const input = h('textarea', {
        class: 'tn-input',
        rows: '2',
        'data-test': 'flash-answer-input',
        'data-question-id': q.id,
        placeholder: q.hint || '填写真实细节（留空则不写入）'
      });
      input.value = flashAnswersMap[q.id] || '';
      input.addEventListener('input', () => { flashAnswersMap[q.id] = input.value; });

      const quickRow = Array.isArray(q.quick_options) && q.quick_options.length
        ? h('div', { class: 'tn-flash-quick-opts' },
            ...q.quick_options.map((opt) => h('button', {
              type: 'button',
              class: 'tn-flash-quick-opt',
              text: opt,
              onclick: () => {
                const cur = input.value.trim();
                input.value = cur ? (cur.includes(opt) ? cur : `${cur}；${opt}`) : opt;
                flashAnswersMap[q.id] = input.value;
              }
            })))
        : null;

      return h('div', { class: 'tn-flash-question-item', 'data-test': 'flash-question-item' },
        h('div', { class: 'tn-flash-question-head' },
          h('strong', { text: `${idx + 1}. ${q.question}` }),
          q.related_organization ? h('span', { class: 'tn-state-pill', text: q.related_organization }) : null),
        q.hint ? h('div', { class: 'tn-tiny tn-muted', text: q.hint }) : null,
        quickRow,
        input);
    });

    return h('section', { class: 'tn-rewrite-flash-card', 'data-test': 'rewrite-flash-card' },
      h('div', { class: 'tn-rewrite-flash-head' },
        h('div', {},
          h('strong', { text: '30 秒 HR 闪问 · 挖掘简历外的真实亮点' }),
          h('div', { class: 'tn-small tn-muted', text: `改前关键词覆盖率 ${before.percent}% · ${tierLabel}` })),
        h('button', {
          class: 'tn-btn tn-btn-sm tn-btn-ghost', type: 'button', text: '收起',
          onclick: () => { flashSession = null; renderConfig({ skipHistoryFetch: true }); }
        })),
      before.missing?.length
        ? h('div', { class: 'tn-flash-missing-row' },
            h('span', { class: 'tn-tiny tn-muted', text: '改前缺失 JD 关键词：' }),
            ...before.missing.slice(0, 8).map((kw) => h('span', { class: 'tn-ats-chip is-missing', text: kw })))
        : null,
      h('div', { class: 'tn-flash-questions-list' }, ...qNodes),
      h('div', { class: 'tn-rewrite-flash-foot' },
        h('label', { class: 'tn-small tn-flash-save-label' },
          saveCheckbox,
          ' 将本次补充的真实细节沉淀到个人项目素材库（后续改写自动复用）'),
        h('div', { class: 'tn-action-row' },
          h('button', {
            class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'flash-skip', text: '跳过闪问，直接改写', disabled: busy,
            onclick: () => { flashSession = null; startRewrite(); }
          }),
          h('button', {
            class: 'tn-btn tn-btn-primary tn-btn-sm', type: 'button', 'data-test': 'flash-submit', text: busy ? '正在启动…' : '带入细节开始改写', disabled: busy,
            onclick: () => {
              const answers = (flashSession.questions || []).map((q) => ({
                question_id: q.id,
                question: q.question,
                category: q.category || 'project',
                related_organization: q.related_organization || null,
                answer: (flashAnswersMap[q.id] || '').trim()
              })).filter((a) => a.answer);
              flashSession = null;
              startRewrite({ flashAnswers: answers, saveAnswersToBank: flashSaveToBank });
            }
          }))));
  }

  async function openFlashQuestions() {
    if (flashLoading || busy) return;
    flashLoading = true;
    renderConfig({ skipHistoryFetch: true });
    try {
      const res = await api.post('/api/v1/resumes/rewrite/flash-questions', {
        resume_id: selectedResume.id,
        application_id: selectedApp.id,
        requirements
      }, { timeoutMs: 90000 });
      if (!active()) return;
      flashSession = res.data;
      flashAnswersMap = {};
      renderConfig({ skipHistoryFetch: true });
    } catch (err) {
      toast('生成闪问失败：' + errorText(err), 'err');
    } finally {
      flashLoading = false;
      if (active() && !draft) renderConfig({ skipHistoryFetch: true });
    }
  }

  function renderConfig({ skipHistoryFetch = false } = {}) {
    clear(root);
    root.append(tabs(), h('div', { class: 'tn-ai-section-head' },
      h('div', {}, h('h2', { text: '简历定向改写' }),
        h('p', { class: 'tn-small tn-muted', text: '选目标岗位和原简历，按 JD 做可核验的逐段改写；确认后生成新版本和 Word。' }))));
    const cards = h('div', { class: 'tn-rewrite-config-grid' });
    const jobCard = h('section', { class: 'tn-rewrite-config-card', 'data-test': 'rewrite-job-card' },
      h('div', { class: 'tn-rewrite-card-label', text: '目标岗位' }),
      selectedApp ? h('strong', { text: `${selectedApp.company_name || ''} · ${selectedApp.job_title || ''}` }) : h('strong', { text: '还没有选择岗位' }),
      h('div', { class: 'tn-small tn-muted', text: selectedApp ? [selectedApp.location, selectedApp.recruitment_batch].filter(Boolean).join(' · ') : '从投递明细或看过没投中选一个岗位' }),
      h('button', { class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'rewrite-job-change', text: selectedApp ? '更换岗位' : '选择岗位',
        onclick: () => openJobPicker({ selectedId: selectedApp?.id || null, onSelect: async (app) => {
          selectedApp = app ? (await api.get(`/api/v1/applications/${encodeURIComponent(app.id)}`)).data : null;
          flashSession = null;
          renderConfig({ skipHistoryFetch: true });
        } }) }));
    const resumeCard = h('section', { class: 'tn-rewrite-config-card', 'data-test': 'rewrite-resume-card' },
      h('div', { class: 'tn-rewrite-card-label', text: '简历版本' }),
      selectedResume ? h('strong', { text: selectedResume.filename }) : h('strong', { text: '还没有选择简历' }),
      h('div', { class: 'tn-small tn-muted', text: selectedResume
        ? [
            `${selectedResume.text_chars || 0} 字`,
            resumeFormatLabel(selectedResume.layout_meta?.format),
            selectedResume.status || 'parsed',
            selectedResume.updated_at ? fmtDateTime(selectedResume.updated_at) : ''
          ].filter(Boolean).join(' · ')
        : '单个版本将作为新版本保存，原文件不覆盖' }),
      h('button', { class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'rewrite-resume-change', text: '更换简历', onclick: openResumePicker }));
    const profileCard = h('section', { class: 'tn-rewrite-config-card', 'data-test': 'rewrite-profile-card' },
      h('div', { class: 'tn-rewrite-card-label', text: '求职画像' }),
      h('strong', { text: profile?.status === 'confirmed' ? (profile.summary_text || '已确认画像') : '未建立画像' }),
      h('div', { class: 'tn-small tn-muted', text: profile?.status === 'confirmed' ? '匹配与改写会参考画像中的地点、薪资和方向偏好。' : '建立画像后，改写会更贴合你的真实偏好。' }),
      h('a', {
        class: 'tn-btn tn-btn-sm tn-btn-ghost', href: '/?panel=assistant&onboarding=profile', 'data-test': 'rewrite-profile-ai',
        text: profile?.status === 'confirmed' ? '用 AI 助手更新' : '去 AI 助手建立',
        onclick: (event) => {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent('tounar:open-assistant', { detail: { onboarding: 'profile' } }));
        }
      }));
    const jd = selectedApp ? String(selectedApp.jd_text || selectedApp.jd_summary || '').trim() : '';
    const jdCard = h('section', { class: 'tn-rewrite-config-card', 'data-test': 'rewrite-jd-card' },
      h('div', { class: 'tn-rewrite-card-label', text: 'JD 信息' }),
      h('strong', { text: jd.length >= 20 ? '已加载目标岗位 JD' : '目标岗位缺少完整 JD' }),
      h('div', { class: 'tn-small tn-muted', text: jd ? jd.slice(0, 140).replace(/\n/g, ' ') : '请先在岗位详情补充 JD，避免空跑模型。' }),
      selectedApp ? h('a', { class: 'tn-btn tn-btn-sm tn-btn-ghost', href: `/?app=${encodeURIComponent(selectedApp.id)}`, text: '查看岗位详情' }) : null);
    cards.append(jobCard, resumeCard, profileCard, jdCard);

    const factBankCard = h('section', { class: 'tn-fact-bank-bar', 'data-test': 'fact-bank-card' },
      h('div', { class: 'tn-fact-bank-bar-main' },
        h('strong', { text: `个人项目素材库 · 已沉淀 ${factBankItems.length} 条素材` }),
        h('span', { class: 'tn-small tn-muted', text: '每次改写自动带入上下文，避免重复提问、越改越懂你。' })),
      h('button', {
        class: 'tn-btn tn-btn-sm', type: 'button', 'data-test': 'fact-bank-open', text: '管理素材库',
        onclick: () => openFactBankModal({
          initialItems: factBankItems,
          onChange: (updated) => {
            factBankItems = updated || [];
            if (active() && !draft) renderConfig({ skipHistoryFetch: true });
          }
        })
      }));

    const intensityBox = h('div', { class: 'tn-rewrite-intensity', 'data-test': 'rewrite-intensity' },
      h('span', { class: 'tn-rewrite-intensity-label', text: '改写力度' }),
      h('div', { class: 'tn-rewrite-intensity-options' },
        ...[['deep', '深度贴合 JD（STAR 法则）'], ['light', '稳健润色']].map(([value, label]) => {
          const radio = h('input', { type: 'radio', name: 'rewrite-intensity', value, checked: intensity === value });
          radio.addEventListener('change', () => { if (radio.checked) intensity = value; });
          return h('label', { class: 'tn-rewrite-intensity-opt' }, radio, label);
        })));
    const textarea = h('textarea', { class: 'tn-input', rows: '3', 'data-test': 'rewrite-requirements', placeholder: '改写需求：重点突出数据分析、AI 项目或某个业务成果' });
    textarea.value = requirements;
    textarea.addEventListener('input', () => { requirements = textarea.value; });

    const readyToRun = !busy && !flashLoading && selectedApp && selectedResume && jd.length >= 20;
    const flashStartBtn = h('button', {
      class: 'tn-btn tn-btn-primary', type: 'button', 'data-test': 'rewrite-flash-start',
      text: flashLoading ? '正在生成闪问…' : 'AI 闪问深改（推荐 · 30秒）',
      disabled: !readyToRun,
      onclick: openFlashQuestions
    });
    const start = h('button', {
      class: 'tn-btn', type: 'button', 'data-test': 'rewrite-start',
      text: busy ? '正在生成…' : '直接开始改写',
      disabled: !readyToRun,
      onclick: () => startRewrite()
    });
    const actionRow = h('div', { class: 'tn-action-row tn-rewrite-start-row' }, start, flashStartBtn);

    root.append(
      cards,
      factBankCard,
      h('div', { class: 'tn-rewrite-config-actions' }, intensityBox, textarea, actionRow),
      renderFlashCard(),
      renderHistoryBlock()
    );
    if (!skipHistoryFetch) void loadHistory({ status: historyStatus });
  }
  function openResumePicker() {
    let choice = selectedResume?.id || null;
    let uploading = false;
    let closed = false;
    const fileInput = h('input', {
      type: 'file',
      'data-test': 'rewrite-resume-file',
      accept: '.pdf,.docx,.png,.jpg,.jpeg,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/png,image/jpeg,text/plain',
      hidden: true
    });
    const uploadBtn = h('button', {
      class: 'tn-btn tn-btn-sm',
      type: 'button',
      'data-test': 'rewrite-resume-upload',
      text: '上传新简历',
      onclick: () => { if (!uploading) fileInput.click(); }
    });
    const uploadErr = h('div', { class: 'tn-inline-msg err', 'data-test': 'rewrite-resume-upload-error', hidden: true });
    const uploadBox = h('div', {
      style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingBottom: '10px', marginBottom: '10px', borderBottom: '1px solid var(--line)' }
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        fileInput, uploadBtn,
        h('span', { class: 'tn-small tn-muted', text: '支持 PDF / Word(.docx) / 图片(PNG/JPG) / TXT / MD，不超过 5 MB；上传后自动切换' })),
      uploadErr);
    const list = h('div', { class: 'tn-rewrite-resume-list' });
    const radios = [];
    for (const resume of resumes) {
      const input = h('input', { type: 'radio', name: 'rewrite-resume', value: resume.id, checked: resume.id === choice });
      input.addEventListener('change', () => { choice = resume.id; });
      radios.push(input);
      list.append(h('label', { class: 'tn-rewrite-resume-option', 'data-test': 'rewrite-resume-option' },
        input, h('span', {}, h('strong', { text: resume.filename }),
          h('span', { class: 'tn-small tn-muted', text: [
            `${resume.text_chars || 0} 字`,
            resumeFormatLabel(resume.layout_meta?.format),
            resume.status || '',
            resume.updated_at ? fmtDateTime(resume.updated_at) : ''
          ].filter(Boolean).join(' · ') }))));
    }
    const confirmBtn = h('button', {
      class: 'tn-btn tn-btn-primary tn-btn-sm', type: 'button', 'data-test': 'rewrite-resume-confirm', text: '确认选择',
      onclick: () => {
        if (uploading) return;
        selectedResume = resumes.find((resume) => resume.id === choice) || selectedResume;
        handle.close(); renderConfig({ skipHistoryFetch: true });
      }
    });
    const setUploadingState = (flag) => {
      uploading = flag;
      uploadBtn.disabled = flag;
      uploadBtn.textContent = flag ? '上传解析中…' : '上传新简历';
      confirmBtn.disabled = flag;
      for (const r of radios) r.disabled = flag;
    };
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file || uploading || closed) return;
      uploadErr.hidden = true;
      uploadErr.textContent = '';
      if (file.size > MAX_RESUME_BYTES) {
        uploadErr.hidden = false;
        uploadErr.textContent = '简历文件不能超过 5 MB，请精简或压缩后重试';
        return;
      }
      setUploadingState(true);
      try {
        const dataBase64 = await base64FromFile(file);
        const res = await api.post('/api/v1/resumes', { filename: file.name, mime: file.type, data_base64: dataBase64 });
        const created = res.data;
        if (!created?.id) throw new Error('上传成功但未返回简历数据');
        resumes = [created, ...resumes.filter((item) => item.id !== created.id).map((item) => ({ ...item, is_current: false }))];
        selectedResume = created;
        api.post(`/api/v1/resumes/${encodeURIComponent(created.id)}/analyze`, {}).catch(() => {});
        if (!closed && active()) {
          handle.close();
          toast('已上传并切换为新简历', 'ok');
          renderConfig({ skipHistoryFetch: true });
        }
      } catch (err) {
        if (!closed && active()) {
          setUploadingState(false);
          uploadErr.hidden = false;
          uploadErr.textContent = '上传失败：' + errorText(err);
        }
      }
    });
    const handle = openModal({
      title: '选择简历版本', subtitle: '可直接上传新简历，或从已有版本选择；改写将作为新版本保存，不覆盖原文件',
      testid: 'rewrite-resume-picker',
      body: h('div', {}, uploadBox, list),
      onClose: () => { closed = true; },
      footer: h('div', { class: 'tn-action-row' }, h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '取消', onclick: () => handle.close() }),
        confirmBtn)
    });
  }
  async function startRewrite({ flashAnswers = [], saveAnswersToBank = true } = {}) {
    if (busy) return;
    busy = true; renderConfig({ skipHistoryFetch: true });
    try {
      const response = await api.post('/api/v1/resumes/rewrite/drafts', {
        resume_id: selectedResume.id,
        application_id: selectedApp.id,
        requirements,
        intensity,
        ...(flashAnswers.length ? { flash_answers: flashAnswers, save_answers_to_bank: saveAnswersToBank } : {})
      }, { timeoutMs: 150000 });
      draft = response.data;
      if (flashAnswers.length && saveAnswersToBank) {
        api.get('/api/v1/career-ai/fact-bank?limit=100').then((r) => {
          if (active()) factBankItems = r.data || factBankItems;
        }).catch(() => {});
      }
      const url = new URL(location.href); url.searchParams.set('draft', draft.id); history.replaceState({}, '', url);
      renderProgress();
      pollDraft();
    } catch (error) {
      toast('改写失败：' + errorText(error), 'err');
    } finally {
      busy = false;
      if (!draft) renderConfig({ skipHistoryFetch: true });
    }
  }
  function renderProgress() {
    clear(root);
    root.append(tabs(), h('div', { class: 'tn-ai-section-head' },
      h('div', {}, h('h2', { text: draft?.status === 'failed' ? '改写未完成' : '正在定向改写' }),
        h('p', { class: 'tn-small tn-muted', text: `${draft?.application?.company_name || selectedApp?.company_name || ''} · ${draft?.application?.job_title || selectedApp?.job_title || ''} · ${draft?.source_resume?.filename || selectedResume?.filename || ''}` }))));
    const percent = Math.max(0, Math.min(100, Number(draft?.progress_percent ?? 15)));
    const failed = draft?.status === 'failed';
    const card = h('section', { class: `tn-rewrite-progress-card${failed ? ' failed' : ''}`, 'data-test': 'rewrite-progress' },
      h('div', { class: 'tn-rewrite-progress-head' },
        h('strong', { text: failed ? '生成失败' : 'AI 正在处理简历' }),
        h('span', { class: 'tn-rewrite-progress-percent', 'data-test': 'rewrite-progress-percent', text: `${percent}%` })),
      h('div', { class: 'tn-rewrite-progress-track' }, h('div', { class: 'tn-rewrite-progress-fill', style: { width: `${percent}%` } })),
      h('div', { class: 'tn-small tn-muted', 'data-test': 'rewrite-progress-label', text: failed ? (draft.error_message || draft.progress_label || '模型暂时不可用') : (draft?.progress_label || '正在读取目标岗位完整 JD 与原简历…') }),
      failed ? h('div', { class: 'tn-action-row' }, h('button', { class: 'tn-btn tn-btn-primary tn-btn-sm', type: 'button', 'data-test': 'rewrite-retry', text: '重新生成', onclick: () => { draft = null; startRewrite(); } })) : null);
    root.append(card);
  }
  async function pollDraft() {
    if (!draft?.id) return;
    clearTimeout(pollTimer);
    try {
      const response = await api.get(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draft.id)}`);
      if (!active()) return;
      draft = response.data;
      if (draft.status === 'failed') { busy = false; renderProgress(); return; }
      if (draft.status === 'confirmed' || (Number(draft.progress_percent ?? 100) >= 100 && Array.isArray(draft.blocks) && draft.blocks.length)) {
        busy = false;
        renderDraft();
        requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
        return;
      }
      renderProgress();
      pollTimer = setTimeout(pollDraft, 800);
    } catch (error) {
      busy = false;
      draft = { ...(draft || {}), status: 'failed', error_message: errorText(error) };
      renderProgress();
    }
  }

  async function persistDraft(extraPatch = {}) {
    if (!draft || draft.status !== 'ready') return;
    clearTimeout(saveTimer);
    const { id, proposed_name } = draft;
    const blocks = draft.blocks.filter((block) => block.editable).map((block) => {
      if (block.kind === 'summary') {
        return { block_id: block.block_id, rewritten_text: block.rewritten_text };
      }
      const cur = splitDescription(block.rewritten_text || block.original_text);
      return {
        block_id: block.block_id,
        rewritten_text: block.rewritten_text,
        rewritten_label: cur.labelText,
        description_text: cur.body
      };
    });
    const payload = {
      blocks,
      proposed_name,
      summary_enabled: draft.summary_enabled !== false,
      ...extraPatch
    };
    saveInFlight = saveInFlight.catch(() => {}).then(() => api.patch(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`, payload));
    const response = await saveInFlight;
    if (draft?.id === response.data?.id) {
      draft.proposed_name ||= response.data.proposed_name;
      if (response.data.report) draft.report = response.data.report;
    }
    return response.data;
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      persistDraft().catch((error) => toast('草稿保存失败：' + errorText(error), 'err'));
    }, 600);
  }
  function renderDraft() {
    clear(root);
    const confirmed = draft.status === 'confirmed';
    const app = draft.application || selectedApp;
    const source = draft.source_resume || selectedResume;
    const header = h('div', { class: 'tn-rewrite-draft-head' },
      h('div', {}, h('h2', { text: '简历改写审阅' }),
        h('p', { class: 'tn-small tn-muted', text: `${app?.company_name || ''} · ${app?.job_title || ''} · 原简历 ${source?.filename || ''}` })),
      h('div', { class: 'tn-action-row' }, h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: confirmed ? '返回改写台' : '返回配置', onclick: async () => {
        try {
          await persistDraft();
          selectedResume = resumes.find((resume) => resume.id === source?.id) || selectedResume;
          if (app?.id && app.id !== selectedApp?.id) selectedApp = (await api.get(`/api/v1/applications/${encodeURIComponent(app.id)}`)).data;
          draft = null;
          const url = new URL(location.href); url.searchParams.delete('draft'); history.replaceState({}, '', url);
          renderConfig();
        }
        catch (error) { toast('草稿保存失败：' + errorText(error), 'err'); }
      } })));
    const jd = draft.jd_analysis || {};
    const jdOverview = h('div', { class: 'tn-rewrite-jd-overview', 'data-test': 'rewrite-jd-overview' },
      ...[['硬性要求', jd.hard_requirements], ['核心能力', jd.core_competencies], ['加分项', jd.plus_items], ['其他', jd.other_requirements]]
        .map(([label, values]) => h('span', { class: 'tn-rewrite-jd-chip', title: Array.isArray(values) ? values.join('、') : '', text: `${label}${Array.isArray(values) && values.length ? ` ${values.length}` : ''}` })));

    const hasPhoto = ['image/jpeg', 'image/png'].includes(draft.photo?.mime) && Boolean(draft.photo?.base64);
    const sheet = h('article', { class: `tn-resume-sheet${hasPhoto ? ' has-photo' : ''}`, 'aria-label': 'A4 简历改写稿' });
    if (hasPhoto) {
      sheet.append(h('img', { class: 'tn-resume-photo', alt: '简历照片', src: 'data:' + draft.photo.mime + ';base64,' + draft.photo.base64 }));
    }
    const paper = h('div', { class: 'tn-resume-paper' }, sheet);

    const atsDash = h('section', { class: 'tn-rewrite-ats-dashboard', 'data-test': 'rewrite-ats-dashboard' });
    function highlightPlacement(kw) {
      const placements = draft.report?.ats_after?.placements || {};
      const ids = Array.isArray(placements[kw]) ? placements[kw] : [];
      for (const bid of ids) {
        const target = sheet.querySelector(`[data-block-id="${CSS.escape(bid)}"]`);
        const rowEl = target?.closest('.tn-resume-row');
        if (target && rowEl && !rowEl.hidden) {
          rowEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
          rowEl.classList.remove('tn-ats-flash');
          void rowEl.offsetWidth;
          rowEl.classList.add('tn-ats-flash');
          setTimeout(() => rowEl.classList.remove('tn-ats-flash'), 1800);
          return;
        }
      }
      toast(`关键词「${kw}」暂未定位到可展示条目`, 'info');
    }
    function renderAtsDashboard() {
      clear(atsDash);
      const rpt = draft.report || {};
      const beforePct = Number(rpt.ats_before?.percent ?? 0);
      const afterPct = Number(rpt.ats_after?.percent ?? rpt.keyword_coverage ?? 0);
      const matched = Array.isArray(rpt.ats_after?.matched) ? rpt.ats_after.matched : [];
      const missingKws = Array.isArray(rpt.ats_after?.missing) ? rpt.ats_after.missing : [];
      const tierLabel = MATCH_TIER_LABELS[rpt.match_tier] || '精准深化';
      atsDash.append(
        h('div', { class: 'tn-ats-dash-head' },
          h('strong', { text: `JD 关键词覆盖率：改前 ${beforePct}% → 改后 ${afterPct}%` }),
          h('span', { class: `tn-state-pill ${rpt.match_tier === 'low' ? 'state-warn' : 'state-ok'}`, text: tierLabel })),
        (matched.length || missingKws.length)
          ? h('div', { class: 'tn-ats-chips-row' },
              ...matched.map((kw) => h('button', {
                type: 'button',
                class: 'tn-ats-chip is-matched',
                'data-test': 'ats-keyword-chip',
                'data-matched': 'true',
                'data-keyword': kw,
                title: '点击高亮定位到对应改写条目',
                text: `✓ ${kw}`,
                onclick: () => highlightPlacement(kw)
              })),
              ...missingKws.map((kw) => h('span', {
                class: 'tn-ats-chip is-missing',
                'data-test': 'ats-keyword-chip',
                'data-matched': 'false',
                'data-keyword': kw,
                title: '原经历暂缺，未强行编造',
                text: `${kw}（原经历暂缺，未强行编造）`
              })))
          : h('div', { class: 'tn-tiny tn-muted', text: '已按目标 JD 完成关键词对齐检查。' })
      );
    }
    renderAtsDashboard();

    const status = h('p', { class: 'tn-small tn-muted', role: 'status' });
    const jump = h('button', { class: 'tn-resume-change-jump', type: 'button', 'data-test': 'rewrite-change-count', onclick: () => {
      const firstChanged = [...rows.values()].find((item) => item.changed);
      if (!firstChanged) return;
      firstChanged.toggle.focus({ preventScroll: true });
      firstChanged.row.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (firstChanged.note.hidden) firstChanged.toggle.click();
    } });
    let openNote;
    function checkPage() {
      const size = sheet.getBoundingClientRect();
      const over = size.width >= 210 / 25.4 * 96 - 1 && size.height > 297 / 25.4 * 96 + 1;
      status.textContent = over ? '预览可能超过一页 A4；导出时会实际检查 Word 页数。' : 'A4 简历预览 · 导出时校验一页';
      status.classList.toggle('tn-resume-overflow', over);
    }
    const rows = new Map();
    function updateSummary() {
      const count = [...rows.values()].filter((item) => item.changed).length;
      jump.textContent = count ? `有改动的条目 · ${count} 条` : '未生成有效改写';
      jump.disabled = !count;
    }
    function addNote(row, block, labelEl, editor, origParts, context) {
      const originalText = origParts.labelText ? `${origParts.labelText}：${origParts.body}` : origParts.body;
      const needsFact = block.alignment_type === 'needs_user_fact';
      const keywords = Array.isArray(block.matched_jd_keywords) ? block.matched_jd_keywords.filter(Boolean) : [];
      const copy = h('p', { class: 'tn-resume-note-copy', text: originalText });
      const action = !confirmed ? h('button', { class: 'tn-resume-note-action', type: 'button', text: '恢复本条原文', onclick: () => {
        block.rewritten_text = block.original_text;
        refresh(true);
        editor.focus({ preventScroll: true });
        scheduleSave();
        checkPage();
      } }) : null;
      const note = h('div', { class: 'tn-resume-note-body', id: 'tn-resume-note-' + block.block_id, hidden: true },
        h('div', { class: 'tn-resume-note-head' }, h('strong', { class: 'tn-resume-note-label', text: '原文 · 只读' }),
          h('button', { class: 'tn-resume-note-action', type: 'button', text: '关闭', onclick: () => { openNote?.(); toggle.focus(); } })),
        h('div', { class: 'tn-resume-note-context', text: context }),
        keywords.length ? h('div', { class: 'tn-resume-note-keywords', 'data-test': 'rewrite-note-keywords' },
          ...keywords.map((kw) => h('span', { class: 'tn-resume-note-keyword', text: kw }))) : null,
        copy,
        needsFact && block.reason ? h('p', { class: 'tn-resume-note-reason', text: `待核实：${block.reason}` }) : null,
        !needsFact && (block.reason || block.jd_evidence) ? h('details', { class: 'tn-resume-note-reason', open: true },
          h('summary', { text: '为什么改' }), block.reason ? h('p', { text: block.reason }) : null,
          block.jd_evidence ? h('p', { text: '岗位依据：' + block.jd_evidence }) : null) : null, action);
      const toggle = h('button', {
        type: 'button', class: 'tn-resume-note-toggle' + (needsFact ? ' is-pending' : ''), 'aria-expanded': 'false',
        'aria-controls': note.id, 'aria-label': `查看原文：${context} ${origParts.labelText || origParts.body.slice(0, 18)}${needsFact ? '（待核实）' : ''}`,
        text: '查看原文',
        onclick: () => {
          const wasOpen = !note.hidden;
          openNote?.();
          if (wasOpen) return;
          note.hidden = false;
          toggle.setAttribute('aria-expanded', 'true');
          openNote = () => { note.hidden = true; toggle.setAttribute('aria-expanded', 'false'); openNote = null; };
        }
      });
      const aside = h('aside', { class: 'tn-resume-note', onkeydown: (event) => {
        if (event.key === 'Escape' && !note.hidden) { openNote?.(); toggle.focus(); }
      } }, toggle, note);
      row.append(aside);
      const item = { row, note, toggle, changed: false };
      rows.set(block.block_id, item);
      function refresh(renderEditor) {
        const cur = splitDescription(block.rewritten_text || block.original_text);
        const labelChanged = Boolean(origParts.labelText || cur.labelText)
          && hasResumeDescriptionChange(origParts.labelText, cur.labelText);
        const bodyChanged = hasResumeDescriptionChange(origParts.body, cur.body);
        item.changed = labelChanged || bodyChanged;
        if (renderEditor) {
          if (labelEl) {
            const wantLabel = cur.labelText ? `${cur.labelText}：` : '';
            if (labelEl.textContent !== wantLabel) labelEl.textContent = wantLabel;
          }
          if (editor.textContent !== cur.body) editor.textContent = cur.body;
        }
        if (labelEl) labelEl.classList.toggle('is-rewritten', labelChanged);
        editor.classList.toggle('is-rewritten', bodyChanged);
        if (action) action.hidden = !item.changed;
        aside.hidden = !item.changed && !needsFact;
        if (aside.hidden && !note.hidden) openNote?.();
        updateSummary();
      }
      if (labelEl) {
        labelEl.addEventListener('input', () => {
          const nextLabel = labelEl.innerText.replace(/\r\n?/g, '').replace(/[：:\n]/g, '').trim().slice(0, 24);
          const curBody = splitDescription(block.rewritten_text || block.original_text).body;
          block.rewritten_text = `${origParts.bulletMarker}${nextLabel ? `${nextLabel}：` : ''}${curBody}`;
          refresh(false);
          scheduleSave();
          checkPage();
        });
        labelEl.addEventListener('blur', () => refresh(true));
      }
      editor.addEventListener('input', () => {
        const body = editor.innerText.replace(/\r\n?/g, '\n').trim();
        const curLabel = labelEl ? labelEl.innerText.replace(/\r\n?/g, '').replace(/[：:\n]/g, '').trim().slice(0, 24) : '';
        block.rewritten_text = body ? `${origParts.bulletMarker}${curLabel ? `${curLabel}：` : ''}${body}` : block.original_text;
        refresh(false);
        scheduleSave();
        checkPage();
      });
      editor.addEventListener('blur', () => refresh(true));
      refresh(true);
    }

    let first = true;
    let previousEntry = false;
    const datedSections = new Set();
    let context = '';
    const headerWrap = h('div', { class: 'tn-resume-header' });
    let headerClosed = false;
    const summaryRows = [];
    const summaryEnabled = draft.summary_enabled !== false;

    for (const block of draft.blocks) {
      const isSummaryBlock = block.kind === 'summary';
      const isSummaryHeading = block.block_id === 'summary_heading';
      const heading = block.kind === 'heading';
      const original = block.original_text;
      const value = block.editable ? (block.rewritten_text || original) : original;
      const isName = block.kind === 'name' || (first && !heading && block.section === '基本信息');
      const isContact = block.kind === 'contact' || (!heading && !isName && block.section === '基本信息');
      first = false;
      const date = !block.editable && !heading && !isName && !isContact && value.match(PREVIEW_DATE_RE);
      const entry = !heading && !isName && !isContact && !isSummaryBlock && (block.kind === 'entry' || Boolean(date));
      const bullet = !heading && !isName && !isContact && !entry && !isSummaryBlock && (/^[·•●▪◦]|^[-*]\s|^(?:总\s*GPA|核心课程|证书技能|语言能力)[：:]/.test(original)
        || (EXPERIENCE_SECTIONS.includes(block.section) && /^[^：:]{2,18}[：:]/.test(original)));
      const unbullet = (str) => bullet ? str.replace(/^[·•●▪◦]\s*|^[-*]\s+/, '') : str;

      if (isSummaryBlock) {
        const summaryEditor = h('span', {
          class: 'tn-resume-summary-editor',
          contenteditable: !confirmed ? 'plaintext-only' : null,
          role: !confirmed ? 'textbox' : null,
          'aria-multiline': !confirmed ? 'true' : null,
          'aria-label': '核心优势定向摘要',
          'data-test': 'rewrite-summary-editor',
          spellcheck: 'false',
          text: value
        });
        summaryEditor.addEventListener('input', () => {
          block.rewritten_text = summaryEditor.innerText.replace(/\r\n?/g, ' ').trim();
          scheduleSave();
          checkPage();
        });
        const summaryLine = h('div', {
          class: 'tn-resume-line',
          'data-test': 'rewrite-block',
          'data-block-id': block.block_id
        }, summaryEditor);
        const summaryRow = h('div', {
          class: 'tn-resume-row',
          dataset: { kind: 'summary' },
          hidden: !summaryEnabled
        }, summaryLine);
        summaryRows.push(summaryRow);
        if (!headerClosed) {
          if (headerWrap.childNodes.length) sheet.append(headerWrap);
          headerClosed = true;
        }
        sheet.append(summaryRow);
        continue;
      }

      const origParts = splitDescription(original);
      const curParts = splitDescription(value);
      const hasInlineLabel = Boolean(origParts.labelText || curParts.labelText);
      const labelEl = block.editable && hasInlineLabel ? h('strong', {
        class: 'tn-resume-description-label',
        contenteditable: !confirmed ? 'plaintext-only' : null,
        role: !confirmed ? 'textbox' : null,
        'aria-label': !confirmed ? `${block.section}小标题` : null,
        'data-test': 'rewrite-label',
        spellcheck: 'false'
      }) : null;
      const editor = block.editable ? h('span', {
        class: 'tn-resume-description', contenteditable: !confirmed ? 'plaintext-only' : null,
        role: !confirmed ? 'textbox' : null, 'aria-multiline': !confirmed ? 'true' : null,
        'aria-label': !confirmed ? `${block.section}正文${origParts.labelText ? '：' + origParts.labelText : ''}` : null,
        'data-test': 'rewrite-description', spellcheck: 'false'
      }) : null;
      const editable = h(heading ? 'h3' : 'div', {
        class: 'tn-resume-line', 'data-test': 'rewrite-block', 'data-block-id': block.block_id
      }, editor ? labelEl : document.createTextNode(unbullet(date ? value.slice(0, date.index) : value)), editor);
      const row = h('div', {
        class: 'tn-resume-row',
        hidden: isSummaryHeading ? !summaryEnabled : false,
        dataset: {
          kind: heading ? 'heading' : isName ? 'name' : isContact ? 'contact' : entry ? 'entry'
            : bullet ? 'bullet' : block.kind === 'subtitle' || (previousEntry && [...EXPERIENCE_SECTIONS, '教育背景', '教育经历'].includes(block.section)) ? 'subtitle' : 'body'
        }
      }, editable, date ? h('time', { text: date[1] }) : null);
      if (isSummaryHeading) summaryRows.push(row);
      previousEntry = entry;
      if (entry && EXPERIENCE_SECTIONS.includes(block.section)) {
        if (datedSections.has(block.section)) row.classList.add('tn-resume-entry-spaced');
        datedSections.add(block.section);
      }
      if (heading) context = block.section;
      else if (entry) context = `${block.section} · ${date ? original.slice(0, date.index) : original}`;
      if (!block.editable && /^https?:\/\//i.test(block.link_url || '')) {
        const label = editable.textContent;
        const index = label.lastIndexOf('链接');
        if (index >= 0) editable.replaceChildren(label.slice(0, index), h('a', {
          href: block.link_url, target: '_blank', rel: 'noopener noreferrer', text: '链接'
        }), label.slice(index + 2));
      }
      if (editor) addNote(row, block, labelEl, editor, origParts, context || block.section);
      if (!headerClosed && (isName || isContact)) {
        headerWrap.append(row);
      } else {
        if (!headerClosed) {
          if (headerWrap.childNodes.length) sheet.append(headerWrap);
          headerClosed = true;
        }
        sheet.append(row);
      }
    }
    if (!headerClosed && headerWrap.childNodes.length) sheet.append(headerWrap);
    updateSummary();
    queueMicrotask(checkPage);
    document.fonts?.ready.then(checkPage);

    const hasSummaryBlock = draft.blocks.some((b) => b.kind === 'summary');
    let summaryToggleLabel = null;
    if (hasSummaryBlock) {
      const toggleInput = h('input', {
        type: 'checkbox',
        'data-test': 'rewrite-summary-toggle',
        checked: summaryEnabled,
        disabled: confirmed
      });
      toggleInput.addEventListener('change', async () => {
        const nextEnabled = toggleInput.checked;
        draft.summary_enabled = nextEnabled;
        for (const r of summaryRows) r.hidden = !nextEnabled;
        checkPage();
        try {
          const updated = await persistDraft({ summary_enabled: nextEnabled });
          if (updated?.report && active()) {
            draft.report = updated.report;
            renderAtsDashboard();
          }
        } catch (err) {
          toast('摘要设置保存失败：' + errorText(err), 'err');
        }
      });
      summaryToggleLabel = h('label', { class: 'tn-rewrite-summary-toggle tn-small' }, toggleInput, ' 包含顶部定向摘要');
    }

    const needs = Array.isArray(draft.report?.needs_user_fact) ? draft.report.needs_user_fact : [];
    const missing = draft.blocks.filter((block) => block.alignment_type === 'needs_user_fact').map((block) => ({ block_id: block.block_id, prompt: block.reason }));
    const report = draft.report || {};
    const bridges = Array.isArray(report.transfer_bridges) ? report.transfer_bridges : [];
    const factUsedCount = Number(report.fact_bank_used_count || 0);
    const reportBox = h('details', { class: 'tn-rewrite-report', 'data-test': 'rewrite-report' },
      h('summary', { text: `改写报告 · 待补 ${report.needs_user_fact_count || 0} 项 · 拦截 ${report.blocked_count || 0} 项${factUsedCount ? ` · 引用素材 ${factUsedCount} 条` : ''}` }),
      h('div', { class: 'tn-small tn-muted', text: report.gaps?.length ? `能力差距：${report.gaps.join('；')}` : '暂无额外能力差距。' }),
      bridges.length ? h('div', { class: 'tn-rewrite-bridges', 'data-test': 'rewrite-bridges' },
        h('strong', { text: '可迁移能力桥接策略' }),
        ...bridges.map((b) => h('div', { class: 'tn-small tn-muted', text: `${b.jd_pillar}：${b.bridge_strategy}（依据：${b.source_evidence}）` }))) : null,
      (missing.length || needs.length) ? h('div', { class: 'tn-rewrite-needs', 'data-test': 'rewrite-needs-facts' },
        h('strong', { text: '需要你补充的真实事实' }),
        ...missing.map((item) => h('div', { class: 'tn-small tn-muted', text: `${item.block_id}：${item.prompt || '请补充真实指标或职责'}` }))) : null);
    const name = h('input', { class: 'tn-input', 'data-test': 'rewrite-name', value: draft.proposed_name || '' });
    name.addEventListener('input', () => { draft.proposed_name = name.value; scheduleSave(); });
    const setCurrent = h('input', { type: 'checkbox' });
    const confirmButton = h('button', { class: 'tn-btn tn-btn-primary', type: 'button', 'data-test': 'rewrite-confirm', text: '确认并生成 Word', onclick: async () => {
      checkPage();
      confirmButton.disabled = true;
      try {
        await persistDraft();
        const response = await api.post(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draft.id)}/confirm`, {
          name: name.value.trim() || draft.proposed_name, set_current: setCurrent.checked
        }, { idempotencyKey: idemKey('rewrite-confirm'), timeoutMs: 60000 });
        const created = response.data?.resume;
        toast(setCurrent.checked ? '已保存新版本并设为当前；请到简历库重新分析后用于匹配' : '已保存新简历版本并生成 Word', setCurrent.checked ? 'info' : 'ok');
        const success = h('div', { class: 'tn-rewrite-success', 'data-test': 'rewrite-success' },
          h('strong', { text: created?.filename || '新版本已保存' }),
          h('a', { class: 'tn-btn tn-btn-primary tn-btn-sm', 'data-test': 'rewrite-download', href: `/api/v1/resumes/${encodeURIComponent(created?.id || '')}/export.docx`, text: '下载 Word' }),
          h('button', { class: 'tn-btn tn-btn-sm', type: 'button', text: '查看简历库', onclick: () => { location.href = '/?panel=career&section=resume'; } }));
        draft = response.data.draft || { ...draft, status: 'confirmed', result_resume_id: created?.id };
        renderDraft();
        root.prepend(success);
        success.querySelector('a')?.click();
      } catch (error) {
        confirmButton.disabled = false;
        toast('保存失败：' + errorText(error), 'err');
      }
    } });
    const footer = h('div', { class: 'tn-rewrite-footer' },
      h('div', { class: 'tn-rewrite-name' }, h('span', { class: 'tn-small tn-muted', text: '新简历名称' }), name),
      h('label', { class: 'tn-small' }, setCurrent, document.createTextNode(' 保存后设为当前主简历')),
      confirmButton);
    const saved = confirmed && draft.result_resume_id ? h('div', { class: 'tn-rewrite-success' },
      h('strong', { text: '此版本已确认，原简历未覆盖' }),
      h('a', { class: 'tn-btn tn-btn-sm', href: `/api/v1/resumes/${encodeURIComponent(draft.result_resume_id)}/export.docx`, text: '下载已保存的 Word' })) : null;
    root.append(
      tabs(),
      header,
      ...(saved ? [saved] : []),
      jdOverview,
      atsDash,
      h('div', { class: 'tn-resume-review-summary' }, jump, summaryToggleLabel, status),
      h('div', { class: 'tn-resume-review' }, paper),
      reportBox,
      ...(!confirmed ? [footer] : [])
    );
  }
  async function load() {
    try {
      const [resumeRes, profileRes, bankRes] = await Promise.all([
        api.get('/api/v1/resumes?limit=40'),
        api.get('/api/v1/profile'),
        api.get('/api/v1/career-ai/fact-bank?limit=100').catch(() => ({ data: [] }))
      ]);
      if (!active()) return;
      resumes = resumeRes.data || [];
      profile = profileRes.data?.profile || null;
      factBankItems = bankRes.data || [];
      selectedResume = resumes.find((resume) => resume.is_current) || resumes[0] || null;
      if (applicationId) {
        try { selectedApp = (await api.get(`/api/v1/applications/${encodeURIComponent(applicationId)}`)).data; } catch { selectedApp = null; }
      }
      if (draftId) {
        try {
          draft = (await api.get(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draftId)}`)).data;
          if (active() && draft) {
            if (draft.status === 'confirmed' || (draft.status === 'ready' && Number(draft.progress_percent ?? 100) >= 100 && draft.blocks?.length)) renderDraft();
            else { renderProgress(); pollDraft(); }
            return;
          }
        } catch { /* fall back to config */ }
      }
      if (!draftId) {
        try {
          const activeDrafts = (await api.get('/api/v1/career-ai/rewrite-drafts/active')).data || [];
          const matchesApp = (item) => !applicationId || item.application_id === applicationId;
          const running = activeDrafts.find((item) => item.status === 'ready' && Number(item.progress_percent ?? 100) < 100 && matchesApp(item));
          const recentDone = activeDrafts.find((item) => item.status === 'ready' && Number(item.progress_percent ?? 100) >= 100
            && matchesApp(item)
            && Date.now() - Date.parse(item.updated_at || 0) < 120000);
          const recovered = running || recentDone;
          if (active() && recovered) {
            draft = (await api.get(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(recovered.id)}`)).data;
            if (draft.status === 'ready' && Number(draft.progress_percent ?? 100) >= 100 && draft.blocks?.length) renderDraft();
            else { renderProgress(); pollDraft(); }
            return;
          }
        } catch { /* active recovery is best effort */ }
      }
      renderConfig();
    } catch (error) {
      clear(root); root.append(tabs(), h('div', { class: 'tn-inline-msg err', text: '简历改写工作台加载失败：' + errorText(error) }));
    }
  }
  await load();
  return { refresh: load };
}
