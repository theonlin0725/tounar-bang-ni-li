import crypto from 'node:crypto';
import { all, getApplication, one, run, transaction } from '../../db.js';
import { AppError, newId, nowIso, safeJsonParse } from '../../util.js';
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

const AI_SLOP_PHRASES = [
  '深度赋能', '打造抓手', '形成完整闭环', '高度协同', '全链路驱动',
  '展现出色', '赋能业务', '强力抓手', '多维赋能', '生态闭环',
  '底层抓手', '价值最大化', '卓越的'
];
const METRIC_TOKEN_RE = /\d+(?:\.\d+)?\s*(?:%|％|倍|万\+?|千\+?|亿\+?|余?家|款|篇|人|名|天|周|个月|小时|[kKwWmM]\+?)(?![A-Za-z0-9])/g;
const SKILL_SECTIONS = new Set(['荣誉&技能', '专业技能', '个人技能', '技能证书', '技能']);
const HARD_KPI_TOKEN_RE = /\d+(?:\.\d+)?\s*(?:%|％|倍|百万|千万|万元|亿元|美元|万\+?|千\+?|亿\+?|元|RMB|USD|[kKwWmM]\+?)(?![A-Za-z0-9])/g;
const PERF_VERB_NUMBER_RE = /(?:超过|突破|累计|新增|拉新|服务|触达|覆盖|增长|提升|降低|减少|节省|缩短|转化率?|留存率?|营收|销售额?|流水|GMV|DAU|MAU|ROI|CTR|CVR|ARPU|LTV|NPS|准时率|完成率|准确率|满意度|效率|耗时|成本)[^\n，。；！？,.;!?]{0,8}?(\d+(?:\.\d+)?\s*(?:余?家|款|篇|人|名|位|次|条|个|万\+?|千\+?|亿\+?|%|％|倍|天|周|个月|小时|元|万元|亿元|美元)?)/gi;
const PLACEHOLDER_RE = /(?:\[待补[^\]]*\]|【待补[^】]*】|\[待充[^\]]*\]|\[XX%?\]|【XX%?】)/;

const JD_FIT_PROFILES = {
  polish: {
    id: 'polish',
    label: '轻度润色',
    recommended: 30,
    blindMode: false,
    retentionRange: [0.65, 0.85],
    maxOrigRetention: 0.88,
    maxJaccard: 0.82,
    minKwHits: 1,
    requireStarScore: 2,
    temperature: 0.30,
    planTemperature: 0.20,
    retryTemperature: 0.25,
    reasoningEffort: 'none',
    stage2Reasoning: 'none',
    stage3Reasoning: 'none',
    retryReasoning: 'none',
    maxTokensStage2: 12288,
    maxTokensStage3: 8192,
    maxTokensRetry: 8192,
    allowSkillReframe: false
  },
  balanced: {
    id: 'balanced',
    label: '均衡贴合',
    recommended: 50,
    blindMode: false,
    retentionRange: [0.40, 0.62],
    maxOrigRetention: 0.65,
    maxJaccard: 0.55,
    minKwHits: 2,
    requireStarScore: 2,
    temperature: 0.45,
    planTemperature: 0.25,
    retryTemperature: 0.35,
    reasoningEffort: 'none',
    stage2Reasoning: 'none',
    stage3Reasoning: 'none',
    retryReasoning: 'none',
    maxTokensStage2: 12288,
    maxTokensStage3: 8192,
    maxTokensRetry: 8192,
    allowSkillReframe: false
  },
  deep_star: {
    id: 'deep_star',
    label: '深度 STAR 重构',
    recommended: 70,
    blindMode: true,
    retentionRange: [0.22, 0.42],
    maxOrigRetention: 0.40,
    maxJaccard: 0.35,
    minKwHits: 2,
    requireStarScore: 3,
    temperature: 0.65,
    planTemperature: 0.30,
    retryTemperature: 0.45,
    reasoningEffort: 'none',
    stage2Reasoning: 'none',
    stage3Reasoning: 'none',
    retryReasoning: 'none',
    maxTokensStage2: 12288,
    maxTokensStage3: 8192,
    maxTokensRetry: 8192,
    allowSkillReframe: true
  },
  aggressive_jd: {
    id: 'aggressive_jd',
    label: '极致 JD 定制',
    recommended: 85,
    blindMode: true,
    retentionRange: [0.10, 0.32],
    maxOrigRetention: 0.30,
    maxJaccard: 0.24,
    minKwHits: 3,
    requireStarScore: 3,
    temperature: 0.78,
    planTemperature: 0.35,
    retryTemperature: 0.55,
    reasoningEffort: 'none',
    stage2Reasoning: 'none',
    stage3Reasoning: 'none',
    retryReasoning: 'none',
    maxTokensStage2: 12288,
    maxTokensStage3: 8192,
    maxTokensRetry: 8192,
    allowSkillReframe: true
  }
};

/**
 * Resolve rewrite freedom tier and thresholds from a 20..90 slider level (or legacy intensity).
 */
export function resolveJdFitProfile(jdFitLevel, intensity = 'deep') {
  const hasNumeric = jdFitLevel !== null && jdFitLevel !== undefined && jdFitLevel !== ''
    && Number.isFinite(Number(jdFitLevel));
  const level = hasNumeric
    ? Math.max(20, Math.min(90, Math.round(Number(jdFitLevel))))
    : (intensity === 'light' ? 30 : 70);
  const base = level < 40
    ? JD_FIT_PROFILES.polish
    : level < 60
      ? JD_FIT_PROFILES.balanced
      : level < 80
        ? JD_FIT_PROFILES.deep_star
        : JD_FIT_PROFILES.aggressive_jd;
  return { ...base, level };
}

function isSkillBlock(block) {
  return Boolean(block && SKILL_SECTIONS.has(block.section) && block.kind !== 'heading');
}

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
export const SECTION_LABEL_DENY_RE = /^(?:实习经历|项目经历|工作经历|校园经历|科研经历|研究经历|实践经历|相关经历|社团经历|组织经历)(?:[｜|/·\s-].*)?$/;
const SECTION_LABEL_PREFIX_RE = /^(?:实习经历|项目经历|工作经历|校园经历|科研经历|研究经历|实践经历|相关经历|社团经历|组织经历)(?:[｜|/·\s-：:与及和]+)(.+)$/;
export const FIRST_PERSON_ESSAY_RE = /(?:^|[，。；！？、\s])(?:我|我的|本人|行动上|结果上|执行上|在结果上|在行动上|因此我的目标|我的目标是)/;
export const TRAILING_KEYWORD_DUMP_RE = /[，。；、]\s*(?:涉及|涵盖|覆盖|包含|包括|融入|运用到)[^，。；]{3,35}[。；]?$/;
export function normalizeValidLabel(value) {
  if (typeof value !== 'string') return '';
  let clean = text(value, 60).replace(/^[·•●▪◦\-*\s]+/, '').trim();
  if (!clean) return '';
  const stripped = clean.match(SECTION_LABEL_PREFIX_RE);
  if (stripped) clean = stripped[1].trim();
  if (!clean || clean.length > 24 || /[：:]/.test(clean) || SECTION_LABEL_DENY_RE.test(clean)) return '';
  return clean;
}
function sanitizeFirstPersonEssay(value) {
  return String(value || '')
    .replace(/因此我的目标是/g, '围绕')
    .replace(/我的目标是/g, '围绕')
    .replace(/(^|[，。；！？、\s])我们/g, '$1')
    .replace(/(^|[，。；！？、\s])我的/g, '$1')
    .replace(/(^|[，。；！？、\s])本人/g, '$1')
    .replace(/(^|[，。；！？、\s])我(?=[\u4e00-\u9fa5A-Za-z])/g, '$1')
    .replace(/(?:在)?行动上/g, '')
    .replace(/(?:在)?结果上/g, '')
    .replace(/(?:在)?执行上/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
function synthesizeBlindLabel({ item, planItem, targetKeywords = [] }) {
  const candidates = [
    ...(Array.isArray(item?.matched_jd_keywords) ? item.matched_jd_keywords : []),
    ...(Array.isArray(planItem?.assigned_keywords) ? planItem.assigned_keywords : []),
    ...(Array.isArray(targetKeywords) ? targetKeywords : [])
  ].map((value) => normalizeValidLabel(String(value || '')))
    .filter((value, index, list) => value.length >= 2 && list.indexOf(value) === index);
  if (candidates.length >= 2) {
    const combined = `${candidates[0].slice(0, 5)}与${candidates[1].slice(0, 4)}`.slice(0, 10);
    if (combined.length >= 4 && !SECTION_LABEL_DENY_RE.test(combined)) return combined;
  }
  const single = candidates.find((value) => value.length >= 4);
  if (single) return single.slice(0, 10);
  return '业务执行与复盘';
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
  const arrStart = value.indexOf('['); const arrEnd = value.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart && (start < 0 || arrStart < start)) {
    return JSON.parse(value.slice(arrStart, arrEnd + 1));
  }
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
export function origCoverageRatio(orig, next) {
  const left = extractBigrams(orig);
  const right = extractBigrams(next);
  if (!left.size) return 0;
  let shared = 0;
  for (const gram of left) {
    if (right.has(gram)) shared += 1;
  }
  return shared / left.size;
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
export function isShallowReorder(original, rewritten, _jdKeywords = []) {
  const orig = String(original || '').trim();
  const next = String(rewritten || '').trim();
  if (!next || nearlySameText(orig, next)) return true;
  const jaccard = bigramJaccard(orig, next);
  const retention = origCoverageRatio(orig, next);
  const bagSim = charBagSimilarity(orig, next);
  return retention >= 0.78 || jaccard >= 0.72 || bagSim >= 0.88;
}

const STAR_ST_RE = /(?:围绕|针对|面向|基于|结合|为解决|为提升|为改善|为保障|为支撑|应对|聚焦|着眼于|立足|在.{1,16}(?:场景|阶段|背景|项目|周期|业务|环节|期间)|以.{1,16}(?:为目标|为核心|为导向)|(?:痛点|卡点|目标|需求|要求))/;
const STAR_ACTION_RE = /(?:使用|通过|采用|利用|运用|借助|搭建|构建|设计|开发|重构|梳理|拆解|制定|建立|推行|推进|主导|统筹|协同|联动|执行|落地|编写|分析|归因|配置|优化|迭代|开展|组织|完成|对接|跟进|核验|汇总|撰写|策划|调研|访谈)/;
const STAR_RESULT_RE = /(?:提升|提高|增强|改善|优化|降低|减少|缩短|压缩|节省|加速|增长|突破|达到|实现|促成|保障|确保|形成|沉淀|输出|交付|落地|上线|触达|覆盖|累计|转化|留存|准时|按期|可复用|标准化|SOP|看板|闭环|报告|方案|机制|规范)/i;

export function scoreStarStructure(body) {
  const txt = String(body || '').trim();
  if (!txt) return { hasST: false, hasA: false, hasR: false, score: 0 };
  const hasST = STAR_ST_RE.test(txt);
  const hasA = STAR_ACTION_RE.test(txt);
  const hasR = STAR_RESULT_RE.test(txt);
  const score = (hasST ? 1 : 0) + (hasA ? 1 : 0) + (hasR ? 1 : 0);
  return { hasST, hasA, hasR, score };
}

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function parseSimpleChineseNumeral(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  if (/^\d+(?:\.\d+)?$/.test(str)) return str;
  if (str === '十') return '10';
  if (str === '百') return '100';
  let total = 0;
  let current = 0;
  for (const ch of str) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch];
    } else if (ch === '十') {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === '百') {
      total += (current || 1) * 100;
      current = 0;
    } else {
      return null;
    }
  }
  return String(total + current);
}
function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function normalizeFactText(value) {
  return String(value || '')
    .replace(/％/g, '%')
    .replace(/＋/g, '+')
    .replace(/双周/g, '2周')
    .replace(/半(?:个)?月/g, '15天')
    .replace(/百分之(\d+(?:\.\d+)?|[一二两三四五六七八九十百]+)/g, (full, num) => {
      const parsed = parseSimpleChineseNumeral(num);
      return parsed ? `${parsed}%` : full;
    })
    .replace(/([一二两三四五六七八九十百]+)(?=(?:余?[名位人周天日月年小时个套项步端次轮家款篇倍万千亿元]))/g, (full, num) => {
      return parseSimpleChineseNumeral(num) || full;
    })
    .replace(/(\d+(?:\.\d+)?)\s*余?\s*[名位人]/g, '$1人')
    .replace(/(\d+(?:\.\d+)?)\s+([%倍万千亿元周天月年家款篇kwm])/gi, '$1$2')
    .replace(/\s+/g, '')
    .toLowerCase();
}
function normalizeMetricToken(token) {
  return normalizeFactText(token).replace(/\+$/, '');
}
function extractMetricTokens(textValue) {
  const matches = String(textValue || '').match(METRIC_TOKEN_RE) || [];
  return [...new Set(matches.map((m) => m.trim()).filter(Boolean))];
}

const VERIFIED_NUMBER_PHRASE_RE = /[\u4e00-\u9fa5A-Za-z]{0,7}\s*\d+(?:\.\d+)?\s*(?:%|％|倍|万\+?|千\+?|亿\+?|余?家|款|篇|人|名|天|周|个月|小时|[kKwWmM]\+?)[\u4e00-\u9fa5A-Za-z]{0,2}/g;
const VERIFIED_NUMBER_TOKEN_RE = /\d+(?:\.\d+)?\s*(?:%|％|倍|万\+?|千\+?|亿\+?|余?家|款|篇|人|名|天|周|个月|小时|[kKwWmM]\+?)/;

function compactVerifiedNumberPhrase(value) {
  const raw = cleanFactCardText(value, 40);
  if (!raw) return '';
  const token = raw.match(VERIFIED_NUMBER_TOKEN_RE);
  if (!token) return '';
  const start = token.index;
  const end = start + token[0].length;
  let prefix = raw.slice(0, start).replace(/[，。；、,.;]+/g, '');
  let suffix = raw.slice(end).replace(/[，。；、,.;]+/g, '');
  prefix = prefix
    .replace(/^(?:单月|本月|上月|本周|活动期内|期内|累计|共计|实现|完成|推动|带来|其中|以及|并且|并|且)/, '')
    .replace(/(?:保持在|保持|达到|达|为|至|在|约|近)$/, '');
  prefix = prefix.slice(-8);
  suffix = suffix.slice(0, 2);
  return `${prefix}${token[0]}${suffix}`.slice(0, 16);
}

function cleanFactCardText(value, max = 60) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, '')
    .replace(/^[，。；、：:,.;]+/, '')
    .replace(/[，。；、：:,.;]+$/, '')
    .trim()
    .slice(0, max);
}
function asciiFactTokens(value) {
  return (String(value || '').match(/[A-Za-z][A-Za-z0-9.+#/-]{1,24}/g) || []).map((token) => token.trim());
}
function extractVerifiedNumbers(originalBody) {
  const body = String(originalBody || '');
  const seen = new Set();
  const out = [];
  for (const raw of body.match(VERIFIED_NUMBER_PHRASE_RE) || []) {
    const clean = compactVerifiedNumberPhrase(raw) || cleanFactCardText(raw, 12);
    const norm = normalizeFactText(clean);
    if (!clean || !norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}
function filterVerifiedNumbers(rawNumbers, originalBody) {
  const allowed = normalizeFactText(originalBody);
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawNumbers) ? rawNumbers : []) {
    const rawClean = cleanFactCardText(raw, 40);
    if (!rawClean) continue;
    const tokens = rawClean.match(METRIC_TOKEN_RE) || [];
    // Keep a model-extracted phrase only when every metric token in it is
    // already present in the original resume (never invent a number).
    if (!tokens.length || tokens.some((token) => !allowed.includes(normalizeFactText(token)))) continue;
    const clean = compactVerifiedNumberPhrase(rawClean) || cleanFactCardText(rawClean, 12);
    const norm = normalizeFactText(clean);
    if (!clean || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
  }
  return out;
}
function filterVerifiedTools(rawTools, originalBody) {
  const allowedText = normalizeFactText(originalBody);
  const allowedAscii = new Set(asciiFactTokens(originalBody).map((token) => token.toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawTools) ? rawTools : []) {
    const clean = cleanFactCardText(raw, 30);
    if (!clean) continue;
    const norm = normalizeFactText(clean);
    const asciiTokens = asciiFactTokens(clean);
    const verified = asciiTokens.length
      ? asciiTokens.every((token) => allowedAscii.has(token.toLowerCase()))
      : Boolean(norm && allowedText.includes(norm));
    if (!verified || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}
function factCardLimits(fitProfile) {
  if (fitProfile?.id === 'aggressive_jd') return { scenario: 16, action: 24, copy: 0.22 };
  if (fitProfile?.id === 'deep_star') return { scenario: 18, action: 28, copy: 0.34 };
  return { scenario: 22, action: 35, copy: 0.58 };
}
function dropLastClauseOrTrim(value, minLength) {
  const raw = String(value || '').trim();
  const parts = raw.split(/[，、；/]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const joined = parts.slice(0, -1).join('，');
    if (joined.length >= minLength) return joined;
  }
  return raw.slice(0, Math.max(minLength, raw.length - 2));
}
function trimFactCardToLimit(scenario, action, originalBody, limits) {
  let nextScenario = scenario;
  let nextAction = action;
  for (let guard = 0; guard < 24 && origCoverageRatio(originalBody, `${nextScenario}${nextAction}`) > limits.copy; guard += 1) {
    if (nextAction.length > 8) nextAction = dropLastClauseOrTrim(nextAction, 8);
    else if (nextScenario.length > 6) nextScenario = dropLastClauseOrTrim(nextScenario, 6);
    else break;
  }
  return { scenario: nextScenario, action: nextAction };
}
function hasLongOriginalSubstring(cardText, originalBody, minLength = 8) {
  const card = String(cardText || '');
  const original = String(originalBody || '');
  if (card.length < minLength || !original) return false;
  for (let index = 0; index + minLength <= card.length; index += 1) {
    if (original.includes(card.slice(index, index + minLength))) return true;
  }
  return false;
}
function fallbackFactCardText(originalBody, fitProfile) {
  const limits = factCardLimits(fitProfile);
  const body = String(originalBody || '').replace(/^[^：:]{1,10}[：:]\s*/, '').trim();
  if (!body) return { scenario: '', action: '' };
  const clauses = body.split(/[，。；！？,.;!?]/).map((part) => part.trim()).filter(Boolean);
  let scenario = (clauses[0] || body)
    .replace(/^(?:负责|协助|参与|主要|通过|围绕|针对|面向|在)/, '')
    .replace(METRIC_TOKEN_RE, '')
    .trim()
    .slice(0, limits.scenario);
  const actionClauses = clauses.filter((clause) => STAR_ACTION_RE.test(clause));
  let action = (actionClauses.length ? actionClauses.slice(0, 2).join('，') : clauses.slice(0, 2).join('，'))
    .replace(METRIC_TOKEN_RE, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .trim()
    .slice(0, limits.action);
  ({ scenario, action } = trimFactCardToLimit(scenario, action, originalBody, limits));
  if (origCoverageRatio(originalBody, `${scenario}${action}`) > limits.copy
    || hasLongOriginalSubstring(`${scenario}${action}`, originalBody)
    || scenario.length < 4 || action.length < 6) {
    // Last resort: keep only a generic abstract scenario plus action verbs found
    // in the original. No long original noun phrases can leak into Stage 3.
    const verbMatches = body.match(new RegExp(STAR_ACTION_RE.source, 'g')) || [];
    const verbs = [...new Set(verbMatches.map((verb) => verb.trim()).filter((verb) => verb.length >= 2))].slice(0, 3);
    scenario = (fitProfile?.id === 'aggressive_jd' ? '目标业务场景执行复盘' : '业务执行与结果优化').slice(0, limits.scenario);
    action = `${verbs.length ? verbs.join('、') : '执行配置核验'}，执行周期巡检与异常复盘`.slice(0, limits.action);
  }
  return { scenario, action };
}

/**
 * Purify the Stage-2 fact card used by blind Stage-3 writing.
 * A missing, over-long or copy-pasted card is trimmed against a per-tier copy
 * ceiling first, then replaced by a short action skeleton derived from the
 * original sentence while preserving every verifiable number.
 */
export function normalizeFactCard(rawCard, originalBody, fitProfile = null) {
  const fit = fitProfile || resolveJdFitProfile(70);
  const limits = factCardLimits(fit);
  const source = rawCard && typeof rawCard === 'object' ? rawCard : {};
  const original = String(originalBody || '').trim();
  let scenario = cleanFactCardText(source.scenario_abstract, limits.scenario);
  let action = cleanFactCardText(source.action_skeleton, limits.action);
  let cardText = `${scenario}${action}`;
  const tooShort = scenario.length < 4 || action.length < 6;
  const copied = Boolean(original) && (
    origCoverageRatio(original, cardText) > limits.copy
    || hasLongOriginalSubstring(cardText, original)
    || nearlySameText(original, cardText)
  );
  if (!scenario || !action || tooShort || copied) {
    // Prefer trimming the model's own abstraction over throwing it away; only
    // fall back to the code-side skeleton when overlap is still too high or the
    // trimmed text still contains a long copied noun string.
    if (scenario && action) ({ scenario, action } = trimFactCardToLimit(scenario, action, original, limits));
    cardText = `${scenario}${action}`;
    const stillLeaky = Boolean(original) && (
      origCoverageRatio(original, cardText) > limits.copy
      || hasLongOriginalSubstring(cardText, original)
    );
    if (!scenario || !action || scenario.length < 4 || action.length < 6 || stillLeaky) {
      const fallback = fallbackFactCardText(original, fit);
      scenario = fallback.scenario;
      action = fallback.action;
    }
  }
  const numberLimit = fit.id === 'aggressive_jd' ? 2 : (fit.id === 'deep_star' ? 4 : 6);
  const seenNumberTokens = new Set();
  const verifiedNumbers = [
    ...filterVerifiedNumbers(source.verified_numbers, original),
    ...extractVerifiedNumbers(original)
  ].filter((item) => {
    const token = String(item).match(VERIFIED_NUMBER_TOKEN_RE)?.[0];
    const norm = normalizeFactText(token || '');
    if (!norm || seenNumberTokens.has(norm)) return false;
    seenNumberTokens.add(norm);
    return true;
  }).slice(0, numberLimit);
  const verifiedTools = filterVerifiedTools(source.verified_tools, original);
  return {
    scenario_abstract: scenario,
    action_skeleton: action,
    verified_numbers: verifiedNumbers,
    verified_tools: verifiedTools
  };
}

/**
 * Extract fabricated hard KPI/scale metrics not present in allowedFactText,
 * normalizing Chinese numerals and unit synonyms while allowing harmless process counts.
 */
export function extractHardFabricatedMetrics(rewrittenBody, allowedFactText = '') {
  const body = String(rewrittenBody || '');
  if (!body.trim()) return [];
  const candidates = [];
  const seenNorm = new Set();
  const pushCandidate = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    const normTok = normalizeMetricToken(clean);
    if (!normTok || seenNorm.has(normTok)) return;
    seenNorm.add(normTok);
    candidates.push({ raw: clean, normTok });
  };

  for (const m of body.match(HARD_KPI_TOKEN_RE) || []) pushCandidate(m);
  PERF_VERB_NUMBER_RE.lastIndex = 0;
  let match;
  while ((match = PERF_VERB_NUMBER_RE.exec(body)) !== null) {
    if (match[1]) pushCandidate(match[1]);
  }

  const normAllowed = normalizeFactText(allowedFactText);
  const fabricated = [];
  for (const { raw, normTok } of candidates) {
    const exactMatch = new RegExp(`(?<!\\d)${escapeRegExp(normTok)}`).test(normAllowed);
    if (!exactMatch) fabricated.push(raw);
  }
  return fabricated;
}

/**
 * Remove only the specific fabricated metric tokens returned by
 * extractHardFabricatedMetrics (never a blanket HARD_KPI_TOKEN_RE wipe, which
 * would delete legitimate real metrics such as 115% or 20% from the same sentence).
 */
export function stripSpecificMetricTokens(textValue, tokens = []) {
  let out = String(textValue || '');
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const token = String(raw || '').trim();
    if (!token) continue;
    const pat = escapeRegExp(token).replace(/\\ /g, '\\s*').replace(/(?<=\d)(?=[^\d\\])/g, '\\s*');
    if (pat) out = out.replace(new RegExp(pat, 'gi'), '');
  }
  return out;
}

/**
 * Point-strip/soften unverified hard KPI numbers without rolling back the whole STAR rewrite
 * and without introducing placeholders or AI slop phrases.
 */
export function sanitizeFabricatedKpis(rewrittenBody, fabricatedMetrics = []) {
  let out = String(rewrittenBody || '').replace(new RegExp(PLACEHOLDER_RE.source, 'g'), '').trim();
  const list = Array.isArray(fabricatedMetrics) ? fabricatedMetrics.filter(Boolean) : [];
  for (const rawMetric of list) {
    const pat = escapeRegExp(String(rawMetric).trim()).replace(/\\ /g, '\\s*').replace(/(?<=\d)(?=[^\d\\])/g, '\\s*');
    if (!pat) continue;

    out = out
      // 1. Scale/outreach phrases with unit (e.g. 服务 300家 合作伙伴 / 拉新 10万 用户 / 累计触达 5万 名用户)
      .replace(new RegExp(`(?:累计|共|总计)?(服务|触达|覆盖|对接|管理)\\s*(?:了|超|超过|逾|近|约|达|到)?\\s*${pat}\\s*(?:余?[名位个家])?`, 'gi'), '$1相关')
      .replace(new RegExp(`(?:累计|共|总计)?(拉新|新增|获取|吸引)\\s*(?:了|超|超过|逾|近|约|达|到)?\\s*${pat}\\s*(?:余?[名位个家])?`, 'gi'), '有效$1目标')
      // 2. Improvement verbs + metric (e.g. 准时率提升45% / 转化率增长 20% / 效率提升 3倍)
      .replace(new RegExp(`(?:大幅|显著|有效|持续|稳步)?(?:提升|提高|增强|改善|优化|增长|上涨|加快|翻)\\s*(?:了|超|超过|逾|近|约|达|至|到)?\\s*${pat}`, 'gi'), '明显改善')
      // 3. Reduction verbs + metric (e.g. 耗时降低 40% / 成本节省 30万)
      .replace(new RegExp(`(?:大幅|显著|有效|持续|稳步)?(?:降低|减少|缩短|压缩|下降|节省|压降)\\s*(?:了|超|超过|逾|近|约|达|至|到)?\\s*${pat}`, 'gi'), '明显降低')
      // 4. Residual leading preposition + metric (e.g. 突破 500万 / 达 98%)
      .replace(new RegExp(`(?:达|达到|突破|超过|超|逾|约|近|高达|至|到|为)\\s*${pat}`, 'gi'), '')
      // 5. Bare residual metric token
      .replace(new RegExp(pat, 'gi'), '');
  }
  out = out
    .replace(/相关(合作伙伴|客户|企业|用户|团队|商户|项目)/g, '多家$1')
    .replace(/目标(用户|客户|群体|人群)/g, '目标$1')
    .replace(/有效(拉新|新增)目标(?=[，。；、,.!?！？\s]|$)/g, '有效拓展目标用户')
    .replace(/(明显改善|明显降低)(明显改善|明显降低)/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/([，、；])\s*([，。；！？])/g, '$2')
    .replace(/^[，、；\s]+/, '')
    .replace(/\s+([，。；！？])/g, '$1')
    .trim();
  return out;
}

export function evaluateBodyRewriteQuality({
  originalBody,
  rewrittenBody,
  assignedKeywords = [],
  jdKeywords = [],
  allowedFactText = '',
  deepMode = true,
  jdFitLevel = undefined,
  rewrittenLabel = undefined
} = {}) {
  const profile = resolveJdFitProfile(jdFitLevel, deepMode === false ? 'light' : 'deep');
  const orig = String(originalBody || '').trim();
  const next = String(rewrittenBody || '').trim();
  const hardReasons = [];
  const softReasons = [];
  if (!next) {
    return {
      ok: false,
      reasons: ['正文为空'],
      hardReasons: ['正文为空'],
      softReasons: [],
      slopHits: [],
      fabricatedMetrics: [],
      jaccard: 1,
      origRetention: 1,
      star: { hasST: false, hasA: false, hasR: false, score: 0 },
      kwHits: [],
      profileId: profile.id
    };
  }
  const assigned = Array.isArray(assignedKeywords) ? assignedKeywords.filter(Boolean) : [];
  const jdList = Array.isArray(jdKeywords) ? jdKeywords.filter(Boolean) : [];

  const seenKw = new Set();
  const availableKeywords = [];
  for (const kw of [...assigned, ...jdList]) {
    const clean = String(kw || '').trim();
    if (clean.length < 2) continue;
    const key = compactMatchString(clean) || clean.toLowerCase();
    if (seenKw.has(key)) continue;
    seenKw.add(key);
    availableKeywords.push(clean);
  }

  const jaccard = bigramJaccard(orig, next);
  const origRetention = origCoverageRatio(orig, next);
  const star = scoreStarStructure(next);
  const kwHits = availableKeywords.filter((kw) => keywordMatchesText(next, kw));

  if (nearlySameText(orig, next)) {
    hardReasons.push('正文与原文几乎一致，未发生实质重构');
  } else if (orig.length >= 18) {
    if (origRetention > profile.maxOrigRetention + 0.06) {
      hardReasons.push(`原文表层保留率 ${Math.round(origRetention * 100)}% 远超当前档位上限 ${Math.round(profile.maxOrigRetention * 100)}%，请脱离原句句式按 STAR 重构`);
    } else if (origRetention > profile.maxOrigRetention) {
      softReasons.push(`原文表层保留率 ${Math.round(origRetention * 100)}% 超过当前档位上限 ${Math.round(profile.maxOrigRetention * 100)}%，建议进一步重构表达`);
    }
    if (jaccard > profile.maxJaccard + 0.08) {
      hardReasons.push(`改写句式重合度（Jaccard ${Math.round(jaccard * 100)}%）远超当前档位上限 ${Math.round(profile.maxJaccard * 100)}%，请进一步重构表达`);
    } else if (jaccard > profile.maxJaccard) {
      softReasons.push(`改写句式重合度（Jaccard ${Math.round(jaccard * 100)}%）超过当前档位上限 ${Math.round(profile.maxJaccard * 100)}%，建议进一步重构表达`);
    }
  } else if (origRetention > profile.maxOrigRetention && jaccard > profile.maxJaccard) {
    if (origRetention > profile.maxOrigRetention + 0.06 || jaccard > profile.maxJaccard + 0.08) {
      hardReasons.push(`原文表层保留率 ${Math.round(origRetention * 100)}% 超过当前档位上限 ${Math.round(profile.maxOrigRetention * 100)}%，请按 STAR 重构`);
    } else {
      softReasons.push(`原文表层保留率 ${Math.round(origRetention * 100)}% 略超当前档位上限 ${Math.round(profile.maxOrigRetention * 100)}%，建议按 STAR 重构`);
    }
  }

  if (orig.length >= 15 && star.score < profile.requireStarScore) {
    const missing = [];
    if (!star.hasST) missing.push('S/T(背景/目标)');
    if (!star.hasA) missing.push('A(方法/动作)');
    if (!star.hasR) missing.push('R(交付/结果)');
    const starMsg = `STAR 结构不完整（${star.score}/3，要求 ${profile.requireStarScore}/3，缺少 ${missing.join('、')}）`;
    if (star.score < Math.min(2, profile.requireStarScore)) {
      hardReasons.push(starMsg);
    } else {
      softReasons.push(starMsg);
    }
  }

  if (availableKeywords.length > 0) {
    const minNeeded = Math.min(profile.minKwHits, availableKeywords.length);
    if (kwHits.length === 0) {
      hardReasons.push(`正文仅命中 0 个目标 JD 关键词（要求至少 ${minNeeded} 个）`);
    } else if (kwHits.length < minNeeded) {
      softReasons.push(`正文仅命中 ${kwHits.length} 个目标 JD 关键词（要求至少 ${minNeeded} 个）`);
    }
  }

  const slopHits = AI_SLOP_PHRASES.filter((phrase) => next.includes(phrase));
  if (slopHits.length >= 2) {
    hardReasons.push(`正文包含过多空洞 AI 套话（${slopHits.join('、')}）`);
  }

  if (PLACEHOLDER_RE.test(next)) {
    hardReasons.push('正文包含未填充占位符，请改写为可核验的定性业务交付成果');
  }

  if (FIRST_PERSON_ESSAY_RE.test(next)) {
    hardReasons.push('正文包含第一人称或作文腔衔接词（我/我的/本人/行动上/结果上/因此我的目标），必须改为无主语动宾短语的大厂简历书面体');
  }

  if (TRAILING_KEYWORD_DUMP_RE.test(next)) {
    hardReasons.push('正文末尾生硬罗列关键词（涉及/涵盖/包括…），必须将关键词自然融入前文动宾短语且每个分句保持完整动词');
  }

  if (profile.blindMode && rewrittenLabel !== undefined) {
    const cleanLabel = normalizeValidLabel(rewrittenLabel);
    if (!cleanLabel) {
      hardReasons.push('盲写小标题为空或直接使用了实习经历/项目经历/工作经历等板块名，必须写成 4–10 字具体业务能力短语');
    }
  }

  const fabricatedMetrics = extractHardFabricatedMetrics(next, `${orig}\n${allowedFactText}`);
  if (fabricatedMetrics.length > 0) {
    hardReasons.push(`存在原简历中未提及的量化数字：${fabricatedMetrics.join('、')}`);
  }

  const reasons = [...hardReasons, ...softReasons];
  return {
    ok: reasons.length === 0,
    reasons,
    hardReasons,
    softReasons,
    slopHits,
    fabricatedMetrics,
    jaccard,
    origRetention,
    star,
    kwHits,
    profileId: profile.id
  };
}

/* ---------- Rewrite metrics (observability & live acceptance) ---------- */
function roundMetric(value, digits = 3) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}
function buildRewriteMetrics({
  editable,
  alignmentById,
  fitProfile,
  targetKeywords = [],
  allowedFactText = '',
  retryTriggeredCount = 0,
  retryRounds = 0,
  retryFailedBatches = 0,
  stageTimingsMs = null,
  jdCacheHit = false,
  mergedStage12 = false
}) {
  const perBlock = [];
  for (const block of editable) {
    const item = alignmentById.get(block.block_id);
    if (!item) continue;
    const origBody = descriptionParts(block.original_text).body;
    const nextBody = descriptionParts(item.rewritten_text).body;
    const quality = evaluateBodyRewriteQuality({
      originalBody: origBody,
      rewrittenBody: nextBody,
      assignedKeywords: [],
      jdKeywords: targetKeywords,
      allowedFactText,
      jdFitLevel: fitProfile.level
    });
    perBlock.push({
      block_id: block.block_id,
      orig_retention: roundMetric(quality.origRetention),
      jaccard: roundMetric(quality.jaccard),
      star_score: quality.star.score
    });
  }
  const count = perBlock.length;
  const sum = (key) => perBlock.reduce((acc, item) => acc + Number(item[key] || 0), 0);
  const timings = stageTimingsMs && typeof stageTimingsMs === 'object'
    ? {
        stage0: Math.max(0, Math.round(Number(stageTimingsMs.stage0) || 0)),
        stage1_2: Math.max(0, Math.round(Number(stageTimingsMs.stage1_2) || 0)),
        stage3: Math.max(0, Math.round(Number(stageTimingsMs.stage3) || 0)),
        stage4: Math.max(0, Math.round(Number(stageTimingsMs.stage4) || 0)),
        total: Math.max(0, Math.round(Number(stageTimingsMs.total) || 0))
      }
    : { stage0: 0, stage1_2: 0, stage3: 0, stage4: 0, total: 0 };
  return {
    blind_mode: Boolean(fitProfile.blindMode),
    avg_orig_retention: count ? roundMetric(sum('orig_retention') / count) : 0,
    max_orig_retention: count ? roundMetric(Math.max(...perBlock.map((item) => item.orig_retention))) : 0,
    avg_jaccard: count ? roundMetric(sum('jaccard') / count) : 0,
    avg_star_score: count ? roundMetric(sum('star_score') / count) : 0,
    over_retention_count: perBlock.filter((item) => item.orig_retention > fitProfile.maxOrigRetention).length,
    retry_triggered_count: retryTriggeredCount,
    retry_rounds: retryRounds,
    retry_failed_batches: retryFailedBatches,
    stage_timings_ms: timings,
    jd_cache_hit: Boolean(jdCacheHit),
    merged_stage1_2: Boolean(mergedStage12),
    per_block: perBlock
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
  const jdActionPillars = [
    `${coreKeywords[0] || '业务'}策略配置与核对验收`,
    '用户反馈归纳与闭环',
    '数据整理与效果复盘',
    ...(hasDataKeywords ? ['指标体系搭建与AB测试'] : ['跨团队协同与推进落地'])
  ].slice(0, 5);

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
    jd_action_pillars: jdActionPillars,
    transfer_angles: [
      `将过往经历动作重构为目标岗位关注的「${coreKeywords[0] || '核心业务'}」语言`,
      '突出个人项目中的真实交付成果与方法论'
    ],
    target_persona: `具备${coreKeywords.slice(0, 2).join('与')}落地能力的目标岗位候选人`,
    gaps: profile ? [] : ['求职画像未建立，偏好判断受限']
  };
}

function fakeRewriteBodyForProfile({ cleanOrig, fitProfile, primaryKw, secondaryKw, tertiaryKw }) {
  const target = {
    polish: 0.74,
    balanced: 0.53,
    deep_star: 0.33,
    aggressive_jd: 0.20
  }[fitProfile.id] ?? 0.55;
  const prefix = fitProfile.id === 'polish'
    ? `围绕${primaryKw}要求`
    : fitProfile.id === 'balanced'
      ? `围绕${primaryKw}业务目标，借助${secondaryKw}方法`
      : fitProfile.id === 'deep_star'
        ? `围绕${primaryKw}核心目标`
        : `针对目标岗位${primaryKw}与${secondaryKw}核心诉求，统筹${tertiaryKw}全流程`;
  const suffix = {
    polish: '保障流程按期交付',
    balanced: '梳理关键节点并形成清晰的阶段性业务交付',
    deep_star: '拆解关键执行链路并推进跨团队协同，保障方案按期落地并沉淀可复用SOP',
    aggressive_jd: '拆解业务卡点并联动跨团队攻坚，推动交付按期上线并沉淀标准化复盘规范'
  }[fitProfile.id] || '形成可复用的业务交付';
  const buildVariant = (keepRatio) => {
    let kept = '';
    if (keepRatio > 0) {
      const cut = Math.max(0, Math.round(cleanOrig.length * keepRatio));
      let boundary = -1;
      for (const mark of ['，', '。', '；', '、', ' ']) {
        boundary = Math.max(boundary, cleanOrig.lastIndexOf(mark, cut));
      }
      const sliceEnd = boundary >= Math.max(4, cut - 3) ? boundary : cut;
      kept = cleanOrig.slice(0, sliceEnd).replace(/[，。；、,.;\s]+$/, '').trim();
    }
    return kept ? `${prefix}，${kept}，${suffix}。` : `${prefix}，${suffix}。`;
  };
  let best = buildVariant(0);
  let bestDistance = Infinity;
  for (const ratio of [0, 0.15, 0.25, 0.35, 0.5, 0.65, 0.8, 1]) {
    const candidate = buildVariant(ratio);
    const distance = Math.abs(origCoverageRatio(cleanOrig, candidate) - target);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function buildFakeTailoringPlan(blocks, jdAnalysis, matchTier, includeSummary = null, profile = resolveJdFitProfile(70)) {
  const targetKeywords = extractJdTargetKeywords(jdAnalysis);
  const editable = blocks.filter(editableBlock);
  const bulletPlans = editable.map((block, index) => {
    const kw1 = targetKeywords[index % Math.max(1, targetKeywords.length)] || jdAnalysis.core_keywords[0] || '业务分析';
    const kw2 = targetKeywords[(index + 1) % Math.max(1, targetKeywords.length)] || '';
    const kw3 = profile.id === 'aggressive_jd'
      ? (targetKeywords[(index + 2) % Math.max(1, targetKeywords.length)] || '')
      : '';
    const assigned = [...new Set([kw1, kw2, kw3].filter(Boolean))];
    const body = descriptionParts(block.original_text).body;
    return {
      block_id: block.block_id,
      assigned_keywords: assigned,
      rewrite_angle: matchTier === 'low' ? '跨领域可迁移能力转译' : `STAR 重构（${profile.label}）`,
      jd_relevance: matchTier === 'low' ? 'low' : 'high',
      ...(profile.blindMode ? { fact_card: normalizeFactCard({}, body, profile) } : {})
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
    const topKws = targetKeywords.slice(0, 3).join('、') || '业务推进';
    summaryText = `具备扎实跨学科研究与项目落地背景；围绕${topKws}场景，擅长结构化拆解需求并推动跨团队交付。`.slice(0, 130);
  }

  const skillBlocks = blocks.filter(isSkillBlock);
  const sortedSkills = [...skillBlocks].sort((a, b) => {
    const scoreA = targetKeywords.filter((kw) => keywordMatchesText(a.original_text, kw)).length;
    const scoreB = targetKeywords.filter((kw) => keywordMatchesText(b.original_text, kw)).length;
    return scoreB - scoreA;
  });

  const rewrittenSkills = profile.allowSkillReframe
    ? sortedSkills.map((b) => {
        const parts = descriptionParts(b.original_text);
        if (parts.labelText) return null;
        return {
          block_id: b.block_id,
          rewritten_text: `${parts.bulletMarker}岗位匹配技能：${parts.body}`
        };
      }).filter(Boolean)
    : [];

  return {
    transfer_bridges: transferBridges,
    bullet_plans: bulletPlans,
    summary_text: summaryText,
    reordered_skill_block_ids: sortedSkills.map((b) => b.block_id),
    rewritten_skills: rewrittenSkills
  };
}

function fakeGeneration(resume, application, profile, blocksOverride = null, {
  includeSummary = null,
  jd = '',
  jdFitLevel = undefined,
  intensity = 'deep'
} = {}) {
  const fitProfile = resolveJdFitProfile(jdFitLevel, intensity);
  const layoutWithStruct = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };
  const blocks = blocksOverride || sourceBlocks(resume.text, layoutWithStruct);
  const jdText = jd || String(application.jd_text || application.jd_summary || '');
  const jdAnalysis = fakeJdAnalysis(profile, jdText);
  const targetKeywords = extractJdTargetKeywords(jdAnalysis, jdText);
  const beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
  const matchTier = resolveMatchTier(beforeCoverage.percent);
  const plan = buildFakeTailoringPlan(blocks, jdAnalysis, matchTier, includeSummary, fitProfile);
  const eligible = blocks.filter(editableBlock);
  const forceAllOptimize = matchTier !== 'high';

  const alignments = eligible.slice(0, matchTier === 'high' && !forceAllOptimize ? 3 : eligible.length).map((block, index, list) => {
    const parts = descriptionParts(block.original_text);
    const bulletPlan = plan.bullet_plans.find((p) => p.block_id === block.block_id) || {};
    const assigned = bulletPlan.assigned_keywords || targetKeywords.slice(0, 2);
    const primaryKw = assigned[0] || jdAnalysis.core_keywords[0] || '数据分析';
    const secondaryKw = assigned[1] || jdAnalysis.role_terminology[3] || '指标体系';
    const tertiaryKw = assigned[2] || jdAnalysis.role_terminology[0] || secondaryKw;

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
      : (matchTier === 'low' || fitProfile.id === 'deep_star' || fitProfile.id === 'aggressive_jd' ? `${primaryKw.slice(0, 8)}实践` : '');

    let rewrittenBody = parts.body;
    const cleanOrig = parts.body.replace(/[。！]$/, '');
    if (isOptimize || isImprovable) {
      rewrittenBody = fakeRewriteBodyForProfile({
        cleanOrig,
        fitProfile,
        primaryKw,
        secondaryKw,
        tertiaryKw
      });
    }

    return {
      block_id: block.block_id,
      alignment_type: isOptimize ? 'supported_optimize' : isImprovable ? 'improvable' : 'needs_user_fact',
      rewritten_label: nextLabel,
      rewritten_text: rewrittenBody,
      matched_jd_keywords: (isOptimize || isImprovable)
        ? [...new Set([primaryKw, secondaryKw, ...(fitProfile.id === 'aggressive_jd' ? [tertiaryKw] : [])].filter(Boolean))]
        : [],
      reason: isOptimize
        ? `按 STAR 法则重构动作与交付（${fitProfile.label} ${fitProfile.level}%），对齐岗位核心术语`
        : isImprovable
          ? `融入目标岗位业务术语（${fitProfile.label} ${fitProfile.level}%）`
          : '需要补充真实量化数据',
      jd_evidence: jdText.slice(0, 120),
      needs_user_fact: !isOptimize && !isImprovable,
      body_only: true
    };
  });

  const allowedFactText = [resume.text].filter(Boolean).join('\n');
  const rewrittenSkills = fitProfile.allowSkillReframe
    ? sanitizeRewrittenSkills(plan.rewritten_skills, blocks.filter(isSkillBlock), allowedFactText)
    : [];
  const fakeAlignmentById = new Map(alignments.map((item) => [item.block_id, item]));
  const rewriteMetrics = buildRewriteMetrics({
    editable: blocks.filter((block) => editableBlock(block) && fakeAlignmentById.has(block.block_id)),
    alignmentById: fakeAlignmentById,
    fitProfile,
    targetKeywords,
    allowedFactText
  });

  return {
    jd_analysis: jdAnalysis,
    tailoring_plan: plan,
    alignments,
    before_coverage: beforeCoverage,
    match_tier: matchTier,
    target_keywords: targetKeywords,
    report: {
      jd_fit_level: fitProfile.level,
      jd_fit_tier: { id: fitProfile.id, label: fitProfile.label },
      match_tier: matchTier,
      ats_before: beforeCoverage,
      rewrite_metrics: rewriteMetrics,
      transfer_bridges: plan.transfer_bridges,
      summary_text: plan.summary_text,
      summary_enabled: includeSummary !== false,
      reordered_skill_block_ids: plan.reordered_skill_block_ids,
      rewritten_skills: rewrittenSkills,
      gaps: matchTier === 'low' ? ['部分岗位专属硬门槛在原经历中暂缺，未强行编造'] : ['可继续补充更多量化业务结果'],
      risks: ['未补充事实的指标不会写入正文']
    }
  };
}

const JD_ANALYSIS_CACHE_MAX = 100;
const JD_ANALYSIS_CACHE_TTL_MS = 30 * 60 * 1000;
const jdAnalysisCache = new Map();

export function clearJdAnalysisCache() {
  jdAnalysisCache.clear();
}

function buildJdCacheKey(jd, requirements, profile) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      jd: String(jd || '').slice(0, 12000),
      requirements: text(requirements, 1500),
      profile: profile ? profilePayload(profile) : null
    }))
    .digest('hex');
}

function getCachedJdAnalysis(cacheKey) {
  const entry = jdAnalysisCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > JD_ANALYSIS_CACHE_TTL_MS) {
    jdAnalysisCache.delete(cacheKey);
    return null;
  }
  return structuredClone(entry.jdAnalysis);
}

function setCachedJdAnalysis(cacheKey, jdAnalysis) {
  if (!jdAnalysis) return;
  if (jdAnalysisCache.has(cacheKey)) {
    jdAnalysisCache.delete(cacheKey);
  } else if (jdAnalysisCache.size >= JD_ANALYSIS_CACHE_MAX) {
    const oldestKey = jdAnalysisCache.keys().next().value;
    if (oldestKey !== undefined) jdAnalysisCache.delete(oldestKey);
  }
  jdAnalysisCache.set(cacheKey, { jdAnalysis: structuredClone(jdAnalysis), cachedAt: Date.now() });
}

function normalizeJdAnalysis(value) {
  const source = value && typeof value === 'object' ? value : {};
  const list = (v, max = 12) => (Array.isArray(v) ? v : []).map((item) => text(item, 300)).filter(Boolean).slice(0, max);
  const roleTerminology = list(source.role_terminology, 15);
  const actionPillars = list(source.jd_action_pillars, 6);
  return {
    hard_requirements: list(source.hard_requirements),
    core_competencies: list(source.core_competencies),
    plus_items: list(source.plus_items),
    other_requirements: list(source.other_requirements),
    keywords: list(source.keywords, 24),
    core_keywords: list(source.core_keywords, 24),
    hard_skills: list(source.hard_skills, 16),
    tools: list(source.tools, 16),
    role_terminology: roleTerminology,
    jd_action_pillars: actionPillars.length ? actionPillars : roleTerminology.slice(0, 4),
    transfer_angles: list(source.transfer_angles, 8),
    target_persona: text(source.target_persona, 300),
    gaps: list(source.gaps)
  };
}

async function askJson(messages, { maxTokens = 6000, temperature = 0.1, reasoningEffort = 'low' } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await chatAgent({
        messages: attempt === 0 ? messages : [...messages, { role: 'user', content: '上次输出不是合法 JSON。请只返回紧凑、可解析的 JSON，不要 Markdown，不要解释。' }],
        temperature, maxTokens, responseFormat: { type: 'json_object' }, timeoutMs: 120000, reasoningEffort
      });
      return parseJson(result.content);
    } catch (error) {
      lastError = error;
    }
  }
  throw new AppError(502, 'REWRITE_INVALID_RESPONSE', '简历改写结果无法解析，请重试', { retryable: true, details: { reason: lastError?.code || 'JSON_PARSE' } });
}
const cancelledDraftIds = new Set();
const inFlightDraftIds = new Set();
function isDraftCancelled(ownerId, draftId) {
  if (!draftId) return true;
  if (cancelledDraftIds.has(draftId)) return true;
  return !one('SELECT 1 FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [draftId, ownerId]);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function updateDraftProgress(ownerId, draftId, percent, label) {
  if (isDraftCancelled(ownerId, draftId)) return;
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

export function chunkArray(items, size = 2) {
  const list = Array.isArray(items) ? items : [];
  const width = Math.max(1, Math.floor(Number(size) || 1));
  const out = [];
  for (let index = 0; index < list.length; index += width) out.push(list.slice(index, index + width));
  return out;
}

function groupEditableByEntry(blocks, maxPerGroup = 3) {
  const groups = [];
  let currentEntry = null;
  let currentSubtitle = null;
  let currentSection = '项目经历';
  let activeGroup = null;

  const ensureGroup = (section) => {
    if (!activeGroup || activeGroup.section !== section || activeGroup.bullets.length >= maxPerGroup) {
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

export function filterAllowedSummary(summaryText, allowedFactText = '') {
  const clean = text(summaryText, 240).replace(/\s*\n\s*/g, ' ').replace(new RegExp(PLACEHOLDER_RE.source, 'g'), '').trim();
  if (!clean) return '';
  const fabricated = extractHardFabricatedMetrics(clean, allowedFactText);
  if (fabricated.length === 0) return clean;
  const sanitized = sanitizeFabricatedKpis(clean, fabricated);
  if (!sanitized || sanitized.length < 12) return '';
  return extractHardFabricatedMetrics(sanitized, allowedFactText).length === 0 ? sanitized : '';
}

function sanitizeRewrittenSkills(rawSkills, skillBlocks, allowedFactText) {
  if (!Array.isArray(rawSkills) || !skillBlocks.length) return [];
  const blockById = new Map(skillBlocks.map((b) => [b.block_id, b]));
  const allowedAscii = new Set(
    (String(allowedFactText || '').match(/[A-Za-z][A-Za-z0-9.+#/-]{1,24}/g) || [])
      .map((t) => t.toLowerCase())
  );
  const genericTags = new Set(['sop', 'kpi', 'okr', 'jd']);
  const out = [];
  const seen = new Set();
  for (const item of rawSkills) {
    const id = String(item?.block_id || '').trim();
    const block = blockById.get(id);
    if (!block || seen.has(id)) continue;
    const candidate = text(item?.rewritten_text, 300).replace(/\s*\n\s*/g, ' ').trim();
    if (!candidate || sameContent(candidate, block.original_text)) continue;
    if (PLACEHOLDER_RE.test(candidate)) continue;
    if (extractHardFabricatedMetrics(candidate, allowedFactText).length > 0) continue;
    if (AI_SLOP_PHRASES.some((p) => candidate.includes(p))) continue;
    const asciiTokens = candidate.match(/[A-Za-z][A-Za-z0-9.+#/-]{1,24}/g) || [];
    const hasUnverifiedTool = asciiTokens.some((tok) => {
      const lower = tok.toLowerCase();
      return !allowedAscii.has(lower) && !genericTags.has(lower);
    });
    if (hasUnverifiedTool) continue;
    seen.add(id);
    out.push({ block_id: id, rewritten_text: candidate });
  }
  return out;
}

function stage3FewShotPrompt(fitProfile) {
  if (fitProfile.id === 'deep_star' || fitProfile.id === 'aggressive_jd') {
    return `标杆范例（${fitProfile.label} · 35字原文 → 完整STAR重构，保留100%真实事实但表层重合度约30%–40%）：
- 输入原句："跨国运营和卡点对齐：负责多国家业务沟通和推进上线"
- fact_core："多国家业务沟通、识别并对齐上线卡点、推进跨国业务上线"
- star_draft：{"s_t":"面向多国家业务并行上线期的跨区域协同复杂度与卡点风险","a":"建立跨区域业务沟通与上线卡点排查机制，联动相关方拆解交付节点并对齐进度","r":"保障各区域业务按期上线并沉淀可复用跨团队协同规范"}
- rewritten_label："跨区域协同与上线推进"
- rewritten_text："面向多国家业务并行上线期的协同挑战，建立跨区域沟通与卡点排查机制，联动相关团队拆解交付节点并对齐合规进度，保障各区域业务按期上线并沉淀可复用协同规范。"
注：原句无量化数字时，R 环节采用可核验的定性业务交付与流程成果（方案 A），严禁插入 [待补数据] 占位符，严禁编造任何百分比/金额/拉新数字！`;
  }
  if (fitProfile.id === 'balanced') {
    return `标杆范例（均衡贴合 · 保留约45%–65%核心表述并补齐STAR）：
- 输入原句："使用 SQL 整理日常业务指标并输出周报。"
- fact_core："使用 SQL 整理日常业务指标、输出周报"
- star_draft：{"s_t":"针对日常业务监控需求","a":"使用 SQL 梳理核心指标口径并按周期输出业务周报","r":"支撑团队及时追踪业务波动并形成规范报表交付"}
- rewritten_label："指标梳理与周报体系"
- rewritten_text："针对日常业务监控需求，使用 SQL 梳理核心指标口径并按周期输出业务周报，支撑团队及时追踪关键波动并沉淀规范交付机制。"`;
  }
  return `标杆范例（轻度润色 · 保留约65%–85%原句表述，微调流畅度与JD术语）：
- 输入原句："负责活动策划与用户调研，整理访谈反馈。"
- fact_core："负责活动策划、用户调研、整理访谈反馈"
- star_draft：{"s_t":"围绕活动推进与用户需求收集","a":"负责活动策划与用户调研并系统整理访谈反馈","r":"为后续方案迭代提供清晰参考"}
- rewritten_label："活动策划与用户调研"
- rewritten_text："围绕目标用户需求，负责活动策划与用户调研并系统整理访谈反馈，为方案优化提供可落地参考。"`;
}

function stage3BlindFewShotPrompt(fitProfile) {
  const chars = fitProfile.id === 'aggressive_jd' ? '70–115' : '65–105';
  return `盲写范例（仅基于极简事实卡，看不到原句；零第一人称、零板块名小标题）：
【70% 深度 STAR 重构】
- fact_card：{"scenario_abstract":"多区域活动上线质量波动","action_skeleton":"执行配置核验、周期巡检与异常复盘","verified_numbers":["配置准确率98%以上"],"verified_tools":[]}
- jd_action_pillars：["策略配置与核对验收","用户反馈归纳与闭环","数据整理与效果复盘"]
- rewritten_label："多区域活动配置质检"
- rewritten_text："面向多区域活动上线质量波动，主导建立配置核验清单与周期巡检机制，联动产品与运营完成异常归因，推动配置准确率稳定在98%以上并沉淀可复用质检规范。"
【90% 极致 JD 定制】
- fact_card：{"scenario_abstract":"商业化活动上线风险","action_skeleton":"重构上线核验、跨团队验收与效果复盘","verified_numbers":["付费转化率提升12%"],"verified_tools":[]}
- rewritten_label："商业化活动质检与复盘"
- rewritten_text："针对商业化活动上线风险，以策略配置核对与效果复盘为主轴，重构上线前验收机制并推动跨团队闭环，实现付费转化率提升12%，沉淀标准化活动质检SOP。"
要求：目标 ${chars} 字；70% 保留关键动作骨架，90% 必须以 jd_action_pillars 为叙事主轴、彻底换用目标 JD 术语重写所有非数字词；R 环节只使用 verified_numbers 中的真实数字并保留指标名，无数字时写可核验的定性业务交付（方案 A），严禁占位符与编造 KPI。`;
}

const STAGE1_JD_SYSTEM = `你是 JD 深度结构化分析助手。只输出 JSON：{"jd_analysis":{"hard_requirements":[],"core_competencies":[],"plus_items":[],"other_requirements":[],"keywords":[],"core_keywords":[],"hard_skills":[],"tools":[],"role_terminology":[],"jd_action_pillars":[],"transfer_angles":[],"target_persona":"","gaps":[]}}。要求：hard_requirements 只放明确硬性门槛；core_competencies 放直接决定录用的核心能力；plus_items 放优先/加分项；other_requirements 放沟通、出差等通用要求；core_keywords 放高频核心关键词；hard_skills 放硬技能；tools 放工具软件；role_terminology 放 8–15 个目标岗位高频专业/业务术语；jd_action_pillars 放 3–6 条该岗位最核心的日常工作动作与方法论短语（如“策略配置与核对验收”“用户客诉归纳与反馈闭环”“数据整理与效果复盘”）；transfer_angles 放 3–5 条如何将候选人经历视角对齐到该岗位的策略建议；target_persona 用一句话概括该岗位需要的核心人才画像。不得编造 JD 没有的内容。`;

function buildStage2Directives(fitProfile, skillItems) {
  const factCardSchema = fitProfile.blindMode
    ? ',"jd_relevance":"high|medium|low","fact_card":{"scenario_abstract":"","action_skeleton":"","verified_numbers":[],"verified_tools":[]}'
    : '';
  const blindCardDirective = !fitProfile.blindMode
    ? ''
    : `\n6. 当前为盲写档位：必须为每条 editable_blocks 产出一张极简事实卡 fact_card。
   - scenario_abstract 8–16 字、action_skeleton 12–24 字，必须用目标 JD 的通用业务语言抽象改写，严禁照抄原句的旧业务细节名词串（例如把“东南亚与欧美渠道的付费活动、充值礼包折扣、按周检查价格与展示位”抽象为“多区域商业化活动上线质检 / 执行上线前配置核验、周期巡检与异常复盘”）。
   - verified_numbers 只保留精炼的“指标名+数值”（如“配置准确率98%以上”“付费转化率提升12%”），不得附带整段原句上下文；verified_tools 只列原简历真实工具。
   - 严禁把原句整句或连续名词串抄进 fact_card。${fitProfile.id === 'aggressive_jd' ? '\n7. 90% 极致档：对 jd_relevance 为 low/medium 的弱相关旧行业黑话必须降维抽象为目标岗位面试官秒懂的通用业务场景，只保留最核心的 1–2 个高含金量结果数字与真实工具。' : ''}`;
  const skillReframeSchema = fitProfile.allowSkillReframe && skillItems.length
    ? ',\n  "rewritten_skills": [{"block_id": "", "rewritten_text": ""}]'
    : '';
  const skillReframeRule = fitProfile.allowSkillReframe && skillItems.length
    ? '\n4. 因当前为高贴合度档位，可额外在 rewritten_skills 中对已有技能条目做 JD 术语分组与表达优化（仅限重整已有技能/工具，严禁添加原简历未出现的工具名、证书或硬 KPI）；'
    : '';
  return { factCardSchema, blindCardDirective, skillReframeSchema, skillReframeRule };
}

function serializeEditableBlocks(editable) {
  return editable.map((b) => ({
    block_id: b.block_id,
    section: b.section,
    label: descriptionParts(b.original_text).labelText,
    text: descriptionParts(b.original_text).body
  }));
}

async function runStage1JdAnalysis({ jd, profile, requirements }) {
  const stage1 = await askJson([
    { role: 'system', content: STAGE1_JD_SYSTEM },
    { role: 'user', content: JSON.stringify({ jd: jd.slice(0, 12000), profile: profile ? profilePayload(profile) : null, requirements: text(requirements, 1500) }) }
  ], { maxTokens: 8192, temperature: 0.15, reasoningEffort: 'none' });
  return normalizeJdAnalysis(stage1.jd_analysis || stage1);
}

async function runStage2Plan({
  fitProfile,
  matchTier,
  includeSummary,
  beforeCoverage,
  targetKeywords,
  jdAnalysis,
  editable,
  skillItems,
  requirements
}) {
  const { factCardSchema, blindCardDirective, skillReframeSchema, skillReframeRule } = buildStage2Directives(fitProfile, skillItems);
  return askJson([
    {
      role: 'system',
      content: `你是资深职业规划师与简历总设计师（当前贴合度档位：${fitProfile.label} ${fitProfile.level}%，原文表层保留目标区间：${Math.round(fitProfile.retentionRange[0] * 100)}%–${Math.round(fitProfile.retentionRange[1] * 100)}%）。先做全篇《改写施工图》规划，再交由分段写手执行。只输出 JSON：
{
  "transfer_bridges": [{"jd_pillar": "", "source_evidence": "", "bridge_strategy": ""}],
  "bullet_plans": [{"block_id": "b1", "assigned_keywords": [], "rewrite_angle": ""${factCardSchema}}],
  "summary_text": "",
  "reordered_skill_block_ids": []${skillReframeSchema}
}
要求：
1. 若 match_tier 为 low 或 medium，必须产出 2–4 条 transfer_bridges（原能力 → 目标 JD 能力映射），且必须写出 70–130 字的 2 行定向优势摘要 summary_text（直接向 HR 点明复合背景与核心匹配优势，零编造数字/工具）；高重合度若用户要求也可写摘要；
2. 为每条 editable_blocks 明确指派 ${fitProfile.minKwHits}–3 个具体 target_keywords 到 assigned_keywords，写出具体 rewrite_angle；
3. 若提供了 skill_items，按与目标 JD 相关性从高到低重排其 block_id 到 reordered_skill_block_ids（仅重排 ID，不得遗漏或新增）；${skillReframeRule}
5. summary_text 严禁编造原简历以外的任何数字或工具名，允许使用真实经历次数等无害事实描述。${blindCardDirective}`
    },
    {
      role: 'user',
      content: JSON.stringify({
        jd_fit_level: fitProfile.level,
        jd_fit_tier: { id: fitProfile.id, label: fitProfile.label },
        blind_mode: fitProfile.blindMode,
        original_retention_target: fitProfile.retentionRange,
        allow_skill_reframe: fitProfile.allowSkillReframe,
        match_tier: matchTier,
        include_summary: includeSummary,
        before_coverage: beforeCoverage,
        target_keywords: targetKeywords,
        jd_analysis: jdAnalysis,
        editable_blocks: serializeEditableBlocks(editable),
        skill_items: skillItems,
        requirements: text(requirements, 1200)
      })
    }
  ], {
    maxTokens: fitProfile.maxTokensStage2,
    temperature: fitProfile.planTemperature,
    reasoningEffort: fitProfile.stage2Reasoning
  });
}

async function runMergedStage12Plan({
  jd,
  profile,
  requirements,
  fitProfile,
  includeSummary,
  editable,
  skillItems
}) {
  const { factCardSchema, blindCardDirective, skillReframeSchema, skillReframeRule } = buildStage2Directives(fitProfile, skillItems);
  return askJson([
    {
      role: 'system',
      content: `你是资深 JD 解构师、职业规划师与简历总设计师（当前贴合度档位：${fitProfile.label} ${fitProfile.level}%，原文表层保留目标区间：${Math.round(fitProfile.retentionRange[0] * 100)}%–${Math.round(fitProfile.retentionRange[1] * 100)}%）。一次性完成「JD 深度解构」与「全篇改写施工图」，只输出 JSON：
{
  "jd_analysis": {"hard_requirements":[],"core_competencies":[],"plus_items":[],"other_requirements":[],"keywords":[],"core_keywords":[],"hard_skills":[],"tools":[],"role_terminology":[],"jd_action_pillars":[],"transfer_angles":[],"target_persona":"","gaps":[]},
  "transfer_bridges": [{"jd_pillar": "", "source_evidence": "", "bridge_strategy": ""}],
  "bullet_plans": [{"block_id": "b1", "assigned_keywords": [], "rewrite_angle": ""${factCardSchema}}],
  "summary_text": "",
  "reordered_skill_block_ids": []${skillReframeSchema}
}
jd_analysis 要求：hard_requirements 只放明确硬性门槛；core_competencies 放直接决定录用的核心能力；plus_items 放优先/加分项；other_requirements 放沟通、出差等通用要求；core_keywords 放高频核心关键词；hard_skills 放硬技能；tools 放工具软件；role_terminology 放 8–15 个目标岗位高频专业/业务术语；jd_action_pillars 放 3–6 条该岗位最核心的日常工作动作与方法论短语（如“策略配置与核对验收”“用户客诉归纳与反馈闭环”“数据整理与效果复盘”）；transfer_angles 放 3–5 条如何将候选人经历视角对齐到该岗位的策略建议；target_persona 用一句话概括核心人才画像；不得编造 JD 没有的内容。
施工图要求：
1. 结合候选人经历与 jd_analysis 评估匹配度：若重合偏低或跨领域，必须产出 2–4 条 transfer_bridges（原能力 → 目标 JD 能力映射），且必须写出 70–130 字的 2 行定向优势摘要 summary_text（直接向 HR 点明复合背景与核心匹配优势，零编造数字/工具）；高重合度若用户要求也可写摘要；
2. 为每条 editable_blocks 从 jd_analysis 核心关键词/术语中指派 ${fitProfile.minKwHits}–3 个具体关键词到 assigned_keywords，写出具体 rewrite_angle；
3. 若提供了 skill_items，按与目标 JD 相关性从高到低重排其 block_id 到 reordered_skill_block_ids（仅重排 ID，不得遗漏或新增）；${skillReframeRule}
5. summary_text 严禁编造原简历以外的任何数字或工具名，允许使用真实经历次数等无害事实描述。${blindCardDirective}`
    },
    {
      role: 'user',
      content: JSON.stringify({
        jd: jd.slice(0, 12000),
        profile: profile ? profilePayload(profile) : null,
        requirements: text(requirements, 1500),
        jd_fit_level: fitProfile.level,
        jd_fit_tier: { id: fitProfile.id, label: fitProfile.label },
        blind_mode: fitProfile.blindMode,
        original_retention_target: fitProfile.retentionRange,
        allow_skill_reframe: fitProfile.allowSkillReframe,
        include_summary: includeSummary,
        editable_blocks: serializeEditableBlocks(editable),
        skill_items: skillItems
      })
    }
  ], {
    maxTokens: fitProfile.maxTokensStage2,
    temperature: fitProfile.planTemperature,
    reasoningEffort: fitProfile.stage2Reasoning
  });
}

function normalizeAlignmentEvidence(item) {
  if (!item || typeof item !== 'object') return item;
  const kws = Array.isArray(item.matched_jd_keywords)
    ? item.matched_jd_keywords.map((kw) => text(kw, 40)).filter(Boolean).slice(0, 6)
    : [];
  const jdEvidence = text(item.jd_evidence, 600)
    || (kws.length ? `匹配目标岗位关键词：${kws.join('、')}` : '');
  return { ...item, jd_evidence: jdEvidence };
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
  jdFitLevel = undefined,
  includeSummary = null
}) {
  try {
    const totalStart = Date.now();
    const stageTimingsMs = { stage0: 0, stage1_2: 0, stage3: 0, stage4: 0, total: 0 };
    let jdCacheHit = false;
    let mergedStage12 = false;

    if (isDraftCancelled(ownerId, draftId)) return;
    const fitProfile = resolveJdFitProfile(jdFitLevel, intensity);
    updateDraftProgress(ownerId, draftId, 15, '步骤 1–2 · 正在语义结构化简历与读取完整 JD…');
    let activeLayout = { ...(resume.layout_meta || {}), ...(resume.structured_resume ? { structured_resume: resume.structured_resume } : {}) };

    const allowedFactText = [resume.text, requirements].filter(Boolean).join('\n');

    let jdAnalysis;
    let alignments = [];
    let report = {};
    let targetKeywords = [];

    if (process.env.AGENT_FAKE_MODE === 'true') {
      if (!activeLayout.structured_resume) {
        if (isDraftCancelled(ownerId, draftId)) return;
        const s0Start = Date.now();
        const canonical = await structureResumeWithLlm(resume.text, { format: resume.layout_meta?.format, links: resume.layout_meta?.links || [] });
        if (isDraftCancelled(ownerId, draftId)) return;
        stageTimingsMs.stage0 = Date.now() - s0Start;
        if (canonical) {
          run('UPDATE resumes SET structured_json = ? WHERE id = ? AND owner_id = ?', [JSON.stringify(canonical), resume.id, ownerId]);
          activeLayout = { ...activeLayout, structured_resume: canonical };
          blocks = sourceBlocks(resume.text, activeLayout);
        }
      }
      if (isDraftCancelled(ownerId, draftId)) return;
      const generated = fakeGeneration(resume, app, profile, blocks, {
        includeSummary,
        jd,
        jdFitLevel: fitProfile.level,
        intensity
      });
      jdAnalysis = generated.jd_analysis;
      alignments = generated.alignments;
      report = generated.report;
      targetKeywords = generated.target_keywords;
      updateDraftProgress(ownerId, draftId, 40, '步骤 3–4 · 正在评估 ATS 基线与制定全篇改写施工图…');
      await sleep(60);
      if (isDraftCancelled(ownerId, draftId)) return;
      updateDraftProgress(ownerId, draftId, 75, `步骤 5–7 · 正在按经历分段用 ${fitProfile.label}（${fitProfile.level}%）STAR 重构并对齐岗位关键词…`);
      await sleep(60);
      if (isDraftCancelled(ownerId, draftId)) return;
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在运行正文质量门禁与生成岗位专属草稿…');
      await sleep(60);
      if (isDraftCancelled(ownerId, draftId)) return;
      stageTimingsMs.total = Date.now() - totalStart;
      if (report?.rewrite_metrics) {
        report.rewrite_metrics.stage_timings_ms = { ...stageTimingsMs };
        report.rewrite_metrics.jd_cache_hit = false;
        report.rewrite_metrics.merged_stage1_2 = false;
      }
    } else {
      const deepMode = fitProfile.id !== 'polish';
      const jdCacheKey = buildJdCacheKey(jd, requirements, profile);
      const cachedJd = getCachedJdAnalysis(jdCacheKey);
      let beforeCoverage;
      let matchTier;
      let editable;
      let skillBlockObjs;
      let skillItems;
      let planRaw;

      const refreshBlocksAndSkills = () => {
        editable = blocks.filter(editableBlock);
        skillBlockObjs = blocks.filter(isSkillBlock);
        skillItems = skillBlockObjs.map((b) => ({ block_id: b.block_id, text: b.original_text }));
      };

      if (cachedJd) {
        // 场景 3：命中 jdAnalysisCache（0ms 跳过 Stage 1）
        jdCacheHit = true;
        jdAnalysis = cachedJd;
        if (!activeLayout.structured_resume) {
          if (isDraftCancelled(ownerId, draftId)) return;
          const s0Start = Date.now();
          const canonical = await structureResumeWithLlm(resume.text, { format: resume.layout_meta?.format, links: resume.layout_meta?.links || [] });
          if (isDraftCancelled(ownerId, draftId)) return;
          stageTimingsMs.stage0 = Date.now() - s0Start;
          if (canonical) {
            run('UPDATE resumes SET structured_json = ? WHERE id = ? AND owner_id = ?', [JSON.stringify(canonical), resume.id, ownerId]);
            activeLayout = { ...activeLayout, structured_resume: canonical };
            blocks = sourceBlocks(resume.text, activeLayout);
          }
        }
        if (isDraftCancelled(ownerId, draftId)) return;
        refreshBlocksAndSkills();
        targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
        beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
        matchTier = resolveMatchTier(beforeCoverage.percent);
        updateDraftProgress(ownerId, draftId, 38, `步骤 3–4 · 改前匹配度 ${beforeCoverage.percent}%（${fitProfile.label} ${fitProfile.level}%），正在生成改写施工图…`);
        const s2Start = Date.now();
        planRaw = await runStage2Plan({
          fitProfile,
          matchTier,
          includeSummary,
          beforeCoverage,
          targetKeywords,
          jdAnalysis,
          editable,
          skillItems,
          requirements
        });
        if (isDraftCancelled(ownerId, draftId)) return;
        stageTimingsMs.stage1_2 = Date.now() - s2Start;
      } else if (!activeLayout.structured_resume) {
        // 场景 1：无 structured_resume 且未命中 jdAnalysisCache —— 并行结构化 + Stage 1 JD 解构
        if (isDraftCancelled(ownerId, draftId)) return;
        const s0Start = Date.now();
        const s1Start = Date.now();
        const [canonical, stage1Result] = await Promise.all([
          structureResumeWithLlm(resume.text, { format: resume.layout_meta?.format, links: resume.layout_meta?.links || [] })
            .then((res) => {
              stageTimingsMs.stage0 = Date.now() - s0Start;
              return res;
            }),
          runStage1JdAnalysis({ jd, profile, requirements })
            .then((res) => ({ res, ms: Date.now() - s1Start }))
        ]);
        if (isDraftCancelled(ownerId, draftId)) return;
        if (canonical) {
          run('UPDATE resumes SET structured_json = ? WHERE id = ? AND owner_id = ?', [JSON.stringify(canonical), resume.id, ownerId]);
          activeLayout = { ...activeLayout, structured_resume: canonical };
          blocks = sourceBlocks(resume.text, activeLayout);
        }
        jdAnalysis = stage1Result.res;
        setCachedJdAnalysis(jdCacheKey, jdAnalysis);
        refreshBlocksAndSkills();
        targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
        beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
        matchTier = resolveMatchTier(beforeCoverage.percent);
        updateDraftProgress(ownerId, draftId, 38, `步骤 3–4 · 改前匹配度 ${beforeCoverage.percent}%（${fitProfile.label} ${fitProfile.level}%），正在生成改写施工图…`);
        if (isDraftCancelled(ownerId, draftId)) return;
        const s2Start = Date.now();
        planRaw = await runStage2Plan({
          fitProfile,
          matchTier,
          includeSummary,
          beforeCoverage,
          targetKeywords,
          jdAnalysis,
          editable,
          skillItems,
          requirements
        });
        if (isDraftCancelled(ownerId, draftId)) return;
        stageTimingsMs.stage1_2 = stage1Result.ms + (Date.now() - s2Start);
      } else {
        // 场景 2：命中 structured_resume 且未命中 jdAnalysisCache —— 合并 Stage 1 + Stage 2 为单次调用
        if (isDraftCancelled(ownerId, draftId)) return;
        refreshBlocksAndSkills();
        const s12Start = Date.now();
        const mergedRaw = await runMergedStage12Plan({
          jd,
          profile,
          requirements,
          fitProfile,
          includeSummary,
          editable,
          skillItems
        });
        if (isDraftCancelled(ownerId, draftId)) return;
        const candidateJd = normalizeJdAnalysis(mergedRaw?.jd_analysis || {});
        const hasValidJdAnalysis = candidateJd.core_keywords.length > 0 || candidateJd.role_terminology.length > 0;
        if (hasValidJdAnalysis) {
          jdAnalysis = candidateJd;
          setCachedJdAnalysis(jdCacheKey, jdAnalysis);
          targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
          beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
          matchTier = resolveMatchTier(beforeCoverage.percent);
          planRaw = mergedRaw;
          mergedStage12 = true;
        } else {
          // 安全回退：合并结果缺少 JD 核心数组时，执行独立 Stage 1 + Stage 2
          if (isDraftCancelled(ownerId, draftId)) return;
          jdAnalysis = await runStage1JdAnalysis({ jd, profile, requirements });
          if (isDraftCancelled(ownerId, draftId)) return;
          setCachedJdAnalysis(jdCacheKey, jdAnalysis);
          targetKeywords = extractJdTargetKeywords(jdAnalysis, jd);
          beforeCoverage = computeAtsCoverage(blocks, targetKeywords);
          matchTier = resolveMatchTier(beforeCoverage.percent);
          planRaw = await runStage2Plan({
            fitProfile,
            matchTier,
            includeSummary,
            beforeCoverage,
            targetKeywords,
            jdAnalysis,
            editable,
            skillItems,
            requirements
          });
          if (isDraftCancelled(ownerId, draftId)) return;
          mergedStage12 = false;
        }
        stageTimingsMs.stage1_2 = Date.now() - s12Start;
        updateDraftProgress(ownerId, draftId, 38, `步骤 3–4 · 改前匹配度 ${beforeCoverage.percent}%（${fitProfile.label} ${fitProfile.level}%），正在生成改写施工图…`);
      }

      const bulletPlanById = new Map(
        (Array.isArray(planRaw?.bullet_plans) ? planRaw.bullet_plans : [])
          .filter((p) => p?.block_id)
          .map((p) => [p.block_id, p])
      );
      const jdRelevanceFor = (planItem) => (['high', 'medium', 'low'].includes(planItem?.jd_relevance)
        ? planItem.jd_relevance
        : (matchTier === 'low' ? 'low' : 'high'));
      const factCardById = new Map();
      if (fitProfile.blindMode) {
        for (const block of editable) {
          const planItem = bulletPlanById.get(block.block_id) || {};
          factCardById.set(
            block.block_id,
            normalizeFactCard(planItem.fact_card, descriptionParts(block.original_text).body, fitProfile)
          );
        }
      }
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
      const rewrittenSkills = fitProfile.allowSkillReframe
        ? sanitizeRewrittenSkills(planRaw?.rewritten_skills, skillBlockObjs, allowedFactText)
        : [];

      // Stage 3: 按经历 Entry 分组精写（每组 ≤ 3 条；高并发 8 + 零思考；高档位物理隔离原句盲写）
      if (isDraftCancelled(ownerId, draftId)) return;
      const s3Start = Date.now();
      const entryGroups = groupEditableByEntry(blocks, 3);
      let completedGroups = 0;
      const retentionPctMin = Math.round(fitProfile.retentionRange[0] * 100);
      const retentionPctMax = Math.round(fitProfile.retentionRange[1] * 100);
      const maxRetentionPct = Math.round(fitProfile.maxOrigRetention * 100);

      const groupResults = await runWithConcurrency(entryGroups, 8, async (grp) => {
        if (isDraftCancelled(ownerId, draftId)) return null;
        const entryContext = fitProfile.blindMode
          ? {
              section: grp.section,
              organization_and_period: grp.entryBlock?.original_text || grp.section,
              role: grp.subtitleBlock?.original_text || ''
            }
          : {
              section: grp.section,
              organization_and_period: grp.entryBlock?.original_text || grp.section,
              role: grp.subtitleBlock?.original_text || '',
              sibling_bullets: grp.bullets.map((b) => b.original_text)
            };
        const groupPayload = grp.bullets.map((b) => {
          const planItem = bulletPlanById.get(b.block_id) || {};
          const assigned = Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords.slice(0, 3) : targetKeywords.slice(0, 2);
          const rewriteAngle = text(planItem.rewrite_angle, 160) || (matchTier === 'low' ? '跨领域能力迁移' : 'STAR/XYZ 重构');
          if (fitProfile.blindMode) {
            // Physical isolation: never leak the original sentence or sibling bullets
            // into the blind writer. Only the purified fact card is visible.
            return {
              block_id: b.block_id,
              fact_card: factCardById.get(b.block_id) || normalizeFactCard({}, descriptionParts(b.original_text).body, fitProfile),
              assigned_keywords: assigned,
              rewrite_angle: rewriteAngle,
              jd_relevance: jdRelevanceFor(planItem),
              target_chars: fitProfile.id === 'aggressive_jd' ? '70-115字' : '65-105字'
            };
          }
          const parts = descriptionParts(b.original_text);
          return {
            block_id: b.block_id,
            label: parts.labelText,
            text: parts.body,
            assigned_keywords: assigned,
            rewrite_angle: rewriteAngle
          };
        });

        const nonBlindDirective = fitProfile.id === 'balanced'
          ? `将原句表层词句保留率控制在 ${retentionPctMin}%–${retentionPctMax}%（不得超过 ${maxRetentionPct}%），补齐清晰的 S/T → A → R；把口语化、流水账和旧行业措辞替换为目标岗位术语，R 环节优先写可核验结果。`
          : `控制原句表层词句保留率在 ${retentionPctMin}%–${retentionPctMax}%（不得超过 ${maxRetentionPct}%），轻度润色流畅度并把 assigned_keywords 自然织入，保持原事实不变。`;
        const aggressiveAxis = fitProfile.id === 'aggressive_jd'
          ? '\n- 90% 极致档：必须以 jd_action_pillars 作为整句叙事主轴，彻底用目标岗位专业词汇重写所有非数字词，连 fact_card 中的普通词也要换用 JD 术语重构，不得保留旧业务名词串。'
          : '';
        const blindDirective = `你只能看到极简事实卡、目标 JD 分析与关键词分配，原简历句子已被物理隔离。必须按完整 STAR 从零撰写：
- S/T：从 fact_card.scenario_abstract 提炼目标岗位语境下的痛点/目标；
- A：围绕 jd_action_pillars 与 assigned_keywords 设计目标岗位方法论动作，可复用 fact_card.action_skeleton 的动作骨架，但必须换用全新句式；
- R：优先使用 fact_card.verified_numbers 中的真实数字；无数字时写可核验的定性业务交付与流程成果（方案 A）。目标正文长度 ${fitProfile.id === 'aggressive_jd' ? '70–115' : '65–105'} 字。${aggressiveAxis}`;
        const blindRules = `铁律：
- 完全不接触原句，禁止臆造原简历未出现的事实、工具与数字；
- rewritten_text 单段纯正文（不含冒号、小标题或项目符号）；rewritten_label 必须写成 4–10 字具体业务能力短语（如「多区域活动配置质检」「用户反馈归纳与转化优化」），严禁把「实习经历/项目经历/工作经历/校园经历/科研经历/实践经历」等板块名写成小标题；若出现「实习经历｜用户反馈归纳」只保留右侧业务短语；
- 书面体铁律：严禁第一人称（「我」「我的」「本人」）和机械作文衔接词（「行动上」「结果上」「执行上」「因此我的目标是」），必须采用大厂标准无主语动宾短语书面体（如「面向…痛点，主导建立…机制，通过…方法推动…，实现…」）；
- 使用 verified_numbers 时必须保留具体业务指标名（如「付费转化率提升12%」），不得写成空洞的「相关数据提升12%」；
- 方案 A：无数字时 R 写可核验的定性业务交付与流程成果，严禁虚构百分比/金额/拉新量，严禁输出 [待补数据]、[待补充]、[XX%] 等任何占位符；
- 若 jd_relevance 为 low/medium：执行“去旧行业黑话 → 抽离通用能力 → 转译为目标 JD 职场语言”，把旧业务专有细节降维成目标岗位面试官秒懂的通用业务场景；
- 中文去 AI 味：严禁使用「${AI_SLOP_PHRASES.join('、')}」等空洞套话；
- 禁止尾部生硬堆词：严禁在句末用「涉及…」「涵盖…」「包括…」生硬罗列关键词，必须将关键词自然融入动宾短语；每个分句必须有完整动词，不得出现残缺断词；
- 精简非核心字段：reason 控制在 15–25 字内；可省略 jd_evidence（若输出则不超过 20 字短语）。`;

        const stage3System = fitProfile.blindMode
          ? `你是资深中文简历精修专家，当前执行「盲写模式」（贴合度档位：${fitProfile.label} ${fitProfile.level}%）。只输出 JSON。
${blindDirective}
${blindRules}

${stage3BlindFewShotPrompt(fitProfile)}

JSON Schema：{"alignments":[{"block_id":"b1","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","needs_user_fact":false}],"gaps":[],"risks":[]}`
          : `你是资深中文简历精修专家（当前贴合度档位：${fitProfile.label} ${fitProfile.level}%，匹配度分层：${matchTier}）。只输出 JSON。
必须严格执行「三步解耦式 STAR 生成」：
1. 先抽取 fact_core（不可变事实核：公司/角色/真实动作/原简历已有数字）；
2. 再拆解 star_draft：{"s_t":"痛点背景或业务目标","a":"具体方法、工具与执行动作（自然织入 assigned_keywords）","r":"可核验的量化结果或定性业务交付成果"}；
3. 再脱离原句句式，从 fact_core 和 star_draft 合成最终 rewritten_text 与 4–12 字 rewritten_label。${nonBlindDirective}
铁律：
- 方案 A（无数字时的结果层写法）：若原简历某条缺少量化数字，结果层（R）必须写成可核验的定性业务交付与流程成果（如「保障本地化素材按期上线并沉淀可复用跨区域 SOP」），严禁虚构业绩百分比/金额/拉新量，也严禁在正文中插入 [待补数据]、[待补充]、[XX%] 等任何占位符！
- 若匹配度为 low（跨领域）：执行“去旧行业黑话 → 抽离通用能力 → 转译为目标 JD 职场语言”的三步迁移法，不得轻易跳过。
- 小标题红线：严禁把「实习经历/项目经历/工作经历/校园经历/科研经历/实践经历」等板块名写成 rewritten_label；必须是 4–12 字具体业务能力短语。
- 书面体红线：严禁第一人称（「我」「我的」「本人」）和机械作文衔接词（「行动上」「结果上」「执行上」「因此我的目标是」），必须采用无主语动宾短语的大厂简历书面体。
- 中文去 AI 味（Anti-Slop）：严禁使用「${AI_SLOP_PHRASES.join('、')}」等空洞套话。
- 禁止尾部生硬堆词：严禁在句末用「涉及…」「涵盖…」「包括…」生硬罗列关键词，必须将关键词自然融入动宾短语；每个分句必须有完整动词，不得出现残缺断词。
- 零编造红线：所有硬业绩数字、百分比、金额、工具名必须源自原简历真实内容；无害流程计数（如每2周、3个环节、1套SOP）可自然表达。
- 精简非核心字段：reason 控制在 15–25 字内。

${stage3FewShotPrompt(fitProfile)}

JSON Schema：{"alignments":[{"block_id":"b1","fact_core":"","star_draft":{"s_t":"","a":"","r":""},"alignment_type":"supported_optimize|improvable|needs_user_fact|unsupported_blocked","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","jd_evidence":"","needs_user_fact":false}],"gaps":[],"risks":[]}`;

        const stage3Messages = [
          {
            role: 'system',
            content: '仅改写输入条目对应的正文与小标题。rewritten_text 只返回单段纯正文（不包含冒号、小标题或项目符号）；优化后的 4–12 字业务小标题放入 rewritten_label（不含冒号）。'
          },
          {
            role: 'system',
            content: stage3System
          },
          {
            role: 'user',
            content: JSON.stringify({
              jd_fit_level: fitProfile.level,
              jd_fit_tier: { id: fitProfile.id, label: fitProfile.label },
              blind_mode: fitProfile.blindMode,
              original_retention_target: fitProfile.retentionRange,
              max_orig_retention: fitProfile.maxOrigRetention,
              require_star_score: fitProfile.requireStarScore,
              match_tier: matchTier,
              entry_context: entryContext,
              jd_analysis: {
                core_competencies: jdAnalysis.core_competencies,
                role_terminology: jdAnalysis.role_terminology,
                jd_action_pillars: jdAnalysis.jd_action_pillars,
                transfer_angles: jdAnalysis.transfer_angles,
                target_persona: jdAnalysis.target_persona
              },
              requirements: text(requirements, 1200),
              blocks: groupPayload
            })
          }
        ];

        const stage3 = await askJson(stage3Messages, {
          maxTokens: fitProfile.maxTokensStage3,
          temperature: fitProfile.temperature,
          reasoningEffort: fitProfile.stage3Reasoning
        });
        if (isDraftCancelled(ownerId, draftId)) return null;
        completedGroups += 1;
        updateDraftProgress(
          ownerId,
          draftId,
          Math.min(82, 45 + Math.round((completedGroups / Math.max(1, entryGroups.length)) * 37)),
          `步骤 5–7 · 正在精写经历分段（${completedGroups}/${entryGroups.length}）…`
        );
        return { grp, stage3, stage3Messages };
      });
      if (isDraftCancelled(ownerId, draftId)) return;
      stageTimingsMs.stage3 = Date.now() - s3Start;

      const alignmentById = new Map();
      const allGaps = [];
      const allRisks = [];
      for (const result of groupResults) {
        if (!result) continue;
        const { stage3 } = result;
        for (const item of Array.isArray(stage3?.alignments) ? stage3.alignments : []) {
          if (!item?.block_id) continue;
          // Blind-mode schemas intentionally omit alignment_type; every input
          // block is an editable passage that must be rewritten.
          const normalized = fitProfile.blindMode && !item.alignment_type
            ? { ...item, alignment_type: 'supported_optimize' }
            : item;
          alignmentById.set(normalized.block_id, normalized);
        }
        if (Array.isArray(stage3?.gaps)) allGaps.push(...stage3.gaps);
        if (Array.isArray(stage3?.risks)) allRisks.push(...stage3.risks);
      }

      // Stage 4: 软硬分层门禁 + 第 1 轮精准回炉（并发度 6）+ 按需快速第 2 轮精准回炉（并发度 6）+ 终审安全网
      const s4Start = Date.now();
      const mustRewriteAll = matchTier !== 'high' || fitProfile.blindMode;
      const collectRetryTargets = () => {
        const hardTargets = [];
        const softTargets = [];
        const retentions = [];
        for (const block of editable) {
          const origBody = descriptionParts(block.original_text).body;
          const item = alignmentById.get(block.block_id);
          const planItem = bulletPlanById.get(block.block_id) || {};
          const assigned = Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords : [];
          if (!item || !['supported_optimize', 'improvable'].includes(item.alignment_type)) {
            if (mustRewriteAll && origBody.length >= 10) {
              hardTargets.push({
                block,
                origBody,
                assigned,
                reasons: ['当前档位要求按 STAR 主动重构表达，不得轻易跳过'],
                previous: item,
                origRetention: 1
              });
              retentions.push(1);
            }
            continue;
          }
          const quality = evaluateBodyRewriteQuality({
            originalBody: origBody,
            rewrittenBody: item.rewritten_text,
            assignedKeywords: assigned,
            jdKeywords: targetKeywords,
            allowedFactText,
            deepMode,
            jdFitLevel: fitProfile.level,
            rewrittenLabel: item.rewritten_label || ''
          });
          retentions.push(quality.origRetention);
          if (quality.hardReasons.length > 0) {
            hardTargets.push({
              block,
              origBody,
              assigned,
              reasons: quality.reasons,
              previous: item,
              origRetention: quality.origRetention
            });
          } else if (quality.softReasons.length > 0) {
            softTargets.push({
              block,
              origBody,
              assigned,
              reasons: quality.reasons,
              previous: item,
              origRetention: quality.origRetention
            });
          }
        }
        const avgRet = retentions.length
          ? retentions.reduce((sum, val) => sum + val, 0) / retentions.length
          : 0;
        if (avgRet <= fitProfile.maxOrigRetention - 0.02 || !softTargets.length) {
          return hardTargets;
        }
        const sortedSoft = [...softTargets].sort((a, b) => b.origRetention - a.origRetention);
        return [...hardTargets, ...sortedSoft];
      };

      const collectRound2Targets = () => {
        const hardOrBlindOver = [];
        const retentionOver = [];
        const retentions = [];
        for (const block of editable) {
          const origBody = descriptionParts(block.original_text).body;
          const item = alignmentById.get(block.block_id);
          const planItem = bulletPlanById.get(block.block_id) || {};
          const assigned = Array.isArray(planItem.assigned_keywords) ? planItem.assigned_keywords : [];
          if (!item || !['supported_optimize', 'improvable'].includes(item.alignment_type)) {
            if (mustRewriteAll && origBody.length >= 10) {
              hardOrBlindOver.push({
                block,
                origBody,
                assigned,
                reasons: ['当前档位要求按 STAR 主动重构表达，不得轻易跳过'],
                previous: item,
                origRetention: 1
              });
              retentions.push(1);
            }
            continue;
          }
          const quality = evaluateBodyRewriteQuality({
            originalBody: origBody,
            rewrittenBody: item.rewritten_text,
            assignedKeywords: assigned,
            jdKeywords: targetKeywords,
            allowedFactText,
            deepMode,
            jdFitLevel: fitProfile.level,
            rewrittenLabel: item.rewritten_label || ''
          });
          retentions.push(quality.origRetention);
          const blindSingleOver = fitProfile.blindMode && quality.origRetention > fitProfile.maxOrigRetention + 0.02;
          if (quality.hardReasons.length > 0 || blindSingleOver) {
            const reasons = [...quality.reasons];
            if (blindSingleOver && !quality.hardReasons.some((r) => r.includes('原文表层保留率'))) {
              reasons.push(`盲写单条原文保留率 ${Math.round(quality.origRetention * 100)}% 超过阈值 ${Math.round((fitProfile.maxOrigRetention + 0.02) * 100)}%，必须彻底重构句式`);
            }
            hardOrBlindOver.push({
              block,
              origBody,
              assigned,
              reasons,
              previous: item,
              origRetention: quality.origRetention
            });
          } else if (quality.softReasons.length > 0 || quality.origRetention > fitProfile.maxOrigRetention - 0.03) {
            const reasons = quality.reasons.length
              ? quality.reasons
              : [`全篇平均原文保留率偏高，请进一步压低当前条目原文表层保留率至 ${Math.round((fitProfile.maxOrigRetention - 0.03) * 100)}% 以下`];
            retentionOver.push({
              block,
              origBody,
              assigned,
              reasons,
              previous: item,
              origRetention: quality.origRetention
            });
          }
        }
        const avgRet = retentions.length
          ? retentions.reduce((sum, val) => sum + val, 0) / retentions.length
          : 0;
        if (avgRet <= fitProfile.maxOrigRetention - 0.03) {
          return hardOrBlindOver;
        }
        const sortedOver = [...retentionOver].sort((a, b) => b.origRetention - a.origRetention);
        return [...hardOrBlindOver, ...sortedOver];
      };

      const extractAvoidPhrases = (origBody, prevText, { verifiedNumbers = [], assignedKeywords = [] } = {}) => {
        const orig = String(origBody || '');
        const prev = String(prevText || '');
        if (!orig || !prev) return [];
        const protectedTerms = [
          ...(Array.isArray(verifiedNumbers) ? verifiedNumbers : []),
          ...(Array.isArray(assignedKeywords) ? assignedKeywords : [])
        ].map((t) => String(t || '').trim()).filter(Boolean);
        const isProtected = (phrase) => protectedTerms.some((term) => term.includes(phrase) || phrase.includes(term));

        const seen = new Set();
        const out = [];
        const chunks = orig.match(/[\u4e00-\u9fa5]{2,}/g) || [];
        for (const len of [4, 3, 2]) {
          for (const chunk of chunks) {
            for (let i = 0; i + len <= chunk.length; i += 1) {
              const phrase = chunk.slice(i, i + len);
              if (seen.has(phrase)) continue;
              if (!prev.includes(phrase)) continue;
              if (isProtected(phrase)) continue;
              if (out.some((existing) => existing.includes(phrase))) continue;
              seen.add(phrase);
              out.push(phrase);
              if (out.length >= 6) return out;
            }
          }
        }
        return out;
      };

      const buildRetryPayloadItem = ({ block, origBody, assigned, reasons, previous }, round = 1) => {
        const base = {
          block_id: block.block_id,
          section: block.section,
          assigned_keywords: assigned,
          failure_reasons: reasons,
          previous_rewritten_text: previous?.rewritten_text || ''
        };
        if (fitProfile.blindMode) {
          const factCard = factCardById.get(block.block_id) || normalizeFactCard({}, origBody, fitProfile);
          const isRetentionRetry = reasons.some((r) => /保留率|Jaccard|句式重合度/.test(String(r || '')));
          if (round >= 2 && isRetentionRetry) {
            return {
              block_id: block.block_id,
              section: block.section,
              assigned_keywords: assigned,
              failure_reasons: reasons,
              fact_card: factCard,
              avoid_phrases: extractAvoidPhrases(origBody, previous?.rewritten_text || '', {
                verifiedNumbers: factCard.verified_numbers,
                assignedKeywords: assigned
              })
            };
          }
          // Blind retry: do not send the original body back to the writer.
          return {
            ...base,
            fact_card: factCard
          };
        }
        return {
          ...base,
          original_label: descriptionParts(block.original_text).labelText,
          original_body: origBody
        };
      };

      const runRetryRound = async (targets, round) => {
        if (isDraftCancelled(ownerId, draftId)) return 0;
        const batches = chunkArray(targets, 2);
        let failedBatches = 0;
        const isFinal = round >= 2;
        const retryTemperature = isFinal
          ? Math.min(0.85, fitProfile.retryTemperature + 0.08)
          : Math.min(0.85, fitProfile.retryTemperature + 0.05);
        await runWithConcurrency(batches, 6, async (batch) => {
          if (isDraftCancelled(ownerId, draftId)) return;
          const retryPayload = batch.map((target) => buildRetryPayloadItem(target, round));
          const retrySystem = fitProfile.blindMode
            ? `你是严格的简历正文修复专家，当前执行「盲写回炉」（贴合度：${fitProfile.label} ${fitProfile.level}%）。你只能看到 fact_card（与 avoid_phrases 或上一版正文），不能接触原简历句子。针对 failure_reasons 逐条重写：
1. 完全抛弃上一版句式，仅基于 fact_card 与目标 JD 的 jd_action_pillars 从零重新盲写完整 STAR${fitProfile.id === 'aggressive_jd' ? '；90% 极致档必须以 jd_action_pillars 为整句叙事主轴，彻底用目标岗位专业词汇重写所有非数字词，不得保留旧业务名词串' : ''}；若传入 avoid_phrases，严禁在正文中出现 avoid_phrases 里的任何短语，必须改用目标 JD 术语重新组织句式；
2. 必须满足：原文表层保留率 ≤ ${Math.round(fitProfile.maxOrigRetention * 100)}%、Jaccard ≤ ${Math.round(fitProfile.maxJaccard * 100)}%、STAR 完整度 ${fitProfile.requireStarScore}/3；把 assigned_keywords 自然写入正文；
3. rewritten_label 必须写成 4–10 字具体业务能力短语（如「多区域活动配置质检」），严禁把「实习经历/项目经历/工作经历」等板块名写成小标题；若出现「实习经历｜用户反馈归纳」只保留右侧业务短语；
4. 书面体铁律：严禁第一人称（我/我的/本人）和机械作文衔接词（行动上/结果上/执行上/因此我的目标是），必须采用无主语动宾短语的大厂简历书面体；使用 verified_numbers 时必须保留具体业务指标名，不得写成「相关数据提升12%」；
5. 方案 A：无数字时 R 写可核验的定性业务交付与流程成果；严禁编造任何未经 fact_card 确认的数字/工具，严禁 [待补数据] 等占位符；
6. 禁用「${AI_SLOP_PHRASES.join('、')}」等空洞 AI 套话；严禁在句末用「涉及…」「涵盖…」「包括…」生硬罗列关键词，必须把关键词自然融入动宾短语；每个分句必须有完整动词，不得出现残缺断词；reason 控制在 15–25 字内，可省略 jd_evidence。${isFinal ? '\n这是最后一次精修，必须严格满足 STAR 要求并彻底更换句式压低原文保留率。' : ''}
只输出 JSON：{"alignments":[{"block_id":"","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","needs_user_fact":false}]}`
            : `你是严格的简历正文修复专家（当前贴合度：${fitProfile.label} ${fitProfile.level}%，原文表层保留率上限：${Math.round(fitProfile.maxOrigRetention * 100)}%，STAR 完整度要求：${fitProfile.requireStarScore}/3）。针对未通过质量门禁的条目逐条重写：
1. 必须脱离原句词序，先抽 fact_core 再按 S/T → A → R 合成单段纯正文（不含冒号和小标题），把 assigned_keywords 自然写入正文；
2. 必须使用具体业务动词与事实，禁用「${AI_SLOP_PHRASES.join('、')}」等空洞 AI 套话；严禁在句末用「涉及…」「涵盖…」「包括…」生硬罗列关键词，必须把关键词自然融入动宾短语；每个分句必须有完整动词，不得出现残缺断词；reason 控制在 15–25 字内；
3. rewritten_label 严禁使用「实习经历/项目经历/工作经历」等板块名，必须是 4–12 字具体业务能力短语；严禁第一人称（我/我的/本人）和「行动上/结果上/执行上/因此我的目标是」等作文腔，必须采用无主语动宾短语的大厂简历书面体；
4. 若原句缺少量化数字，R 环节写成可核验的定性业务交付与流程成果（方案 A），严禁插入 [待补数据] 等占位符，并立即删除一切未经证实的硬业绩数字！${isFinal ? '\n这是最后一次精修，必须严格满足 STAR 要求并彻底更换句式。' : ''}
只输出 JSON：{"alignments":[{"block_id":"","fact_core":"","star_draft":{"s_t":"","a":"","r":""},"alignment_type":"supported_optimize|improvable","rewritten_label":"","rewritten_text":"","matched_jd_keywords":[],"reason":"","jd_evidence":"","needs_user_fact":false}]}`;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            if (isDraftCancelled(ownerId, draftId)) return;
            try {
              const retryRes = await askJson([
                { role: 'system', content: retrySystem },
                {
                  role: 'user',
                  content: JSON.stringify({
                    jd_fit_level: fitProfile.level,
                    blind_mode: fitProfile.blindMode,
                    max_orig_retention_pct: Math.round(fitProfile.maxOrigRetention * 100),
                    max_jaccard_pct: Math.round(fitProfile.maxJaccard * 100),
                    require_star_score: fitProfile.requireStarScore,
                    role_terminology: jdAnalysis.role_terminology,
                    jd_action_pillars: jdAnalysis.jd_action_pillars,
                    retry_round: round,
                    failed_blocks: retryPayload
                  })
                }
              ], {
                maxTokens: fitProfile.maxTokensRetry,
                temperature: retryTemperature,
                reasoningEffort: fitProfile.retryReasoning
              });
              if (isDraftCancelled(ownerId, draftId)) return;
              const rawList = retryRes?.alignments || retryRes?.items || retryRes?.blocks
                || retryRes?.results || retryRes?.failed_blocks;
              const rawItems = Array.isArray(retryRes)
                ? retryRes
                : Array.isArray(rawList)
                  ? rawList
                  : (retryRes && typeof retryRes === 'object' && (retryRes.block_id || (batch.length === 1 && retryRes.rewritten_text)))
                    ? [retryRes]
                    : [];
              const items = rawItems
                .map((item) => {
                  if (!item || typeof item !== 'object') return null;
                  if (!item.block_id && batch.length === 1 && rawItems.length === 1) {
                    return { ...item, block_id: batch[0].block.block_id };
                  }
                  return item;
                })
                .filter((item) => item?.block_id);
              if (!items.length) {
                if (attempt === 1) continue;
                failedBatches += 1;
                console.error(JSON.stringify({
                  level: 'warn',
                  event: 'rewrite_stage4_retry_failed',
                  draft_id: draftId,
                  round,
                  reason: 'empty_alignments',
                  raw_keys: retryRes && typeof retryRes === 'object'
                    ? (Array.isArray(retryRes) ? ['<array>'] : Object.keys(retryRes))
                    : [],
                  block_ids: batch.map((target) => target.block.block_id)
                }));
                return;
              }
              for (const item of items) {
                if (!item?.block_id) continue;
                const normalized = fitProfile.blindMode && !item.alignment_type
                  ? { ...item, alignment_type: 'supported_optimize' }
                  : item;
                alignmentById.set(normalized.block_id, normalized);
              }
              return;
            } catch (err) {
              if (attempt === 1) continue;
              failedBatches += 1;
              console.error(JSON.stringify({
                level: 'warn',
                event: 'rewrite_stage4_retry_failed',
                draft_id: draftId,
                round,
                block_ids: batch.map((target) => target.block.block_id),
                error: err?.message
              }));
            }
          }
        });
        return failedBatches;
      };

      if (isDraftCancelled(ownerId, draftId)) return;
      const initialFailedTargets = collectRetryTargets();
      const retryTriggeredCount = initialFailedTargets.length;
      let retryRounds = 0;
      let retryFailedBatches = 0;
      if (initialFailedTargets.length > 0) {
        if (isDraftCancelled(ownerId, draftId)) return;
        updateDraftProgress(ownerId, draftId, 88, `步骤 8 · 质量门禁发现 ${initialFailedTargets.length} 条正文需深化重构或去编造，正在高并发精准回炉…`);
        retryRounds = 1;
        retryFailedBatches += await runRetryRound(initialFailedTargets, 1);
        if (isDraftCancelled(ownerId, draftId)) return;
        const round2Targets = collectRound2Targets();
        if (round2Targets.length > 0) {
          if (isDraftCancelled(ownerId, draftId)) return;
          updateDraftProgress(ownerId, draftId, 91, `步骤 8 · 复检仍有 ${round2Targets.length} 条残留超标，正在执行第 2 轮快速精准压线…`);
          retryRounds = 2;
          retryFailedBatches += await runRetryRound(round2Targets, 2);
          if (isDraftCancelled(ownerId, draftId)) return;
        }
      }

      // Final safety net: point-strip fabricated KPIs, remove residual first-person
      // essay tone, and guarantee a valid business label for every blind passage.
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
          deepMode,
          jdFitLevel: fitProfile.level,
          rewrittenLabel: item.rewritten_label || ''
        });
        const firstPersonHit = FIRST_PERSON_ESSAY_RE.test(String(item.rewritten_text || ''));
        const labelNeedsFix = fitProfile.blindMode && !normalizeValidLabel(item.rewritten_label);
        if (guard.fabricatedMetrics.length > 0 || PLACEHOLDER_RE.test(String(item.rewritten_text || '')) || firstPersonHit || labelNeedsFix) {
          let sanitized = sanitizeFabricatedKpis(item.rewritten_text, guard.fabricatedMetrics);
          let remaining = extractHardFabricatedMetrics(sanitized, `${origBody}\n${allowedFactText}`);
          for (let pass = 0; remaining.length > 0 && pass < 3; pass += 1) {
            sanitized = sanitizeFabricatedKpis(sanitized, remaining);
            remaining = extractHardFabricatedMetrics(sanitized, `${origBody}\n${allowedFactText}`);
          }
          if (remaining.length > 0) {
            sanitized = stripSpecificMetricTokens(sanitized, remaining)
              .replace(new RegExp(PLACEHOLDER_RE.source, 'g'), '')
              .replace(/\s{2,}/g, ' ')
              .replace(/([，、；])\s*([，。；！？])/g, '$2')
              .replace(/^[，、；\s]+/, '')
              .trim();
          }
          sanitized = sanitizeFirstPersonEssay(sanitized)
            .replace(new RegExp(PLACEHOLDER_RE.source, 'g'), '')
            .trim();
          if (sanitized) {
            const notes = [];
            if (guard.fabricatedMetrics.length) notes.push(`已自动剔除未证实量化数字（${guard.fabricatedMetrics.join('、')}）`);
            if (firstPersonHit) notes.push('已清理第一人称/作文腔');
            if (labelNeedsFix) notes.push('已回填具体业务小标题');
            if (PLACEHOLDER_RE.test(String(item.rewritten_text || ''))) notes.push('已自动清理未填充占位符');
            const nextLabel = fitProfile.blindMode
              ? (normalizeValidLabel(item.rewritten_label) || synthesizeBlindLabel({ item, planItem, targetKeywords }))
              : item.rewritten_label;
            alignmentById.set(block.block_id, {
              ...item,
              rewritten_text: sanitized,
              ...(fitProfile.blindMode ? { rewritten_label: nextLabel } : {}),
              needs_user_fact: false,
              reason: `${text(item.reason, 420)}${item.reason ? '；' : ''}${notes.join('；')}`
            });
          }
        }
      }

      if (fitProfile.blindMode) {
        for (const block of editable) {
          const item = alignmentById.get(block.block_id);
          if (!item) continue;
          const validLabel = normalizeValidLabel(item.rewritten_label);
          if (!validLabel) {
            const planItem = bulletPlanById.get(block.block_id) || {};
            alignmentById.set(block.block_id, {
              ...item,
              rewritten_label: synthesizeBlindLabel({ item, planItem, targetKeywords })
            });
          } else if (validLabel !== item.rewritten_label) {
            alignmentById.set(block.block_id, { ...item, rewritten_label: validLabel });
          }
        }
      }

      stageTimingsMs.stage4 = Date.now() - s4Start;
      stageTimingsMs.total = Date.now() - totalStart;

      const rewriteMetrics = buildRewriteMetrics({
        editable,
        alignmentById,
        fitProfile,
        targetKeywords,
        allowedFactText,
        retryTriggeredCount,
        retryRounds,
        retryFailedBatches,
        stageTimingsMs,
        jdCacheHit,
        mergedStage12
      });
      alignments = editable
        .map((b) => alignmentById.get(b.block_id))
        .filter(Boolean)
        .map((item) => normalizeAlignmentEvidence({ ...item, body_only: true }));
      report = {
        jd_fit_level: fitProfile.level,
        jd_fit_tier: { id: fitProfile.id, label: fitProfile.label },
        match_tier: matchTier,
        ats_before: beforeCoverage,
        rewrite_metrics: rewriteMetrics,
        transfer_bridges: transferBridges,
        summary_text: summaryText,
        summary_enabled: includeSummary !== false,
        reordered_skill_block_ids: reorderedSkillIds,
        rewritten_skills: rewrittenSkills,
        gaps: [...new Set([...(jdAnalysis.gaps || []), ...allGaps])].slice(0, 12),
        risks: [...new Set(allRisks)].slice(0, 12)
      };
      if (isDraftCancelled(ownerId, draftId)) return;
      updateDraftProgress(ownerId, draftId, 95, '步骤 8–9 · 正在生成岗位专属草稿与 ATS 覆盖率报告…');
    }

    if (isDraftCancelled(ownerId, draftId)) return;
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

    if (isDraftCancelled(ownerId, draftId)) return;
    run(`UPDATE resume_rewrite_drafts SET jd_analysis_json=?, alignment_json=?, blocks_json=?, report_json=?,
      progress_percent=100, progress_label=?, status='ready', updated_at=? WHERE id=? AND owner_id=?`,
    [
      JSON.stringify(jdAnalysis || {}),
      JSON.stringify({ alignments, blocked_blocks: built.blocked_blocks, intensity, jd_fit_level: fitProfile.level }),
      JSON.stringify(built.blocks),
      JSON.stringify(built.report),
      built.report.optimized_count ? '生成完成！' : '未生成有效改写',
      nowIso(),
      draftId,
      ownerId
    ]);
  } catch (error) {
    if (isDraftCancelled(ownerId, draftId)) return;
    run("UPDATE resume_rewrite_drafts SET status='failed', progress_percent=100, progress_label=?, error_message=?, updated_at=? WHERE id=? AND owner_id=?",
      ['生成失败：' + (error?.message || '模型暂时不可用'), text(error?.message || '模型暂时不可用', 500), nowIso(), draftId, ownerId]);
  } finally {
    inFlightDraftIds.delete(draftId);
    cancelledDraftIds.delete(draftId);
  }
}

function reorderSkillBlocks(blocks, reorderedIds = []) {
  if (!Array.isArray(reorderedIds) || !reorderedIds.length) return blocks;
  const skillIndices = [];
  const skillById = new Map();
  blocks.forEach((b, idx) => {
    if (isSkillBlock(b)) {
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
  const skillRewriteById = new Map(
    (Array.isArray(report?.rewritten_skills) ? report.rewritten_skills : [])
      .filter((s) => s?.block_id && typeof s?.rewritten_text === 'string')
      .map((s) => [String(s.block_id), text(s.rewritten_text, 300).replace(/\s*\n\s*/g, ' ').trim()])
  );
  const byId = new Map((Array.isArray(alignments) ? alignments : []).map((item) => [String(item?.block_id || ''), item]));
  const blocked = [];
  const needs = [];
  let blocks = source.map((block) => {
    const editable = editableBlock(block);
    const skillOverride = !editable && isSkillBlock(block) ? skillRewriteById.get(block.block_id) : '';
    const item = editable ? byId.get(block.block_id) || {} : {};
    const hasDelta = Boolean(item.alignment_type);
    let alignment = editable
      ? (BLOCK_ALIGNMENTS.has(item.alignment_type) ? item.alignment_type : (hasDelta ? 'improvable' : 'unchanged'))
      : (skillOverride && !sameContent(block.original_text, skillOverride) ? 'supported_optimize' : 'unchanged');
    const validLabel = normalizeValidLabel(item.rewritten_label);
    let rewritten = editable
      ? preserveDescription(
          block,
          text(item.rewritten_text, 4000).replace(/\s*\n\s*/g, ' '),
          item.body_only === true,
          false,
          validLabel || undefined
        )
      : (skillOverride ? preserveDescription(block, skillOverride, false, false) : block.original_text);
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
      reason: editable ? text(item.reason, 600) : (alignment === 'supported_optimize' ? '按目标 JD 术语重整技能分组与表达' : ''),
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
      optimized_count: blocks.filter((b) => b.editable && b.kind !== 'summary' && b.alignment_type === 'supported_optimize').length,
      improvable_count: blocks.filter((b) => b.editable && b.kind !== 'summary' && b.alignment_type === 'improvable').length,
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
  jdFitLevel = undefined,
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
  const fitProfile = resolveJdFitProfile(jdFitLevel, intensity);
  const rewriteIntensity = fitProfile.id === 'polish' ? 'light' : 'deep';
  const draftId = newId('rwdraft');
  const now = nowIso();
  const proposed = defaultName(resume, app);
  const initialSummaryEnabled = includeSummary === false ? 0 : 1;
  const initialReport = {
    jd_fit_level: fitProfile.level,
    jd_fit_tier: { id: fitProfile.id, label: fitProfile.label }
  };

  run(`INSERT INTO resume_rewrite_drafts
    (id, owner_id, source_resume_id, application_id, status, jd_analysis_json, alignment_json,
     blocks_json, report_json, proposed_name, progress_percent, progress_label, summary_enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'ready', '{}', '{}', '[]', ?, ?, 15, ?, ?, ?, ?)`,
  [draftId, ownerId, resume.id, app.id, JSON.stringify(initialReport), proposed, '步骤 1–2 · 正在语义结构化简历与读取完整 JD…', initialSummaryEnabled, now, now]);

  inFlightDraftIds.add(draftId);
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
      jdFitLevel: fitProfile.level,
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
  const report = safeJsonParse(row.report_json, {}) || {};
  const skillRewriteById = new Map(
    (Array.isArray(report?.rewritten_skills) ? report.rewritten_skills : [])
      .filter((s) => s?.block_id && typeof s?.rewritten_text === 'string')
      .map((s) => [String(s.block_id), text(s.rewritten_text, 300).replace(/\s*\n\s*/g, ' ').trim()])
  );
  const savedBySource = new Map(saved.map((block) => [JSON.stringify([block.section, block.original_text]), block]));
  const savedById = new Map(saved.map((block) => [block.block_id, block]));
  const links = new Map((source.layout_meta?.links || []).map(({ line, url }) => [norm(line), url]));
  const layoutWithStruct = { ...(source.layout_meta || {}), ...(source.structured_resume ? { structured_resume: source.structured_resume } : {}) };
  let base = buildRewriteBlocks(source.text, [], {}, layoutWithStruct).blocks;

  // Preserve reordered skill order if saved has skills in a specific order
  const savedSkillIds = saved.filter((b) => isSkillBlock(b)).map((b) => b.block_id);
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
      if (isSkillBlock(block)) {
        const sameId = savedById.get(block.block_id);
        const prior = sameId?.original_text === block.original_text && isSkillBlock(sameId) ? sameId
          : savedBySource.get(JSON.stringify([block.section, block.original_text]));
        const skillText = prior?.rewritten_text && !sameContent(block.original_text, prior.rewritten_text)
          ? prior.rewritten_text
          : (skillRewriteById.get(block.block_id) ? preserveDescription(block, skillRewriteById.get(block.block_id), false, false) : block.original_text);
        if (skillText && !sameContent(block.original_text, skillText)) {
          return {
            ...block,
            rewritten_text: skillText,
            alignment_type: 'supported_optimize',
            reason: text(prior?.reason, 600) || '按目标 JD 术语重整技能分组与表达'
          };
        }
      }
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
  const row = one('SELECT id, status, progress_percent FROM resume_rewrite_drafts WHERE id = ? AND owner_id = ?', [String(id || ''), ownerId]);
  if (!row) throw new AppError(404, 'REWRITE_DRAFT_NOT_FOUND', '简历改写草稿不存在');
  if (inFlightDraftIds.has(row.id) || (row.status === 'ready' && Number(row.progress_percent ?? 100) < 100)) {
    cancelledDraftIds.add(row.id);
  }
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
