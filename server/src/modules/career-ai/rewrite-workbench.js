import { all, getApplication, one, run, transaction } from '../../db.js';
import { AppError, newId, nowIso, safeJsonParse } from '../../util.js';
import { getResume, createResumeVersionFromText } from './service.js';
import { applicationDetail } from '../../domain/ledger.js';
import { profileForMatch, profilePayload } from '../profile/service.js';
import { chatAgent } from '../agent/llm.js';
import { generateResumeDocx, verifySingleA4Docx, writeResumeDocx } from './docx-exporter.js';
import { canonicalToTemplateBlocks, structureResumeWithLlm } from './resume-structurer.js';
import { factBankContextForPrompt, saveFlashAnswersToFactBank } from './fact-bank.js';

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

const AI_SLOP_PHRASES = [
  '深度赋能', '打造抓手', '形成完整闭环', '高度协同', '全链路驱动',
  '展现出色', '赋能业务', '强力抓手', '多维赋能', '生态闭环',
  '底层抓手', '价值最大化', '卓越的'
];
const METRIC_TOKEN_RE = /\d+(?:\.\d+)?\s*(?:%|％|倍|万\+?|千\+?|亿\+?|余?家|款|篇|人|名|天|周|个月|小时|[kKwWmM]\+?)(?![A-Za-z0-9])/g;

const FAKE_JD_DICTIONARY = [
  '数据分析', '用户增长', '用户研究', '业务分析', 'SQL', 'Python', 'A/B测试', 'AB测试',
  '指标体系', '漏斗转化', '留存归因', '数据埋点', '项目复盘', '产品规划', '需求分析',
  '商业化', '项目管理', '跨团队沟通', '游戏策划', '玩法策划', '关卡设计', '数值策划',
  '系统策划', '本地化运营', '海外本地化', '跨境电商', '海外推广', '内容审核', '活动策划',
  'Java', 'Spring Boot', '微服务', 'React', 'TypeScript', 'PyTorch', '机器学习',
  '推荐算法', 'Tableau', 'Excel', 'Figma', '用户访谈', '问卷设计', '私域运营', '社区运营',
  '数据驱动', '合规落地', '供应链', '财务分析'
];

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
const SINGLE_DATE = `(?:\\d{1,2}\\/20\\d{2}|20\\d{2}[./-]\\d{1,2}(?:[./-]\d{1,2})?|20\\d{2}年\\d{1,2}月(?:\\d{1,2}日)?|${EN_MONTH}\\.?\\s+20\\d{2})`;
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
    const expanded = line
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
    && !['heading', 'entry', 'subtitle', 'name', 'contact', 'summary'].includes(block.kind)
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

/* ---------- ATS 关键词覆盖率 & 匹配度分层 ---------- */
function normalizeMatchString(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[＆]/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
function compactMatchString(value) {
  return normalizeMatchString(value).replace(/[\s/\\\-_·]+/g, '');
}
function keywordMatchesText(textValue, keyword) {
  const normKw = normalizeMatchString(keyword);
  if (!normKw || normKw.length < 2) return false;
  const normText = normalizeMatchString(textValue);
  if (!normText) return false;
  if (normText.includes(normKw)) return true;
  const compactKw = compactMatchString(keyword);
  if (compactKw.length >= 2 && compactMatchString(textValue).includes(compactKw)) return true;
  return false;
}

export function extractJdTargetKeywords(jdAnalysis = {}, jdText = '') {
  const seen = new Set();
  const out = [];
  const pushAll = (arr) => {
    for (const item of Array.isArray(arr) ? arr : []) {
      const clean = text(item, 40).replace(/[，。；：、]+$/, '').trim();
      if (!clean || clean.length < 2) continue;
      const key = compactMatchString(clean) || clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= 16) return true;
    }
    return false;
  };
  if (pushAll(jdAnalysis.core_keywords)) return out;
  if (pushAll(jdAnalysis.hard_skills)) return out;
  if (pushAll(jdAnalysis.tools)) return out;
  if (pushAll(jdAnalysis.keywords)) return out;
  if (out.length < 6) pushAll(jdAnalysis.role_terminology);
  if (out.length < 4 && jdText) {
    const matched = FAKE_JD_DICTIONARY.filter((kw) => keywordMatchesText(jdText, kw));
    pushAll(matched);
  }
  return out.slice(0, 16);
}

export function computeAtsCoverage(textOrBlocks, keywords = []) {
  const seen = new Set();
  const uniqueKeywords = [];
  for (const item of Array.isArray(keywords) ? keywords : []) {
    const clean = text(item, 40).trim();
    if (!clean || clean.length < 2) continue;
    const key = compactMatchString(clean) || clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueKeywords.push(clean);
    if (uniqueKeywords.length >= 16) break;
  }
  const matched = [];
  const missing = [];
  const placements = {};
  const isBlocks = Array.isArray(textOrBlocks);
  const contentBlocks = isBlocks
    ? textOrBlocks.filter((b) => b && b.kind !== 'heading' && !b.hidden)
    : [];
  const joinedText = isBlocks
    ? contentBlocks.map((b) => b.rewritten_text || b.original_text || '').join('\n')
    : String(textOrBlocks || '');

  for (const kw of uniqueKeywords) {
    if (isBlocks) {
      const hitIds = contentBlocks
        .filter((b) => keywordMatchesText(b.rewritten_text || b.original_text || '', kw))
        .map((b) => b.block_id)
        .filter(Boolean);
      if (hitIds.length) {
        matched.push(kw);
        placements[kw] = hitIds;
      } else {
        missing.push(kw);
      }
    } else if (keywordMatchesText(joinedText, kw)) {
      matched.push(kw);
      placements[kw] = [];
    } else {
      missing.push(kw);
    }
  }
  const total = uniqueKeywords.length;
  const percent = total ? Math.round((matched.length / total) * 100) : 0;
  return { total, matched, missing, percent, placements };
}

export function resolveMatchTier(beforePercent) {
  const pct = Number(beforePercent) || 0;
  if (pct >= 65) return 'high';
  if (pct >= 35) return 'medium';
  return 'low';
}

/* ---------- 质量门禁：正文独立检查 + 去套话 + 数字零编造 ---------- */
function extractBigrams(value) {
  const clean = String(value || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
  const grams = new Set();
  if (clean.length < 2) {
    if (clean) grams.add(clean);
    return grams;
  }
  for (let i = 0; i < clean.length - 1; i += 1) grams.add(clean.slice(i, i + 2));
  return grams;
}
function bigramJaccard(orig, next) {
  const left = extractBigrams(orig);
  const right = extractBigrams(next);
  if (!left.size || !right.size) return 1;
  let intersection = 0;
  for (const gram of left) {
    if (right.has(gram)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 1;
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
function charBagSimilarity(orig, next) {
  const strip = (v) => String(v || '').replace(/[\s\p{P}]/gu, '').toLowerCase();
  const a = strip(orig);
  const b = strip(next);
  if (!a || !b) return 0;
  const counts = new Map();
  for (const ch of a) counts.set(ch, (counts.get(ch) || 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const c = counts.get(ch) || 0;
    if (c > 0) {
      shared += 1;
      counts.set(ch, c - 1);
    }
  }
  return (2 * shared) / (a.length + b.length);
}
export function isShallowReorder(original, rewritten, jdKeywords = []) {
  const orig = String(original || '').trim();
  const next = String(rewritten || '').trim();
  if (!next || nearlySameText(orig, next)) return true;
  const jaccard = bigramJaccard(orig, next);
  const bagSim = charBagSimilarity(orig, next);
  if (jaccard < 0.72 && bagSim < 0.9) return false;
  const origLower = orig.toLowerCase();
  const nextLower = next.toLowerCase();
  const addedTerm = (Array.isArray(jdKeywords) ? jdKeywords : [])
    .map((kw) => String(kw || '').trim().toLowerCase())
    .filter((kw) => kw.length >= 2)
    .some((kw) => !origLower.includes(kw) && nextLower.includes(kw));
  return !addedTerm;
}

function normalizeMetricToken(token) {
  return String(token || '').replace(/\s+/g, '').replace(/％/g, '%').replace(/\+$/, '').toLowerCase();
}
function extractMetricTokens(textValue) {
  const matches = String(textValue || '').match(METRIC_TOKEN_RE) || [];
  return [...new Set(matches.map((m) => m.trim()).filter(Boolean))];
}

export function evaluateBodyRewriteQuality({
  originalBody,
  rewrittenBody,
  assignedKeywords = [],
  jdKeywords = [],
  allowedFactText = '',
  deepMode = true
} = {}) {
  const orig = String(originalBody || '').trim();
  const next = String(rewrittenBody || '').trim();
  const reasons = [];
  if (!next) {
    return { ok: false, reasons: ['正文为空'], slopHits: [], fabricatedMetrics: [] };
  }
  const assigned = Array.isArray(assignedKeywords) ? assignedKeywords.filter(Boolean) : [];
  const jdList = Array.isArray(jdKeywords) ? jdKeywords.filter(Boolean) : [];
  const combinedKeywords = [...assigned, ...jdList];

  if (isShallowReorder(orig, next, combinedKeywords)) {
    reasons.push('正文未发生实质重构或仅调换语序');
  }

  const hitAssigned = assigned.some((kw) => keywordMatchesText(next, kw));
  const addedJdKw = jdList.some((kw) => !keywordMatchesText(orig, kw) && keywordMatchesText(next, kw));
  const jaccard = bigramJaccard(orig, next);
  if ((assigned.length > 0 || deepMode) && !hitAssigned && !addedJdKw && jaccard >= 0.65) {
    reasons.push('正文未有效落地目标 JD 关键词与业务视角');
  }

  const slopHits = AI_SLOP_PHRASES.filter((phrase) => next.includes(phrase));
  if (slopHits.length >= 2) {
    reasons.push(`正文包含过多空洞 AI 套话（${slopHits.join('、')}）`);
  }

  const normAllowed = normalizeMetricToken(`${orig}\n${allowedFactText}`);
  const fabricatedMetrics = [];
  for (const token of extractMetricTokens(next)) {
    const normToken = normalizeMetricToken(token);
    if (!normToken) continue;
    const numOnly = normToken.match(/^\d+(?:\.\d+)?/)?.[0] || '';
    const isPercent = normToken.endsWith('%');
    const inAllowed = normAllowed.includes(normToken)
      || (isPercent && numOnly && normAllowed.includes(`百分之${numOnly}`));
    if (!inAllowed) fabricatedMetrics.push(token);
  }
  if (fabricatedMetrics.length > 0) {
    reasons.push(`存在原简历及素材库中未提及的量化数字：${fabricatedMetrics.join('、')}`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    slopHits,
    fabricatedMetrics
  };
}

/* ---------- Fake Mode & Deterministic Helpers ---------- */
function fakeJdAnalysis(profile, jd = '') {
  const jdStr = String(jd || '');
  const detected = FAKE_JD_DICTIONARY.filter((kw) => keywordMatchesText(jdStr, kw));
  const hasDataKeywords = detected.some((kw) => ['数据分析', 'SQL', 'Python', '用户增长', '用户研究'].includes(kw));
  const coreKeywords = detected.length
    ? [...new Set([...detected, ...(hasDataKeywords ? ['项目复盘'] : [])])].slice(0, 8)
    : ['用户增长', '数据分析', 'SQL', '项目复盘'];
  const hardSkills = detected.filter((kw) => ['SQL', 'Python', 'Java', 'Spring Boot', 'React', 'TypeScript', 'PyTorch', 'Tableau', 'Excel', 'Figma', '数据分析'].includes(kw));
  const tools = detected.filter((kw) => ['SQL', 'Python', 'Tableau', 'Excel', 'Figma', 'PyTorch', 'A/B测试', 'AB测试'].includes(kw));
  const roleTerms = hasDataKeywords || !detected.length
    ? ['用户分层', '漏斗转化', '留存归因', '指标体系', 'AB测试', '数据埋点', '需求拆解', '增长闭环']
    : [...new Set([...detected, '需求拆解', '业务推进', '跨团队协同', '目标拆解', '复盘迭代'])].slice(0, 10);

  return {
    hard_requirements: ['本科及以上学历'],
    core_competencies: coreKeywords.slice(0, 4),
    plus_items: ['跨团队项目经验'],
    other_requirements: ['跨团队沟通'],
    keywords: coreKeywords,
    core_keywords: coreKeywords,
    hard_skills: hardSkills.length ? hardSkills : coreKeywords.slice(0, 3),
    tools,
    role_terminology: roleTerms,
    transfer_angles: [
      `将过往经历动作重构为目标岗位关注的「${coreKeywords[0] || '核心业务'}」语言`,
      '突出个人项目与素材库中的真实交付成果与方法论'
    ],
    target_persona: `具备${coreKeywords.slice(0, 2).join('与')}落地能力的目标岗位候选人`,
    gaps: profile ? [] : ['求职画像未建立，偏好判断受限']
  };
}

function buildFakeTailoringPlan(blocks, jdAnalysis, matchTier, extendedFactBank = [], includeSummary = null) {
  const targetKeywords = extractJdTargetKeywords(jdAnalysis);
  const editable = blocks.filter(editableBlock);
  const bulletPlans = editable.map((block, index) => {
    const kw1 = targetKeywords[index % Math.max(1, targetKeywords.length)] || jdAnalysis.core_keywords[0] || '业务分析';
    const kw2 = targetKeywords[(index + 1) % Math.max(1, targetKeywords.length)] || '';
    const assigned = [kw1, ...(kw2 && kw2 !== kw1 ? [kw2] : [])];
    const relFacts = extendedFactBank.filter((f) =>
      (f.related_organization && blocks.some((b) => b.kind === 'entry' && b.original_text.includes(f.related_organization)))
      || assigned.some((kw) => keywordMatchesText(`${f.title} ${f.content}`, kw))
    ).slice(0, 2);
    return {
      block_id: block.block_id,
      assigned_keywords: assigned,
      rewrite_angle: matchTier === 'low' ? '跨领域可迁移能力转译' : 'STAR 动作与成果前置',
      relevant_fact_ids: relFacts.map((f) => f.id).filter(Boolean)
    };
  });

  const transferBridges = matchTier !== 'high'
    ? targetKeywords.slice(0, 3).map((kw) => ({
        jd_pillar: kw,
        source_evidence: editable[0] ? descriptionParts(editable[0].original_text).body.slice(0, 40) : '过往项目执行与研究经验',
        bridge_strategy: `将原有执行与调研动作拆解重构为「${kw}」所需的结构化交付`
      }))
    : [];

  const shouldSummary = includeSummary === true || (includeSummary !== false && matchTier !== 'high');
  let summaryText = '';
  if (shouldSummary) {
    const factHighlight = extendedFactBank[0] ? `，结合${String(extendedFactBank[0].title || '').slice(0, 20)}实战沉淀` : '';
    const topKws = targetKeywords.slice(0, 3).join('、') || '业务推进';
    summaryText = `具备扎实跨学科研究与项目落地背景${factHighlight}；围绕${topKws}场景，擅长结构化拆解需求并推动跨团队交付。`.slice(0, 130);
  }

  const skillBlocks = blocks.filter((b) => b.section === '荣誉&技能' && b.kind !== 'heading');
  const sortedSkills = [...skillBlocks].sort((a, b) => {
    const scoreA = targetKeywords.filter((kw) => keywordMatchesText(a.original_text, kw)).length;
    const scoreB = targetKeywords.filter((kw) => keywordMatchesText(b.original_text, kw)).length;
    return scoreB - scoreA;
  });

  return {
    transfer_bridges: transferBridges,
    bullet_plans: bulletPlans,
    summary_text: summaryText,
    reordered_skill_block_ids: sortedSkills.map((b) => b.block_id)
  };
}

function fakeGeneration(resume, application, profile, blocksOverride = null, {
  extendedFactBank = [],
  flashAnswers = [],
  includeSummary = null,
  jd = ''
} = {}) {
  const layoutWithStruct = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
  const blocks = blocksOverride || sourceBlocks(resume.text, layoutWithStruct);
  const jdText = jd || String(application.jd_text || application.jd_summary || '');
  const jdAnalysis = fakeJdAnalysis(profile, jdText);
  const targetKeywords = extractJdTargetKeywords(jdAnalysis, jdText);
  const beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
  const matchTier = resolveMatchTier(beforeCoverage.percent);
  const plan = buildFakeTailoringPlan(blocks, jdAnalysis, matchTier, extendedFactBank, includeSummary);
  const eligible = blocks.filter(editableBlock);
  const forceAllOptimize = matchTier !== 'high' || extendedFactBank.length > 0 || flashAnswers.length > 0;
  const factSnippet = extendedFactBank[0]
    ? String(extendedFactBank[0].content || '').replace(/\s+/g, ' ').trim().slice(0, 48)
    : '';

  const alignments = eligible.slice(0, matchTier === 'high' && !forceAllOptimize ? 3 : eligible.length).map((block, index, list) => {
    const parts = descriptionParts(block.original_text);
    const bulletPlan = plan.bullet_plans.find((p) => p.block_id === block.block_id) || {};
    const assigned = bulletPlan.assigned_keywords || targetKeywords.slice(0, 2);
    const primaryKw = assigned[0] || jdAnalysis.core_keywords[0] || '数据分析';
    const secondaryKw = assigned[1] || jdAnalysis.role_terminology[3] || '指标体系';

    if (list.length === 1 && !forceAllOptimize) {
      return {
        block_id: block.block_id,
        alignment_type: 'needs_user_fact',
        rewritten_label: '',
        rewritten_text: parts.body,
        matched_jd_keywords: [],
        reason: '需要补充真实量化数据',
        jd_evidence: jdText.slice(0, 120),
        needs_user_fact: true,
        body_only: true
      };
    }

    const isOptimize = index === 0 || matchTier !== 'high';
    const isImprovable = !isOptimize && (index === 2 || list.length <= 2 || forceAllOptimize);
    const nextLabel = parts.label
      ? (isOptimize ? `${primaryKw.slice(0, 6)}与${secondaryKw.slice(0, 6)}` : isImprovable ? '业务洞察与方案落地' : '')
      : (matchTier === 'low' ? `${primaryKw.slice(0, 8)}实践` : '');

    let rewrittenBody = parts.body;
    if (isOptimize) {
      const factTail = index === 0 && factSnippet ? `，并融入真实成果（${factSnippet}）` : '';
      rewrittenBody = `围绕目标岗位${primaryKw}与${secondaryKw}要求，重构${parts.body.replace(/[。！]$/, '')}${factTail}，形成可复用的交付与业务复盘。`;
    } else if (isImprovable) {
      rewrittenBody = `基于${jdAnalysis.role_terminology[0] || primaryKw}视角，结合${secondaryKw}方法推进${parts.body.replace(/[。！]$/, '')}。`;
    }

    return {
      block_id: block.block_id,
      alignment_type: isOptimize ? 'supported_optimize' : isImprovable ? 'improvable' : 'needs_user_fact',
      rewritten_label: nextLabel,
      rewritten_text: rewrittenBody,
      matched_jd_keywords: (isOptimize || isImprovable) ? [primaryKw, ...(secondaryKw && secondaryKw !== primaryKw ? [secondaryKw] : [])] : [],
      reason: isOptimize ? '按 STAR 法则重构动作与交付，对齐岗位核心术语' : isImprovable ? '融入目标岗位业务术语' : '需要补充真实量化数据',
      jd_evidence: jdText.slice(0, 120),
      needs_user_fact: !isOptimize && !isImprovable,
      body_only: true
    };
  });

  return {
    jd_analysis: jdAnalysis,
    tailoring_plan: plan,
    alignments,
    before_coverage: beforeCoverage,
    match_tier: matchTier,
    target_keywords: targetKeywords,
    report: {
      match_tier: matchTier,
      ats_before: beforeCoverage,
      transfer_bridges: plan.transfer_bridges,
      fact_bank_used_count: extendedFactBank.length,
      summary_text: plan.summary_text,
      summary_enabled: includeSummary !== false,
      reordered_skill_block_ids: plan.reordered_skill_block_ids,
      gaps: matchTier === 'low' ? ['部分岗位专属硬门槛在原经历中暂缺，未强行编造'] : ['可继续补充更多量化业务结果'],
      risks: ['未补充事实的指标不会写入正文']
    }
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
    hard_skills: list(source.hard_skills, 16),
    tools: list(source.tools, 16),
    role_terminology: list(source.role_terminology, 15),
    transfer_angles: list(source.transfer_angles, 8),
    target_persona: text(source.target_persona, 300),
    gaps: list(source.gaps)
  };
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

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => next());
  await Promise.all(runners);
  return results;
}

function groupEditableByEntry(blocks) {
  const groups = [];
  let currentEntry = null;
  let currentSubtitle = null;
  let currentSection = '项目经历';
  let activeGroup = null;

  const ensureGroup = (section) => {
    if (!activeGroup || activeGroup.section !== section || activeGroup.bullets.length >= 6) {
      activeGroup = {
        section,
        entryBlock: currentEntry,
        subtitleBlock: currentSubtitle,
        bullets: []
      };
      groups.push(activeGroup);
    }
    return activeGroup;
  };

  for (const block of blocks) {
    if (block.kind === 'heading') {
      currentSection = block.section;
      currentEntry = null;
      currentSubtitle = null;
      activeGroup = null;
      continue;
    }
    if (block.kind === 'entry') {
      currentEntry = block;
      currentSubtitle = null;
      activeGroup = {
        section: block.section || currentSection,
        entryBlock: block,
        subtitleBlock: null,
        bullets: []
      };
      groups.push(activeGroup);
      continue;
    }
    if (block.kind === 'subtitle') {
      currentSubtitle = block;
      if (activeGroup && !activeGroup.subtitleBlock) activeGroup.subtitleBlock = block;
      continue;
    }
    if (editableBlock(block)) {
      const grp = ensureGroup(block.section || currentSection);
      grp.bullets.push(block);
    }
  }
  return groups.filter((g) => g.bullets.length > 0);
}

/* ---------- Phase 2: 改写前 30 秒「HR 闪问」 ---------- */
export async function generateFlashQuestions({ ownerId, resumeId, applicationId, requirements = '' }) {
  const resume = getResume(ownerId, resumeId, { includeText: true });
  if (!resume?.text || resume.text.length < 20) throw new AppError(422, 'RESUME_TEXT_TOO_SHORT', '所选简历文本不足');
  const app = applicationDetail(ownerId, applicationId).data;
  const jd = String(app.jd_text || app.jd_summary || '').trim();
  if (jd.length < 20) throw new AppError(409, 'JD_REQUIRED', '目标岗位缺少完整 JD，请先补充 JD 后再改写');
  const profile = profileForMatch(ownerId);
  const factBank = factBankContextForPrompt(ownerId, { maxItems: 25, maxChars: 6000 });

  let jdAnalysis;
  if (process.env.AGENT_FAKE_MODE === 'true') {
    jdAnalysis = fakeJdAnalysis(profile, jd);
  } else {
    const stage1 = await askJson([
      {
        role: 'system',
        content: '你是 JD 关键词拆解助手。只输出 JSON：{"core_keywords":[],"hard_skills":[],"tools":[],"core_competencies":[],"keywords":[],"role_terminology":[]}。要求提取目标岗位最核心的关键词、硬技能与工具，严禁编造 JD 未提及内容。'
      },
      { role: 'user', content: JSON.stringify({ jd: jd.slice(0, 10000), requirements: text(requirements, 1000) }) }
    ], { maxTokens: 1600, temperature: 0.1 });
    jdAnalysis = normalizeJdAnalysis(stage1);
  }

  const targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
  const beforeCoverage = computeAtsCoverage(resume.text, targetKeywords);
  const matchTier = resolveMatchTier(beforeCoverage.percent);

  let questions;
  if (process.env.AGENT_FAKE_MODE === 'true') {
    const missingTop = beforeCoverage.missing[0] || jdAnalysis.core_keywords[0] || '核心业务分析';
    const layoutWithStruct = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
    const blocks = sourceBlocks(resume.text, layoutWithStruct);
    const firstOrg = blocks.find((b) => b.kind === 'entry' && EXPERIENCE.has(b.section))?.original_text?.split(/\s+/)[0] || '';
    questions = [
      {
        id: 'fq1',
        question: '你在过往实习或项目中，主导或参与的业务/数据规模有多大（如处理量级、覆盖用户数或提升幅度）？',
        hint: '填写真实可核验的规模或结果数字，改写时会自动融入对应经历',
        category: 'metric',
        related_organization: firstOrg || null,
        quick_options: ['日均处理 10万+ 数据', '效率提升 30%', '覆盖 5万+ 用户', '暂无具体统计']
      },
      {
        id: 'fq2',
        question: `针对目标岗位关注的「${missingTop}」，你是否在课程、竞赛或项目中实际用过相关方法或工具？`,
        hint: '即便不是正式实习，真实课程项目或比赛经历也能帮你补齐关键词',
        category: 'skill',
        related_organization: null,
        quick_options: ['课程/竞赛做过实战', '自建项目使用过', '做过同类方法调研', '暂未直接接触']
      },
      {
        id: 'fq3',
        question: `投递 ${app.company_name || '目标公司'}「${app.job_title || '该岗位'}」时，你最想重点突出的个人差异化亮点是什么？`,
        hint: '例如跨学科复合背景、难点攻克或快速学习交付案例',
        category: 'highlight',
        related_organization: firstOrg || null,
        quick_options: ['跨团队协同推进落地', '独立负责模块快速上线', '复杂问题结构化拆解']
      }
    ];
  } else {
    const rawQa = await askJson([
      {
        role: 'system',
        content: `你是资深招聘 HR 与简历教练。请根据原简历、目标岗位 JD、改前缺失关键词和用户已沉淀的个人项目素材库（fact_bank），生成恰好 3 道精准、好回答的「30 秒闪问」，用于挖掘简历里没写出来但真实做过的事实。
只输出 JSON：{"questions":[{"id":"fq1","question":"","hint":"","category":"metric|skill|project|experience|highlight","related_organization":null,"quick_options":[]}]}。
铁律：
1. 3 道题分别聚焦：① 原经历未写出的量化规模/业务体量；② 原简历未写但可能做过的跨界课程/项目/工具实战（对齐 missing_keywords）；③ 本次投递最想突出的个人差异化亮点；
2. 绝对不要询问 fact_bank 中已经明确记录过的事实（避免重复提问）；
3. 每题提供 2–4 个贴合语境的简短 quick_options 方便用户一键点选，语言口语化、不空洞。`
      },
      {
        role: 'user',
        content: JSON.stringify({
          company: app.company_name,
          job_title: app.job_title,
          match_tier: matchTier,
          missing_keywords: beforeCoverage.missing,
          resume_text: resume.text.slice(0, 6000),
          jd_excerpt: jd.slice(0, 4000),
          fact_bank: factBank,
          requirements: text(requirements, 800)
        })
      }
    ], { maxTokens: 1800, temperature: 0.25 });

    const VALID_CATS = new Set(['experience', 'project', 'metric', 'skill', 'highlight']);
    questions = (Array.isArray(rawQa?.questions) ? rawQa.questions : []).slice(0, 3).map((q, idx) => ({
      id: text(q?.id, 24) || `fq${idx + 1}`,
      question: text(q?.question, 240) || '补充一条你在这段经历中最具代表性的真实成果或细节？',
      hint: text(q?.hint, 160),
      category: VALID_CATS.has(String(q?.category || '').trim()) ? String(q.category).trim() : 'project',
      related_organization: q?.related_organization ? text(q.related_organization, 80) : null,
      quick_options: (Array.isArray(q?.quick_options) ? q.quick_options : []).map((opt) => text(opt, 40)).filter(Boolean).slice(0, 4)
    }));
  }

  return {
    match_tier: matchTier,
    before_coverage: beforeCoverage,
    missing_keywords: beforeCoverage.missing,
    fact_bank_count: factBank.length,
    questions
  };
}

function sanitizeFlashAnswers(flashAnswers) {
  if (!Array.isArray(flashAnswers)) return [];
  return flashAnswers
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const answer = text(item.answer ?? item.content ?? '', 2000);
      if (!answer) return null;
      return {
        question_id: text(item.question_id || item.id, 40) || null,
        question: text(item.question, 240),
        answer,
        category: text(item.category, 30) || 'project',
        related_organization: item.related_organization ? text(item.related_organization, 80) : null
      };
    })
    .filter(Boolean)
    .slice(0, 12);
}

function mergeExtendedFactBank(factBankItems = [], flashAnswers = []) {
  const seen = new Set();
  const out = [];
  for (const item of factBankItems) {
    if (!item?.content) continue;
    const key = String(item.content).replace(/[\s\p{P}]/gu, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  for (const ans of flashAnswers) {
    const key = String(ans.answer).replace(/[\s\p{P}]/gu, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: ans.question_id || 'flash_inline',
      category: ans.category || 'project',
      title: ans.question || '本次闪问补充',
      content: ans.answer,
      related_organization: ans.related_organization || null
    });
  }
  return out;
}

function filterAllowedSummary(summaryText, allowedFactText) {
  const clean = text(summaryText, 240).replace(/\s*\n\s*/g, ' ').trim();
  if (!clean) return '';
  const normAllowed = normalizeMetricToken(allowedFactText);
  for (const token of extractMetricTokens(clean)) {
    const normToken = normalizeMetricToken(token);
    if (!normAllowed.includes(normToken)) {
      return '';
    }
  }
  return clean;
}

async function processRewriteDraft({
  ownerId,
  draftId,
  resume,
  app,
  jd,
  profile,
  requirements,
  blocks,
  intensity = 'deep',
  flashAnswers = [],
  factBankItems = [],
  includeSummary = null
}) {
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

    const extendedFactBank = mergeExtendedFactBank(factBankItems, flashAnswers);
    const allowedFactText = [
      resume.text,
      ...extendedFactBank.map((f) => `${f.title || ''} ${f.content || ''}`),
      ...flashAnswers.map((a) => a.answer || ''),
      requirements
    ].filter(Boolean).join('\n');

    let jdAnalysis;
    let alignments = [];
    let report = {};
    let targetKeywords = [];

    if (process.env.AGENT_FAKE_MODE === 'true') {
      const generated = fakeGeneration(resume, app, profile, blocks, {
        extendedFactBank,
        flashAnswers,
        includeSummary,
        jd
      });
      jdAnalysis = generated.jd_analysis;
      alignments = generated.alignments;
      report = generated.report;
      targetKeywords = generated.target_keywords;
      updateDraftProgress(ownerId, draftId, 40, '步骤 3–4 · 正在评估 ATS 基线与制定全篇改写施工图…');
      await sleep(60);
      updateDraftProgress(ownerId, draftId, 75, '步骤 5–7 · 正在按经历分段用 STAR/XYZ 法则精写并融入素材库…');
      await sleep(60);
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在运行正文防空改门禁与生成岗位专属草稿…');
      await sleep(60);
    } else {
      // Stage 1: JD 深度解构 + ATS 改前基线
      const stage1 = await askJson([
        {
          role: 'system',
          content: `你是 JD 深度结构化分析助手。只输出 JSON：{"jd_analysis":{"hard_requirements":[],"core_competencies":[],"plus_items":[],"other_requirements":[],"keywords":[],"core_keywords":[],"hard_skills":[],"tools":[],"role_terminology":[],"transfer_angles":[],"target_persona":"","gaps":[]}}。要求：hard_requirements 只放明确硬性门槛；core_competencies 放直接决定录用的核心能力；plus_items 放优先/加分项；other_requirements 放沟通、出差等通用要求；core_keywords 放高频核心关键词；hard_skills 放硬技能；tools 放工具软件；role_terminology 放 8–15 个目标岗位高频专业/业务术语；transfer_angles 放 3–5 条如何将候选人经历视角对齐到该岗位的策略建议；target_persona 用一句话概括该岗位需要的核心人才画像。不得编造 JD 没有的内容。`
        },
        { role: 'user', content: JSON.stringify({ jd: jd.slice(0, 12000), profile: profile ? profilePayload(profile) : null, requirements: text(requirements, 1500) }) }
      ], { maxTokens: 2800, temperature: 0.1 });
      jdAnalysis = normalizeJdAnalysis(stage1.jd_analysis || stage1);
      targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
      const beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
      const matchTier = resolveMatchTier(beforeCoverage.percent);
      const deepMode = intensity !== 'light';

      updateDraftProgress(ownerId, draftId, 38, `步骤 3–4 · 改前匹配度 ${beforeCoverage.percent}%（${matchTier === 'low' ? '跨领域桥接' : matchTier === 'medium' ? '视角重构' : '精准深化'}），正在生成改写施工图…`);

      // Stage 2: 全篇改写施工图（Keyword Allocation + Transfer Bridges + Summary + Skills Reorder）
      const editable = blocks.filter(editableBlock);
      const skillItems = blocks.filter((b) => b.section === '荣誉&技能' && b.kind !== 'heading')
        .map((b) => ({ block_id: b.block_id, text: b.original_text }));
      const planRaw = await askJson([
        {
          role: 'system',
          content: `你是资深职业规划师与简历总设计师。先做全篇《改写施工图》规划，再交由分段写手执行。只输出 JSON：
{
  "transfer_bridges": [{"jd_pillar": "", "source_evidence": "", "bridge_strategy": ""}],
  "bullet_plans": [{"block_id": "b1", "assigned_keywords": [], "rewrite_angle": "", "relevant_fact_ids": []}],
  "summary_text": "",
  "reordered_skill_block_ids": []
}
要求：
1. 若 match_tier 为 low 或 medium，必须产出 2–4 条 transfer_bridges（原能力 → 目标 JD 能力映射），且必须写出 70–130 字的 2 行定向优势摘要 summary_text（直接向 HR 点明复合背景与核心匹配优势，零编造数字/工具）；高重合度若用户要求也可写摘要；
2. 为每条 editable_blocks 明确指派 1–3 个具体 target_keywords 到 assigned_keywords，写出具体 rewrite_angle，并关联最匹配的 extended_fact_bank 条目 ID；
3. 若提供了 skill_items，按与目标 JD 相关性从高到低重排其 block_id 到 reordered_skill_block_ids（仅重排 ID，不得遗漏或新增）；
4. summary_text 严禁编造原简历和素材库以外的任何数字或工具名。`
        },
        {
          role: 'user',
          content: JSON.stringify({
            match_tier: matchTier,
            include_summary: includeSummary,
            before_coverage: beforeCoverage,
            target_keywords: targetKeywords,
            jd_analysis: jdAnalysis,
            extended_fact_bank: extendedFactBank,
            editable_blocks: editable.map((b) => ({
              block_id: b.block_id,
              section: b.section,
              label: descriptionParts(b.original_text).labelText,
              text: descriptionParts(b.original_text).body
            })),
            skill_items: skillItems,
            requirements: text(requirements, 1200)
          })
        }
      ], { maxTokens: 3000, temperature: 0.15 });

      const bulletPlanById = new Map(
        (Array.isArray(planRaw?.bullet_plans) ? planRaw.bullet_plans : [])
          .filter((p) => p?.block_id)
          .map((p) => [p.block_id, p])
      );
      const transferBridges = (Array.isArray(planRaw?.transfer_bridges) ? planRaw.transfer_bridges : [])
        .map((b) => ({
          jd_pillar: text(b?.jd_pillar, 80),
          source_evidence: text(b?.source_evidence, 160),
          bridge_strategy: text(b?.bridge_strategy, 200)
        }))
        .filter((b) => b.jd_pillar && b.bridge_strategy)
        .slice(0, 6);

      const wantSummary = includeSummary !== false && (includeSummary === true || matchTier !== 'high' || Boolean(planRaw?.summary_text));
      const summaryText = wantSummary ? filterAllowedSummary(planRaw?.summary_text || '', allowedFactText) : '';

      const validSkillIds = skillItems.map((s) => s.block_id);
      const rawOrder = Array.isArray(planRaw?.reordered_skill_block_ids) ? planRaw.reordered_skill_block_ids.filter((id) => validSkillIds.includes(id)) : [];
      const missingSkillIds = validSkillIds.filter((id) => !rawOrder.includes(id));
      const reorderedSkillIds = [...new Set([...rawOrder, ...missingSkillIds])];

      // Stage 3: 按经历 Entry 分段精写（并发限流 3 组）
      const entryGroups = groupEditableByEntry(blocks);
      const factById = new Map(extendedFactBank.map((f) => [String(f.id), f]));
      let completedGroups = 0;

      const groupResults = await runWithConcurrency(entryGroups, 3, async (grp) => {
        const entryContext = {
          section: grp.section,
          organization_and_period: grp.entryBlock?.original_text || grp.section,
          role: grp.subtitleBlock?.original_text || '',
          sibling_bullets: grp.bullets.map((b) => b.original_text)
        };
        const groupPayload = grp.bullets.map((b) => {
          const parts = descriptionParts(b.original_text);
          const planItem = bulletPlanById.get(b.block_id) || {};
          const relIds = Array.isArray(planItem.relevant_fact_ids) ? planItem.relevant_fact_ids : [];
          return {
            block_id: b.block_id,
            label: parts.labelText,
            text: parts.body,
            assigned_keywords: Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords.slice(0, 3) : targetKeywords.slice(0, 2),
            rewrite_angle: text(planItem.rewrite_angle, 160) || (matchTier === 'low' ? '跨领域能力迁移' : 'STAR/XYZ 重构'),
            relevant_facts: relIds.map((fid) => factById.get(String(fid))).filter(Boolean)
          };
        });

        const stage3Messages = [
          {
            role: 'system',
            content: '仅改写输入条目对应的正文与小标题。rewritten_text 只返回冒号后的正文内容（不包含小标题或项目符号）；优化后的 4–12 字业务小标题放入 rewritten_label（不含冒号）。'
          },
          {
            role: 'system',
            content: `你是资深中文简历精修专家（当前模式：${deepMode ? '深度定向改写' : '稳健润色'}，匹配度档位：${matchTier}）。只输出 JSON。
铁律与方法：
1. 按 Google XYZ / STAR 法则重构【冒号后的整句正文】，把分配给该条的 assigned_keywords 自然织入动作与方法（Z 环节），严禁只改小标题而正文照抄或仅调换语序！
2. 同步优化 rewritten_label（4–12 字业务小标题，不含冒号），与正文呼应。
3. 充分利用 extended_fact_bank 和 relevant_facts 中用户亲口确认的真实规模、项目与工具细节。
4. 若匹配度为 low（跨领域）：必须执行“去旧行业黑话 → 抽离通用能力 → 转译为目标 JD 职场语言”的三步迁移法，尽力产出高质量贴合版本（不得轻易返回 unchanged）。
5. 中文去 AI 味（Anti-Slop）：严禁使用「${AI_SLOP_PHRASES.join('、')}」等空洞套话，改用具体业务动词与事实。
6. 零编造红线：所有数字、百分比、工具名必须源自「原简历 + extended_fact_bank + 本次闪问回答」，绝不编造。
JSON：{"alignments":[{"block_id":"b1","alignment_type":"supported_optimize|improvable|needs_user_fact|unsupported_blocked","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","jd_evidence":"","needs_user_fact":false}],"gaps":[],"risks":[]}`
          },
          {
            role: 'user',
            content: JSON.stringify({
              match_tier: matchTier,
              entry_context: entryContext,
              jd_analysis: {
                core_competencies: jdAnalysis.core_competencies,
                role_terminology: jdAnalysis.role_terminology,
                transfer_angles: jdAnalysis.transfer_angles,
                target_persona: jdAnalysis.target_persona
              },
              extended_fact_bank: extendedFactBank,
              requirements: text(requirements, 1200),
              blocks: groupPayload
            })
          }
        ];

        const stage3 = await askJson(stage3Messages, { maxTokens: 4200, temperature: 0.25 });
        completedGroups += 1;
        updateDraftProgress(
          ownerId,
          draftId,
          Math.min(82, 45 + Math.round((completedGroups / Math.max(1, entryGroups.length)) * 37)),
          `步骤 5–7 · 正在精写经历分段（${completedGroups}/${entryGroups.length}）…`
        );
        return { grp, stage3, stage3Messages };
      });

      const alignmentById = new Map();
      const allGaps = [];
      const allRisks = [];
      for (const { stage3 } of groupResults) {
        for (const item of Array.isArray(stage3?.alignments) ? stage3.alignments : []) {
          if (item?.block_id) alignmentById.set(item.block_id, item);
        }
        if (Array.isArray(stage3?.gaps)) allGaps.push(...stage3.gaps);
        if (Array.isArray(stage3?.risks)) allRisks.push(...stage3.risks);
      }

      // Stage 4: 正文独立防空改门禁 + 零编造守卫 + 单条定向回炉
      const failedTargets = [];
      for (const block of editable) {
        const origBody = descriptionParts(block.original_text).body;
        const item = alignmentById.get(block.block_id);
        const planItem = bulletPlanById.get(block.block_id) || {};
        const assigned = Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords : [];
        if (!item || !['supported_optimize', 'improvable'].includes(item.alignment_type)) {
          if (matchTier !== 'high' && origBody.length >= 10) {
            failedTargets.push({ block, origBody, assigned, reasons: ['跨领域/中低匹配模式下需尽力产出有效改写，不得轻易跳过'] });
          }
          continue;
        }
        const quality = evaluateBodyRewriteQuality({
          originalBody: origBody,
          rewrittenBody: item.rewritten_text,
          assignedKeywords: assigned,
          jdKeywords: targetKeywords,
          allowedFactText,
          deepMode
        });
        if (!quality.ok) {
          failedTargets.push({ block, origBody, assigned, reasons: quality.reasons, previous: item });
        }
      }

      if (failedTargets.length > 0) {
        updateDraftProgress(ownerId, draftId, 88, `步骤 8 · 质量门禁发现 ${failedTargets.length} 条正文需优化或去编造，正在定向回炉…`);
        const retryPayload = failedTargets.map(({ block, origBody, assigned, reasons }) => ({
          block_id: block.block_id,
          section: block.section,
          original_label: descriptionParts(block.original_text).labelText,
          original_body: origBody,
          assigned_keywords: assigned,
          failure_reasons: reasons
        }));
        try {
          const retryRes = await askJson([
            {
              role: 'system',
              content: `你是严格的简历正文修复专家。针对以下未通过质量门禁的单条经历进行逐条重写。
必须遵守：
1. 必须把 assigned_keywords 自然写入冒号后的正文（rewritten_text），不得只改小标题！
2. 必须使用具体业务动词与事实，禁用「${AI_SLOP_PHRASES.join('、')}」等空洞 AI 套话；
3. 若失败原因包含「量化数字未提及」，必须立即删除编造的数字，只使用原简历或 extended_fact_bank 中真实存在的数据！
只输出 JSON：{"alignments":[{"block_id":"","alignment_type":"supported_optimize|improvable|needs_user_fact","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","jd_evidence":"","needs_user_fact":false}]}`
            },
            {
              role: 'user',
              content: JSON.stringify({
                role_terminology: jdAnalysis.role_terminology,
                extended_fact_bank: extendedFactBank,
                failed_blocks: retryPayload
              })
            }
          ], { maxTokens: 3500, temperature: 0.2 });
          for (const item of Array.isArray(retryRes?.alignments) ? retryRes.alignments : []) {
            if (item?.block_id) alignmentById.set(item.block_id, item);
          }
        } catch { /* fallback check below handles unresolved blocks */ }
      }

      // Final fabrication safety fallback
      for (const block of editable) {
        const item = alignmentById.get(block.block_id);
        if (!item || !['supported_optimize', 'improvable'].includes(item.alignment_type)) continue;
        const origBody = descriptionParts(block.original_text).body;
        const planItem = bulletPlanById.get(block.block_id) || {};
        const guard = evaluateBodyRewriteQuality({
          originalBody: origBody,
          rewrittenBody: item.rewritten_text,
          assignedKeywords: Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords : [],
          jdKeywords: targetKeywords,
          allowedFactText,
          deepMode
        });
        if (guard.fabricatedMetrics.length > 0) {
          alignmentById.set(block.block_id, {
            ...item,
            alignment_type: 'needs_user_fact',
            rewritten_text: origBody,
            needs_user_fact: true,
            reason: `模型尝试补充未经证实的数字（${guard.fabricatedMetrics.join('、')}），已自动拦截并保留原文`
          });
        }
      }

      alignments = editable.map((b) => alignmentById.get(b.block_id)).filter(Boolean).map((item) => ({ ...item, body_only: true }));
      report = {
        match_tier: matchTier,
        ats_before: beforeCoverage,
        transfer_bridges: transferBridges,
        fact_bank_used_count: extendedFactBank.length,
        summary_text: summaryText,
        summary_enabled: includeSummary !== false,
        reordered_skill_block_ids: reorderedSkillIds,
        gaps: [...new Set([...(jdAnalysis.gaps || []), ...allGaps])].slice(0, 12),
        risks: [...new Set(allRisks)].slice(0, 12)
      };
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在生成岗位专属草稿与 ATS 覆盖率报告…');
    }

    const built = buildRewriteBlocks(resume.text, alignments, report || {}, activeLayout);
    if (!targetKeywords.length) {
      targetKeywords = extractJdTargetKeywords(jdAnalysis || {}, jd);
    }
    const activeBlocksForAts = built.report.summary_enabled === false
      ? built.blocks.filter((b) => b.kind !== 'summary' && b.block_id !== 'summary_heading')
      : built.blocks;
    const atsAfter = computeAtsCoverage(activeBlocksForAts, targetKeywords);
    built.report.ats_after = atsAfter;
    built.report.keyword_coverage = atsAfter.percent;
    built.report.target_keywords = targetKeywords;
    if (!built.report.ats_before) {
      built.report.ats_before = computeAtsCoverage(blocks, targetKeywords);
      built.report.match_tier = resolveMatchTier(built.report.ats_before.percent);
    }

    run(`UPDATE resume_rewrite_drafts SET jd_analysis_json=?, alignment_json=?, blocks_json=?, report_json=?,
      progress_percent=100, progress_label=?, status='ready', updated_at=? WHERE id=? AND owner_id=?`,
    [
      JSON.stringify(jdAnalysis || {}),
      JSON.stringify({ alignments, blocked_blocks: built.blocked_blocks, intensity }),
      JSON.stringify(built.blocks),
      JSON.stringify(built.report),
      built.report.optimized_count ? '生成完成！' : '未生成有效改写',
      nowIso(),
      draftId,
      ownerId
    ]);
  } catch (error) {
    run("UPDATE resume_rewrite_drafts SET status='failed', progress_percent=100, progress_label=?, error_message=?, updated_at=? WHERE id=? AND owner_id=?",
      ['生成失败：' + (error?.message || '模型暂时不可用'), text(error?.message || '模型暂时不可用', 500), nowIso(), draftId, ownerId]);
  }
}

function reorderSkillBlocks(blocks, reorderedIds = []) {
  if (!Array.isArray(reorderedIds) || !reorderedIds.length) return blocks;
  const skillIndices = [];
  const skillById = new Map();
  blocks.forEach((b, idx) => {
    if (b.section === '荣誉&技能' && b.kind !== 'heading') {
      skillIndices.push(idx);
      skillById.set(b.block_id, b);
    }
  });
  if (skillIndices.length <= 1) return blocks;
  const ordered = [];
  const used = new Set();
  for (const id of reorderedIds) {
    if (skillById.has(id) && !used.has(id)) {
      ordered.push(skillById.get(id));
      used.add(id);
    }
  }
  for (const idx of skillIndices) {
    const b = blocks[idx];
    if (!used.has(b.block_id)) ordered.push(b);
  }
  const out = [...blocks];
  skillIndices.forEach((idx, pos) => {
    out[idx] = ordered[pos];
  });
  return out;
}

function insertSummaryBlocks(blocks, summaryText) {
  const cleanSummary = text(summaryText, 300).replace(/\s*\n\s*/g, ' ').trim();
  if (!cleanSummary) return blocks;
  let insertAt = 0;
  while (insertAt < blocks.length) {
    const b = blocks[insertAt];
    if (b.kind !== 'heading' && (b.kind === 'name' || b.kind === 'contact' || b.section === '基本信息')) {
      insertAt += 1;
    } else {
      break;
    }
  }
  const summaryHeading = {
    block_id: 'summary_heading',
    section: '核心优势',
    kind: 'heading',
    slot: 'section_heading',
    editable: false,
    original_text: '核心优势',
    rewritten_text: '核心优势',
    alignment_type: 'unchanged',
    reason: '',
    jd_evidence: '',
    needs_user_fact: false
  };
  const summaryBody = {
    block_id: 'summary_body',
    section: '核心优势',
    kind: 'summary',
    slot: 'targeted_summary',
    editable: true,
    original_text: '',
    rewritten_text: cleanSummary,
    description_prefix: '',
    rewritten_label: '',
    matched_jd_keywords: [],
    alignment_type: 'supported_optimize',
    reason: '面向目标岗位提炼的 2 行核心优势摘要',
    jd_evidence: '',
    needs_user_fact: false
  };
  return [...blocks.slice(0, insertAt), summaryHeading, summaryBody, ...blocks.slice(insertAt)];
}

export function buildRewriteBlocks(resumeText, alignments = [], report = {}, layout = null) {
  let source = sourceBlocks(resumeText, layout);
  if (Array.isArray(report?.reordered_skill_block_ids) && report.reordered_skill_block_ids.length) {
    source = reorderSkillBlocks(source, report.reordered_skill_block_ids);
  }
  const byId = new Map((Array.isArray(alignments) ? alignments : []).map((item) => [String(item?.block_id || ''), item]));
  const blocked = [];
  const needs = [];
  let blocks = source.map((block) => {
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

  if (report?.summary_text) {
    blocks = insertSummaryBlocks(blocks, report.summary_text);
  }

  return {
    blocks,
    needs_user_fact: needs,
    blocked_blocks: blocked,
    report: {
      ...report,
      optimized_count: blocks.filter((b) => b.kind !== 'summary' && b.alignment_type === 'supported_optimize').length,
      improvable_count: blocks.filter((b) => b.kind !== 'summary' && b.alignment_type === 'improvable').length,
      needs_user_fact_count: needs.length,
      blocked_count: blocked.length,
      needs_user_fact: needs
    }
  };
}

export async function generateRewriteDraft({
  ownerId,
  resumeId,
  applicationId,
  requirements = '',
  intensity = 'deep',
  flashAnswers = [],
  saveAnswersToBank = true,
  useFactBank = true,
  includeSummary = null
}) {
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

  const sanitizedFlash = sanitizeFlashAnswers(flashAnswers);
  const savedFacts = (saveAnswersToBank !== false && sanitizedFlash.length)
    ? saveFlashAnswersToFactBank(ownerId, sanitizedFlash, { sourceDraftId: draftId })
    : [];
  const factBankItems = useFactBank !== false
    ? factBankContextForPrompt(ownerId, { maxItems: 25, maxChars: 6000 })
    : [];
  const qaContext = {
    flash_answers: sanitizedFlash,
    saved_fact_ids: savedFacts.map((f) => f.id),
    fact_bank_snapshot: factBankItems,
    use_fact_bank: useFactBank !== false,
    include_summary: includeSummary
  };
  const initialSummaryEnabled = includeSummary === false ? 0 : 1;

  run(`INSERT INTO resume_rewrite_drafts
    (id, owner_id, source_resume_id, application_id, status, jd_analysis_json, alignment_json,
     blocks_json, report_json, proposed_name, progress_percent, progress_label, qa_context_json, summary_enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'ready', '{}', '{}', '[]', '{}', ?, 15, ?, ?, ?, ?, ?)`,
  [draftId, ownerId, resume.id, app.id, proposed, '步骤 1–2 · 正在语义结构化简历与读取完整 JD…', JSON.stringify(qaContext), initialSummaryEnabled, now, now]);

  queueMicrotask(() => {
    void processRewriteDraft({
      ownerId,
      draftId,
      resume,
      app,
      jd,
      profile,
      requirements,
      blocks,
      intensity: rewriteIntensity,
      flashAnswers: sanitizedFlash,
      factBankItems,
      includeSummary
    });
  });
  return getRewriteDraft(ownerId, draftId);
}

function draftProjection(row, { includeRelations = true } = {}) {
  if (!row) return null;
  const resume = includeRelations && row.source_resume_id ? one('SELECT id, filename, status, parent_resume_id FROM resumes WHERE id = ? AND owner_id = ?', [row.source_resume_id, row.owner_id]) : null;
  const app = includeRelations && row.application_id ? one('SELECT id, company_name, job_title, location, status FROM applications WHERE id = ? AND owner_id = ?', [row.application_id, row.owner_id]) : null;
  const blocks = includeRelations ? protectedDraftBlocks(row) : [];
  const report = safeJsonParse(row.report_json, {}) || {};
  const summaryEnabled = row.summary_enabled == null ? true : Boolean(row.summary_enabled);
  report.summary_enabled = summaryEnabled;
  const summaryBlock = blocks.find((b) => b.kind === 'summary');
  if (summaryBlock) report.summary_text = summaryBlock.rewritten_text || report.summary_text || '';
  if (blocks.length) {
    report.optimized_count = blocks.filter((block) => block.editable && block.kind !== 'summary' && !sameContent(block.original_text, block.rewritten_text)).length;
    report.blocked_count = blocks.filter((block) => block.alignment_type === 'unsupported_blocked').length;
    report.needs_user_fact = blocks.filter((block) => block.needs_user_fact).map((block) => ({
      block_id: block.block_id, section: block.section, prompt: block.reason
    }));
    report.needs_user_fact_count = report.needs_user_fact.length;
  }
  return {
    id: row.id,
    status: row.status,
    source_resume_id: row.source_resume_id || null,
    application_id: row.application_id || null,
    source_resume: resume || null,
    application: app || null,
    photo: includeRelations && resume ? getResume(row.owner_id, resume.id, { includeText: true }).layout_meta?.photo || null : null,
    jd_analysis: safeJsonParse(row.jd_analysis_json, {}) || {},
    alignment: safeJsonParse(row.alignment_json, {}) || {},
    qa_context: safeJsonParse(row.qa_context_json, null),
    summary_enabled: summaryEnabled,
    blocks,
    report,
    proposed_name: row.proposed_name || '',
    progress_percent: row.progress_percent == null ? 100 : Number(row.progress_percent),
    progress_label: row.progress_label || '',
    result_resume_id: row.result_resume_id || null,
    download_url: row.result_resume_id ? `/api/v1/resumes/${row.result_resume_id}/export.docx` : null,
    error_message: row.error_message || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function protectedDraftBlocks(row, edits = []) {
  const saved = safeJsonParse(row.blocks_json, []) || [];
  if (!saved.length) return [];
  if (row.status === 'confirmed' && !edits.length && saved.some((block) => typeof block.description_prefix === 'string')) return saved;
  const source = getResume(row.owner_id, row.source_resume_id, { includeText: true });
  const savedBySource = new Map(saved.map((block) => [JSON.stringify([block.section, block.original_text]), block]));
  const savedById = new Map(saved.map((block) => [block.block_id, block]));
  const links = new Map((source.layout_meta?.links || []).map(({ line, url }) => [norm(line), url]));
  const layoutWithStruct = { ...(source.layout_meta || {}), ...(source.structured_resume ? { structured_resume: source.structured_resume } : {}) };
  let base = buildRewriteBlocks(source.text, [], {}, layoutWithStruct).blocks;

  // Preserve reordered skill order if saved has skills in a specific order
  const savedSkillIds = saved.filter((b) => b.section === '荣誉&技能' && b.kind !== 'heading').map((b) => b.block_id);
  if (savedSkillIds.length) {
    base = reorderSkillBlocks(base, savedSkillIds);
  }

  // Preserve summary blocks if present in saved
  const savedSummary = saved.find((b) => b.kind === 'summary' || b.block_id === 'summary_body');
  const byId = new Map((Array.isArray(edits) ? edits : []).map((block) => [block?.block_id, block]));
  if (savedSummary) {
    const summaryEdit = byId.get(savedSummary.block_id);
    const nextSummaryText = summaryEdit && typeof summaryEdit.rewritten_text === 'string'
      ? text(summaryEdit.rewritten_text, 400).replace(/\s*\n\s*/g, ' ').trim() || savedSummary.rewritten_text
      : savedSummary.rewritten_text;
    base = insertSummaryBlocks(base, nextSummaryText);
  }

  return base.map((block) => {
    if (block.kind === 'summary') {
      const edit = byId.get(block.block_id);
      const nextText = edit && typeof edit.rewritten_text === 'string'
        ? text(edit.rewritten_text, 400).replace(/\s*\n\s*/g, ' ').trim() || block.rewritten_text
        : block.rewritten_text;
      return { ...block, rewritten_text: nextText };
    }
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
      ? savedBlocks.filter((b) => b?.editable && b?.kind !== 'summary' && !sameContent(b.original_text, b.rewritten_text)).length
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

  const edits = Array.isArray(body.blocks) ? [...body.blocks] : [];
  if (typeof body.summary_text === 'string' && !edits.some((e) => e?.block_id === 'summary_body')) {
    edits.push({ block_id: 'summary_body', rewritten_text: body.summary_text });
  }
  const blocks = protectedDraftBlocks(row, edits);
  const proposed = body.proposed_name ? text(body.proposed_name, 180) : row.proposed_name;
  const nextSummaryEnabled = typeof body.summary_enabled === 'boolean'
    ? (body.summary_enabled ? 1 : 0)
    : (row.summary_enabled == null ? 1 : Number(row.summary_enabled));

  const report = safeJsonParse(row.report_json, {}) || {};
  report.summary_enabled = Boolean(nextSummaryEnabled);
  const summaryBlock = blocks.find((b) => b.kind === 'summary');
  if (summaryBlock) report.summary_text = summaryBlock.rewritten_text;
  const jdAnalysis = safeJsonParse(row.jd_analysis_json, {}) || {};
  const targetKeywords = Array.isArray(report.target_keywords) && report.target_keywords.length
    ? report.target_keywords
    : extractJdTargetKeywords(jdAnalysis);
  if (targetKeywords.length && blocks.length) {
    const activeBlocks = nextSummaryEnabled
      ? blocks
      : blocks.filter((b) => b.kind !== 'summary' && b.block_id !== 'summary_heading');
    report.ats_after = computeAtsCoverage(activeBlocks, targetKeywords);
    report.keyword_coverage = report.ats_after.percent;
  }

  run('UPDATE resume_rewrite_drafts SET blocks_json = ?, report_json = ?, proposed_name = ?, summary_enabled = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
    [JSON.stringify(blocks || safeJsonParse(row.blocks_json, [])), JSON.stringify(report), proposed, nextSummaryEnabled, nowIso(), row.id, ownerId]);
  return getRewriteDraft(ownerId, id);
}
export function confirmRewriteDraft(ownerId, id, body = {}) {
  const row = one('SELECT * FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  if (row.status !== 'ready' || Number(row.progress_percent ?? 100) < 100) throw new AppError(409, 'REWRITE_DRAFT_RUNNING', '简历改写尚未完成，不能保存');
  const source = getResume(ownerId, row.source_resume_id, { includeText: true });
  const app = getApplication(ownerId, row.application_id);
  const blocks = protectedDraftBlocks(row);
  const summaryEnabled = row.summary_enabled == null ? true : Boolean(row.summary_enabled);
  const exportBlocks = summaryEnabled
    ? blocks
    : blocks.filter((block) => block.kind !== 'summary' && block.block_id !== 'summary_heading');
  const finalText = exportBlocks.map((block) => block.rewritten_text || block.original_text).join('\n').trim();
  const name = text(body.name || row.proposed_name, 180) || defaultName(source, app || {});
  const photo = source.layout_meta?.photo || null;
  const buffer = generateResumeDocx(finalText, { title: name, blocks: exportBlocks, photo, summaryEnabled });
  verifySingleA4Docx(buffer);
  const optimizedCount = blocks.filter((b) => b.editable && b.kind !== 'summary' && !sameContent(b.original_text, b.rewritten_text)).length;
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
