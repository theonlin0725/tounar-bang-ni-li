import { all, one, run, transaction } from '../../db.js';
import { AppError, newId, nowIso, safeJsonParse } from '../../util.js';
import { getApplication } from '../../db.js';
import { getResume, createResumeVersionFromText } from './service.js';
import { applicationDetail } from '../../domain/ledger.js';
import { profileForMatch, profilePayload } from '../profile/service.js';
import { chatAgent } from '../agent/llm.js';
import { generateResumeDocx, verifySingleA4Docx, writeResumeDocx } from './docx-exporter.js';
import { canonicalToTemplateBlocks, structureResumeWithLlm } from './resume-structurer.js';

const ALIGNMENT_TYPES = ['supported_optimize', 'improvable', 'needs_user_fact', 'unsupported_blocked'];
const BLOCK_ALIGNMENTS = new Set([...ALIGNMENT_TYPES, 'unchanged']);
const SECTION_NAMES = '基本信息|个人信息|教育背景|教育经历|工作经历|实习经历|项目经历|校园经历|研究经历|科研经历|实践经历|相关经历|社团经历|组织经历|专业背景|荣誉\\s*[&＆与及]\\s*技能|专业技能|技能证书|技能|证书|获奖经历|获奖|荣誉|自我评价|求职意向|个人总结|其他经历|其他|兴趣爱好|资格证书|志愿经历';
const BILINGUAL_SUFFIX = '(?:\\s*(?:[/｜|·\\-–—]\\s*[A-Za-z][A-Za-z\\s&/()-]{1,30}|[（(][A-Za-z\\s&/-]{2,30}[）)]|\\s+[A-Z][A-Za-z\\s&/()-]{2,30}))?';
const DECORATED_HEADING_RE = new RegExp(`^(?:\\d{1,2}[.、\\s]+|[■◆●▪►▸]\\s*)?(${SECTION_NAMES}|语言能力)${BILINGUAL_SUFFIX}$`);
const BRACKETED_HEADING_RE = new RegExp(`^【(${SECTION_NAMES}|语言能力)${BILINGUAL_SUFFIX}】$`);
const SECTION_PREFIX_RE = new RegExp(`^(?:\\d{1,2}[.、\\s]+|[■◆●▪►▸]\\s*)?(${SECTION_NAMES})[：:]`);
const COLLAPSED_SECTION_HINT_RE = /(?:基本信息|个人信息|教育背景|教育经历|工作经历|实习经历|项目经历|校园经历|研究经历|科研经历|实践经历|相关经历|社团经历|组织经历|专业背景|专业技能|技能证书|荣誉\s*[&＆与及]\s*技能|获奖经历|自我评价|求职意向|个人总结|其他经历)/;
const EXPAND_UNAMBIGUOUS_SECTIONS = '基本信息|个人信息|教育背景|教育经历|工作经历|实习经历|项目经历|校园经历|研究经历|科研经历|实践经历|相关经历|社团经历|组织经历|专业背景|荣誉\\s*[&＆与及]\\s*技能|专业技能|技能证书|获奖经历|语言能力|自我评价|求职意向|个人总结|其他经历';
const EXPAND_SECTION_RE = new RegExp(`(?:(?<=^|\\s|[。；！？])(?:\\d{1,2}[.、\\s]+|[■◆●▪►▸]\\s*)?|(?:(?<=[^\\s])(?=(?:${EXPAND_UNAMBIGUOUS_SECTIONS}))))(${EXPAND_UNAMBIGUOUS_SECTIONS})(${BILINGUAL_SUFFIX})`, 'g');
const EXPAND_SHORT_SECTION_RE = /(?:^|(?<=\s|[。；！？]))(?:\d{1,2}[.、\s]+|[■◆●▪►▸]\s*)?(技能|证书|获奖|荣誉|其他)(?=\s|[：:]|$)/g;

function matchSectionHeading(line) {
  const exact = line.match(DECORATED_HEADING_RE) || line.match(BRACKETED_HEADING_RE);
  if (exact) return { section: exact[1], headingText: line, rest: '' };
  const prefix = line.match(SECTION_PREFIX_RE);
  if (prefix) {
    const rest = line.slice(prefix[0].length).trim();
    return { section: prefix[1], headingText: rest ? prefix[0] : line, rest };
  }
  return null;
}

function text(value, max = 2000) {
  return String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim().slice(0, max);
}
function norm(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
const EN_MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*';
const SINGLE_DATE = `(?:\\d{1,2}\\/20\\d{2}|20\\d{2}[./-]\\d{1,2}(?:[./-]\\d{1,2})?|20\\d{2}年\\d{1,2}月(?:\\d{1,2}日)?|${EN_MONTH}\\.?\\s+20\\d{2})`;
const YEAR_RANGE = `(?:20\\d{2}\\s*[-–—至~]\\s*(?:20\\d{2}|至今|今|Present))`;
const DATE_EXPR = `(?:${SINGLE_DATE}(?:\\s*[-–—至~]\\s*(?:${SINGLE_DATE}|[\\d./-]+|至今|今|Present))?|${YEAR_RANGE})`;
const HAS_DATE = new RegExp(`(?:\\b(?:0?[1-9]|1[0-2])\\/20\\d{2}|\\b20\\d{2}[./年-]\\s*\\d{1,2}|\\b${EN_MONTH}\\.?\\s+20\\d{2}|\\b${YEAR_RANGE})`, 'i');
const BULLET = /^(?:[·•●▪◦]|[-*]\s|\d+[.)、]\s|[①②③④⑤⑥⑦⑧⑨⑩])/;
const DESCRIPTION = /^(?:[^：:【】]{2,18}[：:]\s*\S)/;
const DATED_ENTRY = new RegExp(`(?:\\s+|(?<=[\\p{Script=Han}A-Za-z)）]))(${DATE_EXPR})(?:\\s+[\\p{Script=Han}A-Za-z]{2,8})?$`, 'iu');
const START_DATED_ENTRY = new RegExp(`^(${DATE_EXPR})\\s+\\S`, 'i');
const DATE_AFTER_SPLIT_RE = new RegExp(`(${DATE_EXPR})(?=\\s+(?!(?:期间|内|之间|完成|负责|实现|的|[，。、；]))\\S)`, 'gi');
const EXPERIENCE = new Set(['实习经历', '项目经历', '工作经历', '校园经历', '研究经历', '科研经历', '实践经历', '相关经历']);
const ROLE_LINE = /^(?:[^，。；！？]{1,28}(?:实习生|实习|助理|工程师|顾问|专员|研究员))(?:\s*[｜|]\s*[^，。；！？]{1,25})?$/;
const INLINE_LABEL = /^[\p{L}\p{N}][\p{L}\p{N}\s/&+·（）()_-]{0,23}[：:]\s*/u;

export function expandCollapsedLines(resumeText) {
  const rawLines = String(resumeText || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (const raw of rawLines) {
    const line = raw.trim();
    if (line.length <= 180 || !COLLAPSED_SECTION_HINT_RE.test(line)) {
      out.push(raw);
      continue;
    }
    let expanded = line
      .replace(EXPAND_SECTION_RE, (full, _sec, _suf, offset, str) => {
        const after = str.slice(offset + full.length);
        const keepColon = /^[：:]/.test(after);
        return `\n${full.trim()}${keepColon ? '' : '\n'}`;
      })
      .replace(EXPAND_SHORT_SECTION_RE, (full, _sec, offset, str) => {
        const after = str.slice(offset + full.length);
        const keepColon = /^[：:]/.test(after);
        return `\n${full.trim()}${keepColon ? '' : '\n'}`;
      })
      .replace(new RegExp(`(^|\\n)(${SECTION_NAMES})([：:])\\s*(?=\\S)`, 'g'), '$1$2$3\n')
      .replace(/\s*([•●▪◦])/g, '\n$1')
      .replace(/(?<=\S)\s+([·])\s+/g, '\n$1 ')
      .replace(/\s*([①②③④⑤⑥⑦⑧⑨⑩])/g, '\n$1');

    const sublines = [];
    for (const part of expanded.split('\n')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!BULLET.test(trimmed) && !matchSectionHeading(trimmed)) {
        const withSentence = trimmed.length > 80
          ? trimmed.replace(new RegExp(`([。；！？])\\s+(?=[^。；！？]{2,40}${DATE_EXPR})`, 'gi'), '$1\n')
          : trimmed;
        for (const seg of withSentence.split('\n')) {
          const s = seg.trim();
          if (!s) continue;
          sublines.push(...s.replace(DATE_AFTER_SPLIT_RE, '$1\n').split('\n').map((x) => x.trim()).filter(Boolean));
        }
      } else {
        sublines.push(trimmed);
      }
    }
    out.push(...sublines);
  }
  return out.join('\n');
}
function descriptionParts(value) {
  const str = String(value || '');
  const marker = (str.match(BULLET)?.[0] || '').length;
  const start = marker + (str.slice(marker).match(/^\s*/)?.[0].length || 0);
  const label = str.slice(start).match(INLINE_LABEL)?.[0] || '';
  const end = start + label.length;
  const bulletMarker = str.slice(0, start);
  const labelText = label.replace(/[：:]\s*$/, '').trim();
  return { prefix: str.slice(0, end), bulletMarker, label, labelText, body: str.slice(end) };
}
function normalizeValidLabel(value) {
  if (typeof value !== 'string') return '';
  const clean = text(value, 40).replace(/^[·•●▪◦\-*\s]+/, '').trim();
  if (!clean || clean.length > 24 || /[：:]/.test(clean)) return '';
  return clean;
}
function sameContent(left, right) {
  const clean = (value) => String(value || '').replace(/[\s\p{P}]/gu, '');
  return clean(left) === clean(right);
}
function preserveDescription(block, value, bodyOnly = false, keepCosmetic = false, rewrittenLabel = undefined) {
  const parts = descriptionParts(block.original_text);
  const raw = text(value, 4000);
  const incoming = bodyOnly ? { prefix: '', bulletMarker: '', label: '', labelText: '', body: raw } : descriptionParts(raw);
  const body = bodyOnly ? raw : (incoming.label ? incoming.body : raw.slice(incoming.prefix.length - incoming.label.length));
  if (!body) return block.original_text;

  let targetPrefix = parts.prefix;
  if (rewrittenLabel !== undefined) {
    const validLabel = normalizeValidLabel(rewrittenLabel);
    if (validLabel) targetPrefix = `${parts.bulletMarker}${validLabel}：`;
    else if (rewrittenLabel === '' && !parts.label) targetPrefix = parts.bulletMarker;
  } else if (!bodyOnly && incoming.label) {
    targetPrefix = `${parts.bulletMarker}${incoming.label}`;
  }

  const candidate = targetPrefix + body;
  if (!keepCosmetic && sameContent(block.original_text, candidate)) return block.original_text;
  return candidate;
}
function editableBlock(block) {
  return (EXPERIENCE.has(block.section) || block.slot === 'exp_bullet')
    && !['heading', 'entry', 'subtitle', 'name', 'contact'].includes(block.kind)
    && !/^(?:公司名称|公司|机构名称|机构|岗位名称|岗位|职位|项目名称|项目名|实习单位|实习时间|项目时间|项目链接|链接)\s*[：:]/.test(block.original_text)
    && !/(?:https?:\/\/|\bwww\.)/i.test(block.original_text)
    && (block.kind === 'bullet' || DESCRIPTION.test(block.original_text)
      || (block.original_text.length >= 22 && /[，。；！？]/.test(block.original_text)));
}
function isResumeBoundary(line) {
  return Boolean(matchSectionHeading(line))
    || /^([·•●▪◦]|[-*]\s|\d+[.)、]\s?|[①②③④⑤⑥⑦⑧⑨⑩]\s?)/.test(line)
    || /^(20\d{2}[./年-]|[0-9]{4}[./-][0-9]{1,2}\s*[-–至])/.test(line)
    || START_DATED_ENTRY.test(line)
    || /^[^：:]{2,24}[：:]$/.test(line);
}
function appendPdfLine(previous, next) {
  const left = String(previous || '').replace(/\s+$/, '');
  const right = String(next || '').replace(/^\s+/, '');
  if (!left) return right;
  if (!right) return left;
  return /[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? `${left} ${right}` : `${left}${right}`;
}
export function normalizeResumeBlocks(resumeText, { format } = {}) {
  const lines = expandCollapsedLines(resumeText).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let section = '基本信息';
  let current = null;
  const flush = () => {
    if (!current) return;
    blocks.push({ block_id: `b${blocks.length + 1}`, section: current.section, kind: current.kind, original_text: current.text });
    current = null;
  };
  for (const raw of lines) {
    const line = String(raw || '').replace(/[ \t]+/g, ' ').trim().replace(/^\uF0B7\s*/, '• ');
    if (!line) { flush(); continue; }
    const sectionMatch = matchSectionHeading(line);
    if (sectionMatch) {
      flush();
      section = sectionMatch.section;
      const rest = sectionMatch.rest;
      blocks.push({ block_id: `b${blocks.length + 1}`, section, kind: 'heading', original_text: sectionMatch.headingText });
      if (rest) current = { section, kind: 'paragraph', text: rest };
      continue;
    }
    const startDated = !BULLET.test(line) && START_DATED_ENTRY.test(line)
      && line.length <= 80 && !/[。！？]$/.test(line) && !DESCRIPTION.test(line);
    const entry = !BULLET.test(line) && (DATED_ENTRY.test(line) || startDated);
    const subtitle = /^【.+】$/.test(line) || (EXPERIENCE.has(section) && !BULLET.test(line) && ROLE_LINE.test(line));
    const kind = entry ? 'entry' : subtitle ? 'subtitle' : BULLET.test(line) ? 'bullet' : 'paragraph';
    const declared = kind !== 'paragraph' || isResumeBoundary(line) || DESCRIPTION.test(line);
    const softWrap = format === 'pdf' && current && EXPERIENCE.has(section)
      && (current.kind === 'bullet' || (current.kind === 'paragraph' && DESCRIPTION.test(current.text)))
      && !declared && !HAS_DATE.test(line) && !/^(?:.*[｜|]\s*\S{1,10}|.*\s链接)\s*$/.test(line)
      && appendPdfLine(current.text, line).length <= 260;
    if (!softWrap) {
      flush();
      current = { section, kind, text: line };
      continue;
    }
    current.text = appendPdfLine(current.text, line);
  }
  flush();
  // An undated project can still have an identifiable title, especially in Word and pasted text.
  for (const [index, block] of blocks.entries()) {
    const next = blocks[index + 1];
    if (EXPERIENCE.has(block.section) && block.kind === 'paragraph' && next?.section === block.section
      && (block.section === '项目经历' || next.kind === 'subtitle' || !DESCRIPTION.test(block.original_text))
      && (next.kind === 'bullet' || next.kind === 'subtitle' || DESCRIPTION.test(next.original_text))
      && !/^(?:项目背景|项目概述|核心功能|关键迭代|主要职责|项目成果|项目描述|负责|参与|使用|通过|基于|搭建|设计|实现|开发|构建|优化|主导|完成|针对|结合|采用)/.test(block.original_text)
      && !/[，。；！？]$/.test(block.original_text) && block.original_text.length <= 52
      && (!DESCRIPTION.test(block.original_text) || (next.kind === 'bullet' && !/[，。；！？]/.test(block.original_text)))) block.kind = 'entry';
  }
  return blocks;
}
function sourceBlocks(resumeText, layout) {
  if (layout?.structured_resume) {
    const slotted = canonicalToTemplateBlocks(layout.structured_resume, { links: layout?.links || [] });
    if (slotted.length) return slotted;
  }
  return normalizeResumeBlocks(resumeText, { format: layout?.format });
}
function defaultName(resume, app) {
  const base = String(resume.filename || '简历').replace(/\.(pdf|docx|txt|md)$/i, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || '简历';
  const job = String(app.job_title || app.company_name || '岗位').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return `${base}_${job}`.slice(0, 180);
}
function parseJson(raw) {
  const value = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(value); } catch { /* extract */ }
  const start = value.indexOf('{'); const end = value.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(value.slice(start, end + 1));
  throw new Error('not json');
}
function fakeJdAnalysis(profile) {
  return {
    hard_requirements: ['本科及以上学历'],
    core_competencies: ['数据分析', '用户研究', 'SQL'],
    plus_items: ['增长项目经验'],
    other_requirements: ['跨团队沟通'],
    keywords: ['数据分析', '用户研究', 'SQL'],
    core_keywords: ['用户增长', '数据分析', 'SQL', '项目复盘'],
    role_terminology: ['用户分层', '漏斗转化', '留存归因', '指标体系', 'AB测试', '数据埋点', '需求拆解', '增长闭环'],
    transfer_angles: ['将过往数据分析与调研动作重构为业务指标拆解与增长闭环', '突出 SQL/Python 在真实业务决策中的交付成果'],
    target_persona: '数据驱动的增长/运营人才',
    gaps: profile ? [] : ['求职画像未建立，偏好判断受限']
  };
}
function fakeGeneration(resume, application, profile, blocksOverride = null) {
  const layoutWithStruct = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
  const blocks = blocksOverride || sourceBlocks(resume.text, layoutWithStruct);
  const jdAnalysis = fakeJdAnalysis(profile);
  return {
    jd_analysis: jdAnalysis,
    alignments: blocks.filter(editableBlock).slice(0, 3).map((block, index, eligible) => {
      const parts = descriptionParts(block.original_text);
      const isOptimize = index === 0 && eligible.length > 1;
      const isImprovable = index === 2 && eligible.length > 2;
      const nextLabel = parts.label
        ? (isOptimize ? '指标拆解与数据报表' : isImprovable ? '业务洞察与方案落地' : '')
        : '';
      return {
        block_id: block.block_id,
        alignment_type: isOptimize ? 'supported_optimize' : isImprovable ? 'improvable' : 'needs_user_fact',
        rewritten_label: nextLabel,
        rewritten_text: isOptimize
          ? `围绕目标岗位${jdAnalysis.core_keywords[0] || '数据分析'}与${jdAnalysis.role_terminology[3] || '指标体系'}要求，重构${parts.body.replace(/[。！]$/, '')}，形成可复用的分析交付与业务复盘。`
          : isImprovable
            ? `基于${jdAnalysis.role_terminology[0] || '用户分层'}视角，${parts.body}`
            : parts.body,
        matched_jd_keywords: isOptimize ? ['数据分析', '指标体系'] : isImprovable ? ['用户分层'] : [],
        reason: isOptimize ? '按 STAR 法则重构动作与交付，对齐岗位核心术语' : isImprovable ? '融入目标岗位业务术语' : '需要补充真实量化数据',
        jd_evidence: String(application.jd_text || application.jd_summary || '').slice(0, 120),
        needs_user_fact: !isOptimize && !isImprovable,
        body_only: true
      };
    }),
    report: { keyword_coverage: 68, gaps: ['需要补充量化结果'], risks: ['未补充事实的内容不会写入正文'] }
  };
}
function normalizeJdAnalysis(value) {
  const source = value && typeof value === 'object' ? value : {};
  const list = (v, max = 12) => (Array.isArray(v) ? v : []).map((item) => text(item, 300)).filter(Boolean).slice(0, max);
  return {
    hard_requirements: list(source.hard_requirements),
    core_competencies: list(source.core_competencies),
    plus_items: list(source.plus_items),
    other_requirements: list(source.other_requirements),
    keywords: list(source.keywords, 24),
    core_keywords: list(source.core_keywords, 24),
    role_terminology: list(source.role_terminology, 15),
    transfer_angles: list(source.transfer_angles, 8),
    target_persona: text(source.target_persona, 300),
    gaps: list(source.gaps)
  };
}
function editDistance(a, b) {
  const left = [...a]; const right = [...b];
  let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
    prev = next;
  }
  return prev[right.length];
}
function nearlySameText(a, b) {
  const strip = (value) => String(value || '').replace(/[\s，。；：、,.!?！？（）()【】\[\]]/g, '').toLowerCase();
  const left = strip(a); const right = strip(b);
  if (left === right) return true;
  const max = Math.max(left.length, right.length);
  return max > 0 && editDistance(left, right) / max < 0.05;
}
function extractBigrams(value) {
  const clean = String(value || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
  const grams = new Set();
  if (clean.length < 2) {
    if (clean) grams.add(clean);
    return grams;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    grams.add(clean.slice(i, i + 2));
  }
  return grams;
}
export function isShallowReorder(original, rewritten, jdKeywords = []) {
  const orig = String(original || '').trim();
  const next = String(rewritten || '').trim();
  if (!next || nearlySameText(orig, next)) return true;
  const left = extractBigrams(orig);
  const right = extractBigrams(next);
  if (!left.size || !right.size) return true;
  let intersection = 0;
  for (const gram of left) {
    if (right.has(gram)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  const jaccard = union > 0 ? intersection / union : 1;
  if (jaccard < 0.72) return false;
  const origLower = orig.toLowerCase();
  const nextLower = next.toLowerCase();
  const addedTerm = (Array.isArray(jdKeywords) ? jdKeywords : [])
    .map((kw) => String(kw || '').trim().toLowerCase())
    .filter((kw) => kw.length >= 2)
    .some((kw) => !origLower.includes(kw) && nextLower.includes(kw));
  return !addedTerm;
}
async function askJson(messages, { maxTokens = 6000, temperature = 0.1 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await chatAgent({
        messages: attempt === 0 ? messages : [...messages, { role: 'user', content: '上次输出不是合法 JSON。请只返回紧凑、可解析的 JSON，不要 Markdown，不要解释。' }],
        temperature, maxTokens, responseFormat: { type: 'json_object' }, timeoutMs: 120000, reasoningEffort: 'low'
      });
      return parseJson(result.content);
    } catch (error) {
      lastError = error;
    }
  }
  throw new AppError(502, 'REWRITE_INVALID_RESPONSE', '简历改写结果无法解析，请重试', { retryable: true, details: { reason: lastError?.code || 'JSON_PARSE' } });
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function updateDraftProgress(ownerId, draftId, percent, label) {
  run('UPDATE resume_rewrite_drafts SET progress_percent = ?, progress_label = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
    [percent, text(label, 240), nowIso(), draftId, ownerId]);
}
async function processRewriteDraft({ ownerId, draftId, resume, app, jd, profile, requirements, blocks, intensity = 'deep' }) {
  try {
    updateDraftProgress(ownerId, draftId, 15, '步骤 1–2 · 正在语义结构化简历与读取完整 JD…');
    let activeLayout = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
    if (!activeLayout.structured_resume) {
      const canonical = await structureResumeWithLlm(resume.text, { format: resume.layout_meta?.format, links: resume.layout_meta?.links || [] });
      if (canonical) {
        run('UPDATE resumes SET structured_json = ? WHERE id = ? AND owner_id = ?', [JSON.stringify(canonical), resume.id, ownerId]);
        activeLayout = { ...activeLayout, structured_resume: canonical };
        blocks = sourceBlocks(resume.text, activeLayout);
      }
    }
    let jdAnalysis;
    let alignments = [];
    let report = {};
    if (process.env.AGENT_FAKE_MODE === 'true') {
      const generated = fakeGeneration(resume, app, profile, blocks);
      jdAnalysis = generated.jd_analysis;
      alignments = generated.alignments;
      report = generated.report;
      updateDraftProgress(ownerId, draftId, 40, '步骤 3–4 · 正在解析 JD 四类要求与整理简历整句…');
      await sleep(80);
      updateDraftProgress(ownerId, draftId, 75, '步骤 5–7 · 正在用 STAR 法则重构并对齐 JD 核心术语…');
      await sleep(80);
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在生成岗位专属草稿与改写报告…');
      await sleep(80);
    } else {
      const stage1 = await askJson([
        { role: 'system', content: `你是 JD 深度结构化分析助手。只输出 JSON：{"jd_analysis":{"hard_requirements":[],"core_competencies":[],"plus_items":[],"other_requirements":[],"keywords":[],"core_keywords":[],"role_terminology":[],"transfer_angles":[],"target_persona":"","gaps":[]}}。要求：hard_requirements 只放明确硬性门槛；core_competencies 放直接决定录用的核心能力；plus_items 放优先/加分项；other_requirements 放沟通、出差等通用要求；core_keywords 放高频核心关键词；role_terminology 放 8–15 个目标岗位高频专业/业务术语；transfer_angles 放 3–5 条如何将候选人经历视角对齐到该岗位的策略建议；target_persona 用一句话概括该岗位需要的核心人才画像。不得编造 JD 没有的内容。` },
        { role: 'user', content: JSON.stringify({ jd: jd.slice(0, 12000), profile: profile ? profilePayload(profile) : null, requirements: text(requirements, 1500) }) }
      ], { maxTokens: 2800, temperature: 0.1 });
      jdAnalysis = normalizeJdAnalysis(stage1.jd_analysis || stage1);
      updateDraftProgress(ownerId, draftId, 40, '步骤 3–4 · 正在解析 JD 四类要求与整理简历整句…');
      const jdKeywords = [...(jdAnalysis.core_keywords || []), ...(jdAnalysis.role_terminology || []), ...(jdAnalysis.keywords || [])];
      const batchSize = 18;
      const batches = [];
      const editable = blocks.filter(editableBlock);
      for (let i = 0; i < editable.length; i += batchSize) batches.push(editable.slice(i, i + batchSize));
      const deepMode = intensity !== 'light';
      for (let i = 0; i < batches.length; i += 1) {
        const batch = batches[i];
        const stage2Messages = [
          { role: 'system', content: '仅改写输入的实习和项目描述小标题与正文。rewritten_text 只返回输入 text 对应的正文，不返回小标题或项目符号；若需优化小标题请放入 rewritten_label（4–12 字精准业务小标题，不含冒号）。每条保持一个段落，保留原有事实、公司、时间、工具及量化数字边界；没有原始指标不得补写。岗位要求不是候选人的事实。' },
          { role: 'system', content: `你是简历深度定向改写助手（${deepMode ? '深度贴合 JD 模式' : '稳健润色模式'}）。只输出 JSON。\n改写红线：绝不编造公司、时间、工具名、量化百分比/人数/金额，绝不虚构未做过的业务。\n核心方法（${deepMode ? 'STAR 法则深度重构强要求' : '适度优化表达并保持原结构'}）：\n1. 用 STAR 法则（Situation/Task 业务背景与目标 → Action 专业动作与方法论 → Result 交付物/推进结果）重组句式，使用强业务动词（主导/统筹/搭建/拆解/推进/闭环）；\n2. 将口语化表达替换为 jd_analysis.role_terminology 中的职场专业术语，围绕 JD 核心要求前置最相关职责；\n3. 若原条目有 label，同步优化 rewritten_label（4–12 字精准业务小标题，不含冒号），直接呼应目标 JD 关键词；\n4. 严禁仅调换语序或改标点的“伪改写”；\n5. 在 matched_jd_keywords 中列出本条实际落地的 1–4 个 JD 关键词/术语。\n四级分类：supported_optimize 突出原文中与 JD 相关的事实；improvable 重构为更专业的表达；needs_user_fact 保持原文并提示核实；unsupported_blocked 不写入正文。\n每个 block_id 只能来自输入。JSON：{"alignments":[{"block_id":"b1","alignment_type":"supported_optimize|improvable|needs_user_fact|unsupported_blocked","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","jd_evidence":"","needs_user_fact":false}],"report":{"keyword_coverage":0,"gaps":[],"risks":[]}}` },
          { role: 'user', content: JSON.stringify({ intensity: deepMode ? 'deep' : 'light', jd: jd.slice(0, 12000), jd_analysis: jdAnalysis, profile: profile ? profilePayload(profile) : null, requirements: text(requirements, 1500), batch: i + 1, total_batches: batches.length, blocks: batch.map((b) => {
            const { body, labelText } = descriptionParts(b.original_text);
            return { block_id: b.block_id, section: b.section, label: labelText, text: body };
          }) }) }
        ];
        let stage2 = await askJson(stage2Messages, { maxTokens: 6000, temperature: 0.25 });
        let alignmentById = new Map((Array.isArray(stage2.alignments) ? stage2.alignments : []).filter(Boolean).map((item) => [item.block_id, item]));
        const businessBlocks = batch.filter((block) => block.kind !== 'heading' && block.original_text.length >= 12);
        const minEffectiveRatio = deepMode ? 0.55 : 0.3;
        const shallowTargets = businessBlocks.filter((block) => {
          const item = alignmentById.get(block.block_id);
          if (!item || !['supported_optimize', 'improvable'].includes(item.alignment_type)) return true;
          return isShallowReorder(descriptionParts(block.original_text).body, item.rewritten_text, jdKeywords);
        });
        const effectiveCount = businessBlocks.length - shallowTargets.length;
        if (businessBlocks.length >= 2 && effectiveCount / businessBlocks.length < minEffectiveRatio) {
          updateDraftProgress(ownerId, draftId, 84, `步骤 5–7 · 质量门禁检测到部分条目改写过浅，正在定向深改（${i + 1}/${batches.length}）…`);
          const targetPayload = shallowTargets.map((b) => ({
            block_id: b.block_id,
            original_label: descriptionParts(b.original_text).labelText,
            original_body: descriptionParts(b.original_text).body
          }));
          const retry = await askJson([
            ...stage2Messages,
            {
              role: 'user',
              content: `质量门禁未通过：以下条目存在“仅调换语序的浅层伪改写”或未有效重构：${JSON.stringify(targetPayload)}。请参考 role_terminology=${JSON.stringify(jdAnalysis.role_terminology)}，对上述 block_id 用 STAR 法则做实质性专业术语替换与句式重构（同步优化 rewritten_label 与 matched_jd_keywords），严禁编造数字或未做过的工具。`
            }
          ], { maxTokens: 6000, temperature: 0.25 });
          for (const item of Array.isArray(retry.alignments) ? retry.alignments : []) {
            if (item?.block_id) alignmentById.set(item.block_id, item);
          }
          if (retry.report) stage2.report = { ...(stage2.report || {}), ...retry.report };
        }
        alignments.push(...batch.map((b) => alignmentById.get(b.block_id)).filter(Boolean).map((item) => ({ ...item, body_only: true })));
        report = { ...report, ...(stage2.report || {}), gaps: [...(report.gaps || []), ...(stage2.report?.gaps || [])].slice(0, 20), risks: [...(report.risks || []), ...(stage2.report?.risks || [])].slice(0, 20) };
        updateDraftProgress(ownerId, draftId, batches.length === 1 ? 75 : Math.min(90, 55 + Math.round(((i + 1) / batches.length) * 35)), `步骤 5–7 · 正在润色实习与项目描述（${i + 1}/${batches.length}）…`);
      }
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在生成岗位专属草稿与改写报告…');
    }
    const built = buildRewriteBlocks(resume.text, alignments, report || {}, activeLayout);
    run(`UPDATE resume_rewrite_drafts SET jd_analysis_json=?, alignment_json=?, blocks_json=?, report_json=?,
      progress_percent=100, progress_label=?, status='ready', updated_at=? WHERE id=? AND owner_id=?`,
    [JSON.stringify(jdAnalysis || {}), JSON.stringify({ alignments, blocked_blocks: built.blocked_blocks, intensity }),
      JSON.stringify(built.blocks), JSON.stringify(built.report), built.report.optimized_count ? '生成完成！' : '未生成有效改写', nowIso(), draftId, ownerId]);
  } catch (error) {
    run("UPDATE resume_rewrite_drafts SET status='failed', progress_percent=100, progress_label=?, error_message=?, updated_at=? WHERE id=? AND owner_id=?",
      ['生成失败：' + (error?.message || '模型暂时不可用'), text(error?.message || '模型暂时不可用', 500), nowIso(), draftId, ownerId]);
  }
}
export function buildRewriteBlocks(resumeText, alignments = [], report = {}, layout = null) {
  const source = sourceBlocks(resumeText, layout);
  const byId = new Map((Array.isArray(alignments) ? alignments : []).map((item) => [String(item?.block_id || ''), item]));
  const blocked = [];
  const needs = [];
  const blocks = source.map((block) => {
    const editable = editableBlock(block);
    const item = editable ? byId.get(block.block_id) || {} : {};
    const hasDelta = Boolean(item.alignment_type);
    let alignment = BLOCK_ALIGNMENTS.has(item.alignment_type) ? item.alignment_type : (hasDelta ? 'improvable' : 'unchanged');
    const validLabel = normalizeValidLabel(item.rewritten_label);
    let rewritten = editable
      ? preserveDescription(
          block,
          text(item.rewritten_text, 4000).replace(/\s*\n\s*/g, ' '),
          item.body_only === true,
          false,
          validLabel || undefined
        )
      : block.original_text;
    if (alignment === 'unsupported_blocked') { blocked.push(block.block_id); rewritten = block.original_text; }
    if (alignment === 'needs_user_fact') { needs.push({ block_id: block.block_id, section: block.section, prompt: text(item.reason || '请补充真实指标或职责', 300) }); rewritten = block.original_text; }
    if (alignment === 'supported_optimize' || alignment === 'improvable') {
      if (rewritten === block.original_text) alignment = 'unchanged';
    }
    const origParts = descriptionParts(block.original_text);
    const curParts = descriptionParts(rewritten);
    const matchedKeywords = Array.isArray(item.matched_jd_keywords)
      ? item.matched_jd_keywords.map((kw) => text(kw, 40)).filter(Boolean).slice(0, 6)
      : [];
    return {
      block_id: block.block_id,
      section: block.section,
      kind: block.kind,
      ...(block.slot ? { slot: block.slot } : {}),
      ...(block.link_url ? { link_url: block.link_url } : {}),
      editable,
      original_text: block.original_text,
      rewritten_text: rewritten,
      ...(editable ? {
        description_prefix: origParts.prefix,
        rewritten_label: curParts.labelText || '',
        matched_jd_keywords: matchedKeywords
      } : {}),
      alignment_type: alignment,
      reason: text(item.reason, 600),
      jd_evidence: text(item.jd_evidence, 600),
      needs_user_fact: alignment === 'needs_user_fact'
    };
  });
  return {
    blocks,
    needs_user_fact: needs,
    blocked_blocks: blocked,
    report: {
      ...report,
      optimized_count: blocks.filter((b) => b.alignment_type === 'supported_optimize').length,
      improvable_count: blocks.filter((b) => b.alignment_type === 'improvable').length,
      needs_user_fact_count: needs.length,
      blocked_count: blocked.length,
      needs_user_fact: needs
    }
  };
}

export async function generateRewriteDraft({ ownerId, resumeId, applicationId, requirements = '', intensity = 'deep' }) {
  const resume = getResume(ownerId, resumeId, { includeText: true });
  if (!resume?.text || resume.text.length < 20) throw new AppError(422, 'RESUME_TEXT_TOO_SHORT', '所选简历文本不足');
  const app = applicationDetail(ownerId, applicationId).data;
  const jd = String(app.jd_text || app.jd_summary || '').trim();
  if (jd.length < 20) throw new AppError(409, 'JD_REQUIRED', '目标岗位缺少完整 JD，请先补充 JD 后再改写');
  const profile = profileForMatch(ownerId);
  const layoutWithStruct = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
  const blocks = sourceBlocks(resume.text, layoutWithStruct);
  if (blocks.some((block) => block.original_text.length > 220 && (COLLAPSED_SECTION_HINT_RE.test(block.original_text) || COLLAPSED_SECTION_HINT_RE.test(block.section)))
    && !blocks.some((block) => block.kind === 'entry')
    && !blocks.some(editableBlock)) {
    throw new AppError(422, 'RESUME_LAYOUT_UNAVAILABLE', '未能从这份简历中识别出清晰的段落与经历边界（常见于图片型或复杂排版 PDF）。建议直接上传原始 Word（.docx），或在简历库点击「修正文本」补充换行后再生成改写。');
  }
  const rewriteIntensity = intensity === 'light' ? 'light' : 'deep';
  const draftId = newId('rwdraft');
  const now = nowIso();
  const proposed = defaultName(resume, app);
  run(`INSERT INTO resume_rewrite_drafts
    (id, owner_id, source_resume_id, application_id, status, jd_analysis_json, alignment_json,
     blocks_json, report_json, proposed_name, progress_percent, progress_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'ready', '{}', '{}', '[]', '{}', ?, 15, ?, ?, ?)`,
  [draftId, ownerId, resume.id, app.id, proposed, '步骤 1–2 · 正在语义结构化简历与读取完整 JD…', now, now]);
  queueMicrotask(() => { void processRewriteDraft({ ownerId, draftId, resume, app, jd, profile, requirements, blocks, intensity: rewriteIntensity }); });
  return getRewriteDraft(ownerId, draftId);
}
function draftProjection(row, { includeRelations = true } = {}) {
  if (!row) return null;
  const resume = includeRelations && row.source_resume_id ? one('SELECT id, filename, status, parent_resume_id FROM resumes WHERE id = ? AND owner_id = ?', [row.source_resume_id, row.owner_id]) : null;
  const app = includeRelations && row.application_id ? one('SELECT id, company_name, job_title, location, status FROM applications WHERE id = ? AND owner_id = ?', [row.application_id, row.owner_id]) : null;
  const blocks = includeRelations ? protectedDraftBlocks(row) : [];
  const report = safeJsonParse(row.report_json, {}) || {};
  if (blocks.length) {
    report.optimized_count = blocks.filter((block) => block.editable && !sameContent(block.original_text, block.rewritten_text)).length;
    report.blocked_count = blocks.filter((block) => block.alignment_type === 'unsupported_blocked').length;
    report.needs_user_fact = blocks.filter((block) => block.needs_user_fact).map((block) => ({
      block_id: block.block_id, section: block.section, prompt: block.reason
    }));
    report.needs_user_fact_count = report.needs_user_fact.length;
  }
  return {
    id: row.id, status: row.status, source_resume_id: row.source_resume_id || null,
    application_id: row.application_id || null, source_resume: resume || null, application: app || null,
    photo: includeRelations && resume ? getResume(row.owner_id, resume.id, { includeText: true }).layout_meta?.photo || null : null,
    jd_analysis: safeJsonParse(row.jd_analysis_json, {}) || {},
    alignment: safeJsonParse(row.alignment_json, {}) || {},
    blocks, report,
    proposed_name: row.proposed_name || '', progress_percent: row.progress_percent == null ? 100 : Number(row.progress_percent), progress_label: row.progress_label || '', result_resume_id: row.result_resume_id || null,
    download_url: row.result_resume_id ? `/api/v1/resumes/${row.result_resume_id}/export.docx` : null,
    error_message: row.error_message || null, created_at: row.created_at, updated_at: row.updated_at
  };
}
function protectedDraftBlocks(row, edits = []) {
  const saved = safeJsonParse(row.blocks_json, []) || [];
  if (!saved.length) return [];
  if (row.status === 'confirmed' && saved.some((block) => typeof block.description_prefix === 'string')) return saved;
  const source = getResume(row.owner_id, row.source_resume_id, { includeText: true });
  const savedBySource = new Map(saved.map((block) => [JSON.stringify([block.section, block.original_text]), block]));
  const savedById = new Map(saved.map((block) => [block.block_id, block]));
  const links = new Map((source.layout_meta?.links || []).map(({ line, url }) => [norm(line), url]));
  const layoutWithStruct = { ...(source.layout_meta || {}), ...(source.structured_resume ? { structured_resume: source.structured_resume } : {}) };
  const base = buildRewriteBlocks(source.text, [], {}, layoutWithStruct).blocks;
  const byId = new Map(edits.map((block) => [block?.block_id, block]));
  return base.map((block) => {
    if (!block.editable) {
      if (block.link_url) return block;
      const url = links.get(norm(block.original_text));
      return block.section === '项目经历' && /^https?:\/\//i.test(url || '') ? { ...block, link_url: url } : block;
    }
    const sameId = savedById.get(block.block_id);
    const prior = sameId?.original_text === block.original_text && sameId?.section === block.section ? sameId
      : savedBySource.get(JSON.stringify([block.section, block.original_text]));
    const edit = byId.get(block.block_id);
    const priorText = prior?.rewritten_text || block.original_text;
    const priorParts = descriptionParts(priorText);
    const origParts = descriptionParts(block.original_text);

    let nextRewritten;
    if (edit) {
      if (typeof edit.description_text === 'string' || edit.rewritten_label !== undefined) {
        const nextLabel = edit.rewritten_label !== undefined
          ? edit.rewritten_label
          : (priorParts.label ? priorParts.labelText : undefined);
        const bodyInput = typeof edit.description_text === 'string' ? edit.description_text : priorParts.body;
        nextRewritten = preserveDescription(block, bodyInput, true, true, nextLabel);
      } else {
        nextRewritten = preserveDescription(block, edit.rewritten_text, false, true);
      }
    } else {
      const priorLabel = prior?.rewritten_label !== undefined
        ? prior.rewritten_label
        : (priorParts.label && priorParts.label !== origParts.label ? priorParts.labelText : undefined);
      nextRewritten = preserveDescription(block, priorParts.body, true, true, priorLabel || undefined);
    }

    const curParts = descriptionParts(nextRewritten);
    return {
      ...block,
      rewritten_text: nextRewritten,
      rewritten_label: curParts.labelText || '',
      matched_jd_keywords: Array.isArray(prior?.matched_jd_keywords) ? prior.matched_jd_keywords : [],
      alignment_type: BLOCK_ALIGNMENTS.has(prior?.alignment_type) ? prior.alignment_type : 'unchanged',
      reason: text(prior?.reason, 600),
      jd_evidence: text(prior?.jd_evidence, 600),
      needs_user_fact: prior?.alignment_type === 'needs_user_fact'
    };
  });
}
function encodeDraftCursor(row) {
  return Buffer.from(`${row.updated_at}\u0000${row.id}`, 'utf8').toString('base64url');
}
function decodeDraftCursor(value) {
  if (!value) return null;
  try {
    const [updatedAt, id] = Buffer.from(String(value), 'base64url').toString('utf8').split('\u0000');
    return updatedAt && id ? { updatedAt, id } : null;
  } catch { return null; }
}
export function listRewriteDrafts(ownerId, { limit = 20, cursor = null, status = 'all' } = {}) {
  const size = Math.max(1, Math.min(50, Number(limit) || 20));
  const at = decodeDraftCursor(cursor);
  const filters = ['owner_id = ?'];
  const params = [ownerId];
  if (['ready', 'confirmed', 'failed'].includes(String(status || ''))) {
    filters.push('status = ?');
    params.push(String(status));
  }
  if (at) {
    filters.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    params.push(at.updatedAt, at.updatedAt, at.id);
  }
  params.push(size + 1);
  const rows = all(`SELECT * FROM resume_rewrite_drafts WHERE ${filters.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?`, params);
  const hasMore = rows.length > size;
  const sliced = rows.slice(0, size);

  const resumeIds = [...new Set(sliced.map((r) => r.source_resume_id).filter(Boolean))];
  const appIds = [...new Set(sliced.map((r) => r.application_id).filter(Boolean))];
  const resumeById = new Map();
  if (resumeIds.length) {
    const ph = resumeIds.map(() => '?').join(',');
    for (const r of all(`SELECT id, filename FROM resumes WHERE owner_id = ? AND id IN (${ph})`, [ownerId, ...resumeIds])) {
      resumeById.set(r.id, { id: r.id, filename: r.filename });
    }
  }
  const appById = new Map();
  if (appIds.length) {
    const ph = appIds.map(() => '?').join(',');
    for (const a of all(`SELECT id, company_name, job_title, location FROM applications WHERE owner_id = ? AND id IN (${ph})`, [ownerId, ...appIds])) {
      appById.set(a.id, { id: a.id, company_name: a.company_name, job_title: a.job_title, location: a.location || null });
    }
  }

  const items = sliced.map((row) => {
    const savedBlocks = safeJsonParse(row.blocks_json, []) || [];
    const report = safeJsonParse(row.report_json, {}) || {};
    const optimizedCount = savedBlocks.length
      ? savedBlocks.filter((b) => b?.editable && !sameContent(b.original_text, b.rewritten_text)).length
      : Number(report.optimized_count || 0);
    return {
      id: row.id,
      status: row.status,
      source_resume_id: row.source_resume_id || null,
      application_id: row.application_id || null,
      source_resume: row.source_resume_id ? (resumeById.get(row.source_resume_id) || null) : null,
      application: row.application_id ? (appById.get(row.application_id) || null) : null,
      optimized_count: optimizedCount,
      result_resume_id: row.result_resume_id || null,
      download_url: row.result_resume_id ? `/api/v1/resumes/${row.result_resume_id}/export.docx` : null,
      proposed_name: row.proposed_name || '',
      progress_percent: row.progress_percent == null ? 100 : Number(row.progress_percent),
      progress_label: row.progress_label || '',
      error_message: row.error_message || null,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  });
  return {
    items,
    page: { has_more: hasMore, next_cursor: hasMore && sliced.length ? encodeDraftCursor(sliced[sliced.length - 1]) : null }
  };
}
export function deleteRewriteDraft(ownerId, id) {
  const row = one('SELECT id FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id || ''), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  run('DELETE FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [row.id, ownerId]);
  return { deleted: true, id: row.id };
}
export function listActiveRewriteDrafts(ownerId) {
  const cutoff = new Date(Date.now() - 10 * 60000).toISOString();
  return all(`SELECT * FROM resume_rewrite_drafts
    WHERE owner_id = ? AND ((status = 'ready' AND COALESCE(progress_percent, 100) < 100) OR updated_at >= ?)
    ORDER BY updated_at DESC LIMIT 10`, [ownerId, cutoff]).map((row) => {
    const { blocks, jd_analysis, report, alignment, ...summary } = draftProjection(row, { includeRelations: false });
    summary.source_resume = row.source_resume_id ? one('SELECT id, filename, status, parent_resume_id FROM resumes WHERE id=? AND owner_id=?', [row.source_resume_id, row.owner_id]) : null;
    summary.application = row.application_id ? one('SELECT id, company_name, job_title, location, status FROM applications WHERE id=? AND owner_id=?', [row.application_id, row.owner_id]) : null;
    return summary;
  });
}
export function getRewriteDraft(ownerId, id) {
  const row = one('SELECT * FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  return draftProjection(row);
}
export function updateRewriteDraft(ownerId, id, body = {}) {
  const row = one('SELECT * FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  if (row.status !== 'ready' || Number(row.progress_percent ?? 100) < 100) throw new AppError(409, 'REWRITE_DRAFT_RUNNING', '简历改写仍在生成中，请稍后编辑');
  const blocks = protectedDraftBlocks(row, Array.isArray(body.blocks) ? body.blocks : []);
  const proposed = body.proposed_name ? text(body.proposed_name, 180) : row.proposed_name;
  run('UPDATE resume_rewrite_drafts SET blocks_json = ?, proposed_name = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
    [JSON.stringify(blocks || safeJsonParse(row.blocks_json, [])), proposed, nowIso(), row.id, ownerId]);
  return getRewriteDraft(ownerId, id);
}
export function confirmRewriteDraft(ownerId, id, body = {}) {
  const row = one('SELECT * FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  if (row.status !== 'ready' || Number(row.progress_percent ?? 100) < 100) throw new AppError(409, 'REWRITE_DRAFT_RUNNING', '简历改写尚未完成，不能保存');
  const source = getResume(ownerId, row.source_resume_id, { includeText: true });
  const app = getApplication(ownerId, row.application_id);
  const blocks = protectedDraftBlocks(row);
  const finalText = blocks.map((block) => block.rewritten_text || block.original_text).join('\n').trim();
  const name = text(body.name || row.proposed_name, 180) || defaultName(source, app || {});
  const photo = source.layout_meta?.photo || null;
  const buffer = generateResumeDocx(finalText, { title: name, blocks, photo });
  verifySingleA4Docx(buffer);
  const optimizedCount = blocks.filter((b) => b.editable && !sameContent(b.original_text, b.rewritten_text)).length;
  return transaction(() => {
    const created = createResumeVersionFromText({
      ownerId, text: finalText, filename: name, parentResumeId: source.id, targetApplicationId: row.application_id,
      setCurrent: body.set_current === true, photo, links: source.layout_meta?.links || [],
      rewriteSummary: {
        source: 'resume_rewrite_workbench',
        draft_id: row.id,
        optimized_count: optimizedCount,
        blocks: blocks.map((b) => ({ block_id: b.block_id, alignment_type: b.alignment_type })),
        report: safeJsonParse(row.report_json, {})
      }
    });
    const docx = writeResumeDocx({ ownerId, resumeId: created.id, buffer });
    run('UPDATE resumes SET export_docx_path = ? WHERE id = ? AND owner_id = ?', [docx.relativePath, created.id, ownerId]);
    run("UPDATE resume_rewrite_drafts SET status='confirmed', result_resume_id=?, blocks_json=?, updated_at=? WHERE id=? AND owner_id=?", [created.id, JSON.stringify(blocks), nowIso(), row.id, ownerId]);
    const stored = getResume(ownerId, created.id);
    return { draft: getRewriteDraft(ownerId, row.id), resume: stored, download_url: `/api/v1/resumes/${created.id}/export.docx` };
  });
}
