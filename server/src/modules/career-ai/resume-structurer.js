import { chatAgent, agentAvailable } from '../agent/llm.js';

const EN_MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*';
const SINGLE_DATE = `(?:\\d{1,2}\\/20\\d{2}|20\\d{2}[./-]\\d{1,2}(?:[./-]\\d{1,2})?|20\\d{2}年\\d{1,2}月(?:\\d{1,2}日)?|${EN_MONTH}\\.?\\s+20\\d{2})`;
const YEAR_RANGE = `(?:20\\d{2}\\s*[-–—至~]\\s*(?:20\\d{2}|至今|今|Present))`;
const DATE_EXPR = `(?:${SINGLE_DATE}(?:\\s*[-–—至~]\\s*(?:${SINGLE_DATE}|[\\d./-]+|至今|今|Present))?|${YEAR_RANGE})`;
const DATE_ONLY_RE = new RegExp(`^${DATE_EXPR}$`, 'i');
const TRAILING_DATE_RE = new RegExp(`(?:\\s+|(?<=[\\p{Script=Han}A-Za-z)）]))(${DATE_EXPR})(?:\\s+[\\p{Script=Han}A-Za-z]{2,8})?$`, 'iu');
const LEADING_DATE_RE = new RegExp(`^(${DATE_EXPR})\\s+(.+)$`, 'i');
const BULLET_PREFIX_RE = /^(?:[·•●▪◦]|[-*]\s|\d+[.)、]\s|[①②③④⑤⑥⑦⑧⑨⑩])/;
const INLINE_LABEL_RE = /^([\p{L}\p{N}][\p{L}\p{N}\s/&+·（）()_-]{0,23})[：:]\s*(.+)$/u;
const ROLE_LINE_RE = /^(?:[^，。；！？]{1,28}(?:实习生|实习|助理|工程师|顾问|专员|研究员|经理|主管|策划|运营|分析))(?:\s*[｜|]\s*[^，。；！？]{1,25})?$/;

const SECTION_NAMES = '基本信息|个人信息|教育背景|教育经历|工作经历|实习经历|项目经历|校园经历|研究经历|科研经历|实践经历|相关经历|社团经历|组织经历|专业背景|荣誉\\s*[&＆与及]\\s*技能|专业技能|个人技能|技能证书|技能|证书|获奖经历|获奖|荣誉|自我评价|求职意向|个人总结|其他经历|其他|兴趣爱好|资格证书|志愿经历|语言能力';
const BILINGUAL_SUFFIX = '(?:\\s*(?:[/｜|·\\-–—]\\s*[A-Za-z][A-Za-z\\s&/()-]{1,30}|[（(][A-Za-z\\s&/-]{2,30}[）)]|\\s+[A-Z][A-Za-z\\s&/()-]{2,30}))?';
const HEADING_EXACT_RE = new RegExp(`^(?:\\d{1,2}[.、\\s]+|[■◆●▪►▸]\\s*)?(?:【)?(${SECTION_NAMES})${BILINGUAL_SUFFIX}(?:】)?[：:]?$`);
const HEADING_INLINE_RE = new RegExp(`^(?:\\d{1,2}[.、\\s]+|[■◆●▪►▸]\\s*)?(${SECTION_NAMES})[：:]\\s*(.+)$`);

const EXP_SECTION_SET = new Set(['工作经历', '实习经历', '项目经历', '校园经历', '研究经历', '科研经历', '实践经历', '相关经历', '社团经历', '组织经历', '志愿经历']);
const SKILL_SECTION_SET = new Set(['荣誉&技能', '专业技能', '个人技能', '技能证书', '技能', '证书', '获奖经历', '获奖', '荣誉', '语言能力', '资格证书']);
const EDU_SECTION_SET = new Set(['教育背景', '教育经历']);
const BASICS_SECTION_SET = new Set(['基本信息', '个人信息']);

const EXP_TITLE_ALIASES = new Map([
  ['工作经验', '工作经历'],
  ['实习经验', '实习经历'],
  ['项目经验', '项目经历'],
  ['科研经验', '科研经历'],
  ['研究经验', '研究经历']
]);

function trim(value, max = 1000) {
  return String(value == null ? '' : value).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, max);
}

function stripBulletMarker(value) {
  return trim(value).replace(/^[·•●▪◦]\s*|^[-*]\s+/, '').trim();
}

function normKey(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeSectionKey(raw) {
  const cleaned = trim(raw, 60).replace(/\s*[&＆与及]\s*/g, '&');
  if (EXP_TITLE_ALIASES.has(cleaned)) return EXP_TITLE_ALIASES.get(cleaned);
  return cleaned;
}

function parseHeading(line) {
  const exact = line.match(HEADING_EXACT_RE);
  if (exact) return { key: normalizeSectionKey(exact[1]), title: trim(line.replace(/[：:]$/, ''), 60), rest: '' };
  const inline = line.match(HEADING_INLINE_RE);
  if (inline) return { key: normalizeSectionKey(inline[1]), title: normalizeSectionKey(inline[1]), rest: trim(inline[2], 1000) };
  return null;
}

function splitLabelAndText(raw) {
  const cleaned = stripBulletMarker(raw);
  const match = cleaned.match(INLINE_LABEL_RE);
  if (match && match[1].length <= 24) {
    return { label: trim(match[1], 30), text: trim(match[2], 2000) };
  }
  return { label: '', text: cleaned };
}

function extractCoreChars(value) {
  return String(value || '').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');
}

function collectCanonicalText(canonical) {
  if (!canonical || typeof canonical !== 'object') return '';
  const parts = [];
  const b = canonical.basics || {};
  parts.push(b.name, b.phone, b.email, b.birth_or_age, b.location, b.target_role, b.availability, ...(Array.isArray(b.extra) ? b.extra : []));
  for (const edu of canonical.education || []) {
    parts.push(edu?.school, edu?.major, edu?.degree, edu?.period, ...(Array.isArray(edu?.details) ? edu.details : []));
  }
  for (const sec of canonical.experience_sections || []) {
    parts.push(sec?.title);
    for (const entry of sec?.entries || []) {
      parts.push(entry?.organization, entry?.role, entry?.location, entry?.period);
      for (const bullet of entry?.bullets || []) {
        parts.push(bullet?.label, bullet?.text);
      }
    }
  }
  if (canonical.skills_and_honors) {
    parts.push(canonical.skills_and_honors.title);
    for (const item of canonical.skills_and_honors.items || []) {
      parts.push(item?.label, item?.text);
    }
  }
  for (const sec of canonical.other_sections || []) {
    parts.push(sec?.title, ...(Array.isArray(sec?.lines) ? sec.lines : []));
  }
  return parts.filter(Boolean).join(' ');
}

export function computeCanonicalCoverage(resumeText, canonical) {
  const origLen = extractCoreChars(resumeText).length;
  if (!origLen) return 0;
  const canonicalLen = extractCoreChars(collectCanonicalText(canonical)).length;
  return canonicalLen / origLen;
}

export function normalizeCanonicalResume(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw.basics && typeof raw.basics === 'object' ? raw.basics : {};
  const basics = {
    name: trim(b.name, 80),
    phone: trim(b.phone, 40),
    email: trim(b.email, 120),
    birth_or_age: trim(b.birth_or_age, 40),
    location: trim(b.location, 60),
    target_role: trim(b.target_role, 120),
    availability: trim(b.availability, 80),
    extra: (Array.isArray(b.extra) ? b.extra : []).map((x) => trim(x, 200)).filter(Boolean).slice(0, 8)
  };
  const education = (Array.isArray(raw.education) ? raw.education : []).map((edu) => {
    if (!edu || typeof edu !== 'object') return null;
    const school = trim(edu.school, 120);
    const major = trim(edu.major, 120);
    const degree = trim(edu.degree, 60);
    const period = trim(edu.period, 80);
    const details = (Array.isArray(edu.details) ? edu.details : []).map((d) => stripBulletMarker(d)).filter(Boolean).slice(0, 10);
    if (!school && !major && !degree && !details.length) return null;
    return { school, major, degree, period, details };
  }).filter(Boolean).slice(0, 8);

  const experience_sections = (Array.isArray(raw.experience_sections) ? raw.experience_sections : []).map((sec) => {
    if (!sec || typeof sec !== 'object') return null;
    const title = normalizeSectionKey(sec.title || '工作经历') || '工作经历';
    const entries = (Array.isArray(sec.entries) ? sec.entries : []).map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const organization = trim(entry.organization, 160);
      const role = trim(entry.role, 120);
      const location = trim(entry.location, 60);
      const period = trim(entry.period, 80);
      const link_url = typeof entry.link_url === 'string' && /^https?:\/\//i.test(entry.link_url.trim()) ? entry.link_url.trim() : null;
      const bullets = (Array.isArray(entry.bullets) ? entry.bullets : []).map((bullet) => {
        if (typeof bullet === 'string') return splitLabelAndText(bullet);
        if (!bullet || typeof bullet !== 'object') return null;
        const label = trim(bullet.label, 30).replace(/[：:]$/, '');
        const text = stripBulletMarker(bullet.text);
        if (!label && !text) return null;
        return { label, text };
      }).filter((item) => item && (item.label || item.text)).slice(0, 20);
      if (!organization && !role) return null;
      return { organization, role, location, period, link_url, bullets };
    }).filter(Boolean).slice(0, 15);
    if (!entries.length) return null;
    return { title, entries };
  }).filter(Boolean).slice(0, 8);

  const rawSkills = raw.skills_and_honors && typeof raw.skills_and_honors === 'object' ? raw.skills_and_honors : {};
  const skillItems = (Array.isArray(rawSkills.items) ? rawSkills.items : []).map((item) => {
    if (typeof item === 'string') return splitLabelAndText(item);
    if (!item || typeof item !== 'object') return null;
    const label = trim(item.label, 30).replace(/[：:]$/, '');
    const text = stripBulletMarker(item.text);
    if (!label && !text) return null;
    return { label, text };
  }).filter((item) => item && (item.label || item.text)).slice(0, 24);
  const skills_and_honors = {
    title: trim(rawSkills.title, 40) || '荣誉&技能',
    items: skillItems
  };

  const other_sections = (Array.isArray(raw.other_sections) ? raw.other_sections : []).map((sec) => {
    if (!sec || typeof sec !== 'object') return null;
    const title = trim(sec.title, 60);
    const lines = (Array.isArray(sec.lines) ? sec.lines : []).map((l) => trim(l, 500)).filter(Boolean).slice(0, 20);
    if (!title || !lines.length) return null;
    return { title, lines };
  }).filter(Boolean).slice(0, 8);

  if (!basics.name && !education.length && !experience_sections.length && !skills_and_honors.items.length) {
    return null;
  }
  return {
    schema_version: 1,
    basics,
    education,
    experience_sections,
    skills_and_honors,
    other_sections
  };
}

function parseBasicsLines(lines, basics) {
  for (const line of lines) {
    const segments = line.split(/\s*[|｜]\s*/).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      if (DATE_ONLY_RE.test(seg)) continue;
      const emailMatch = seg.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      if (emailMatch && !basics.email) {
        basics.email = emailMatch[0];
        continue;
      }
      const phoneMatch = seg.match(/(?:\+?86[-\s]?)?(1[3-9]\d{9})/);
      if (phoneMatch && !basics.phone) {
        basics.phone = phoneMatch[1];
        continue;
      }
      const labeled = seg.match(INLINE_LABEL_RE);
      if (labeled) {
        const key = labeled[1].trim();
        const val = labeled[2].trim();
        if (/^(姓名|名字)$/.test(key) && !basics.name) { basics.name = val; continue; }
        if (/^(电话|手机|联系方式)$/.test(key)) {
          if (/@/.test(val) && !basics.email) basics.email = val;
          else if (!basics.phone) basics.phone = val;
          continue;
        }
        if (/^(邮箱|email|e-mail)$/i.test(key) && !basics.email) { basics.email = val; continue; }
        if (/^(出生|生日|年龄|出生年月)/.test(key) && !basics.birth_or_age) { basics.birth_or_age = val; continue; }
        if (/^(城市|现居|地点|所在地)$/.test(key) && !basics.location) { basics.location = val; continue; }
        if (/^(求职意向|期望岗位|目标岗位|意向岗位)$/.test(key) && !basics.target_role) { basics.target_role = val; continue; }
        if (/^(到岗时间|入职时间|实习时间|可实习)$/.test(key) && !basics.availability) { basics.availability = val; continue; }
        basics.extra.push(seg);
        continue;
      }
      if (/^(?:[\p{Script=Han}]{2,5}|[A-Za-z][A-Za-z\s.-]{2,28})$/u.test(seg)
        && !/(男|女|本科|硕士|博士|大专|专业|大学|学院|公司|技能|经验)/.test(seg)
        && !basics.name) {
        basics.name = seg;
        continue;
      }
      if (/^(男|女)$/.test(seg) || /^\d{2}岁$/.test(seg)) {
        if (!basics.birth_or_age) basics.birth_or_age = seg;
        else basics.extra.push(seg);
        continue;
      }
      basics.extra.push(seg);
    }
  }
}

function parseEntryTitleAndDate(line) {
  const trailing = line.match(TRAILING_DATE_RE);
  if (trailing) {
    return {
      title: trim(line.slice(0, trailing.index), 200),
      period: trim(trailing[1], 80)
    };
  }
  const leading = line.match(LEADING_DATE_RE);
  if (leading) {
    return {
      title: trim(leading[2], 200),
      period: trim(leading[1], 80)
    };
  }
  return { title: trim(line, 200), period: '' };
}

export function deterministicStructureResume(resumeText, { links = [] } = {}) {
  const rawLines = String(resumeText || '').replace(/\r\n?/g, '\n').split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim().replace(/^\uF0B7\s*/, '• '))
    .filter(Boolean);
  if (rawLines.length < 3) return null;

  const sections = [];
  let currentSec = { key: '__top__', title: '__top__', lines: [] };
  for (const line of rawLines) {
    const heading = parseHeading(line);
    if (heading) {
      if (currentSec.lines.length || currentSec.key !== '__top__') sections.push(currentSec);
      currentSec = { key: heading.key, title: heading.title, lines: heading.rest ? [heading.rest] : [] };
    } else {
      currentSec.lines.push(line);
    }
  }
  if (currentSec.lines.length || currentSec.key !== '__top__') sections.push(currentSec);

  const basics = { name: '', phone: '', email: '', birth_or_age: '', location: '', target_role: '', availability: '', extra: [] };
  const orphanDates = [];
  const education = [];
  const experience_sections = [];
  const skillItems = [];
  let skillTitle = '荣誉&技能';
  const other_sections = [];
  const linkMap = new Map((Array.isArray(links) ? links : []).map((l) => [normKey(l?.line), l?.url]).filter(([, u]) => /^https?:\/\//i.test(u || '')));

  for (const sec of sections) {
    if (sec.key === '__top__') {
      const topBasicLines = [];
      for (const line of sec.lines) {
        if (DATE_ONLY_RE.test(line)) {
          orphanDates.push(line);
        } else {
          topBasicLines.push(line);
        }
      }
      parseBasicsLines(topBasicLines, basics);
      continue;
    }
    if (BASICS_SECTION_SET.has(sec.key) || sec.key === '求职意向') {
      if (sec.key === '求职意向' && sec.lines.length && !basics.target_role && !sec.lines[0].includes('：')) {
        basics.target_role = sec.lines[0];
        parseBasicsLines(sec.lines.slice(1), basics);
      } else {
        parseBasicsLines(sec.lines, basics);
      }
      continue;
    }
    if (EDU_SECTION_SET.has(sec.key)) {
      let currentEdu = null;
      let pendingDate = '';
      for (const line of sec.lines) {
        if (DATE_ONLY_RE.test(line)) {
          if (currentEdu && !currentEdu.period) currentEdu.period = line;
          else pendingDate = line;
          continue;
        }
        const isDetail = BULLET_PREFIX_RE.test(line) || /^(?:总\s*GPA|GPA|核心课程|主修课程|专业课程|荣誉|排名|成绩)[：:\s]/i.test(line);
        if (!isDetail) {
          const { title, period } = parseEntryTitleAndDate(line);
          const resolvedPeriod = period || pendingDate || (orphanDates.length && !currentEdu ? orphanDates.shift() : '');
          pendingDate = '';
          const degreeMatch = title.match(/(本科|硕士|博士|研究生|大专|学士)/);
          const degree = degreeMatch ? degreeMatch[1] : '';
          const cleanTitle = degree ? title.replace(degreeMatch[0], ' ').replace(/\s+/g, ' ').trim() : title;
          const tokens = cleanTitle.split(/\s+/).filter(Boolean);
          const schoolLike = /(大学|学院|学校|University|College|Institute|School)/i.test(cleanTitle);
          if (!currentEdu || schoolLike || resolvedPeriod) {
            currentEdu = {
              school: tokens[0] || cleanTitle,
              major: tokens.slice(1).join(' '),
              degree,
              period: resolvedPeriod,
              details: []
            };
            education.push(currentEdu);
          } else if (!currentEdu.major) {
            currentEdu.major = cleanTitle;
            if (degree && !currentEdu.degree) currentEdu.degree = degree;
          } else {
            currentEdu.details.push(stripBulletMarker(line));
          }
        } else if (currentEdu) {
          currentEdu.details.push(stripBulletMarker(line));
        }
      }
      continue;
    }
    if (EXP_SECTION_SET.has(sec.key)) {
      const entries = [];
      let currentEntry = null;
      let pendingDate = '';
      for (let i = 0; i < sec.lines.length; i += 1) {
        const line = sec.lines[i];
        if (DATE_ONLY_RE.test(line)) {
          if (currentEntry && !currentEntry.period && !currentEntry.bullets.length) currentEntry.period = line;
          else pendingDate = line;
          continue;
        }
        const isBullet = BULLET_PREFIX_RE.test(line);
        const hasColon = INLINE_LABEL_RE.test(line);
        const nextLine = sec.lines[i + 1] || '';
        const { title, period } = parseEntryTitleAndDate(line);
        const isSubtitle = currentEntry && !isBullet && !period && (ROLE_LINE_RE.test(line) || /^【.+】$/.test(line));
        const looksLikeEntryHeader = !isBullet && (
          Boolean(period)
          || (!hasColon && line.length <= 52 && !/[，。；！？]$/.test(line)
            && (BULLET_PREFIX_RE.test(nextLine) || INLINE_LABEL_RE.test(nextLine) || ROLE_LINE_RE.test(nextLine) || DATE_ONLY_RE.test(nextLine)))
        );
        if (isSubtitle && !currentEntry.role && !currentEntry.bullets.length) {
          const [rolePart, locPart] = line.replace(/^【|】$/g, '').split(/\s*[｜|]\s*/);
          currentEntry.role = trim(rolePart, 120);
          if (locPart && !currentEntry.location) currentEntry.location = trim(locPart, 60);
          continue;
        }
        if (looksLikeEntryHeader || !currentEntry) {
          const resolvedPeriod = period || pendingDate || (orphanDates.length && !entries.length ? orphanDates.shift() : '');
          pendingDate = '';
          const linkUrl = linkMap.get(normKey(line)) || null;
          currentEntry = {
            organization: title || sec.key,
            role: '',
            location: '',
            period: resolvedPeriod,
            link_url: linkUrl,
            bullets: []
          };
          entries.push(currentEntry);
          if (!looksLikeEntryHeader && (isBullet || hasColon || line.length > 20)) {
            currentEntry.bullets.push(splitLabelAndText(line));
          }
          continue;
        }
        currentEntry.bullets.push(splitLabelAndText(line));
      }
      if (entries.length) experience_sections.push({ title: sec.key, entries });
      continue;
    }
    if (SKILL_SECTION_SET.has(sec.key)) {
      if (sec.key !== '语言能力') skillTitle = sec.title || '荣誉&技能';
      for (const line of sec.lines) {
        if (DATE_ONLY_RE.test(line)) continue;
        skillItems.push(splitLabelAndText(line));
      }
      continue;
    }
    other_sections.push({ title: sec.title || sec.key, lines: sec.lines });
  }

  const canonical = normalizeCanonicalResume({
    schema_version: 1,
    basics,
    education,
    experience_sections,
    skills_and_honors: { title: skillTitle, items: skillItems },
    other_sections
  });
  if (!canonical) return null;
  if (extractCoreChars(resumeText).length >= 120 && computeCanonicalCoverage(resumeText, canonical) < 0.65) {
    return null;
  }
  return canonical;
}

const STRUCTURER_SYSTEM = `你是严谨的中文/双语简历语义结构化解析引擎。将输入的原始简历文本（可能存在双栏提取乱序，例如教育背景或技能排在最前面、姓名与基本信息排在后面，或日期孤立浮在开头）严格还原并归类为标准 Canonical Resume JSON。
只输出合法 JSON，不要 Markdown，不要解释。Schema：
{
  "schema_version": 1,
  "basics": {
    "name": "",
    "phone": "",
    "email": "",
    "birth_or_age": "",
    "location": "",
    "target_role": "",
    "availability": "",
    "extra": []
  },
  "education": [
    { "school": "", "major": "", "degree": "", "period": "", "details": [] }
  ],
  "experience_sections": [
    {
      "title": "工作经历",
      "entries": [
        {
          "organization": "",
          "role": "",
          "location": "",
          "period": "",
          "link_url": null,
          "bullets": [{ "label": "", "text": "" }]
        }
      ]
    }
  ],
  "skills_and_honors": {
    "title": "荣誉&技能",
    "items": [{ "label": "", "text": "" }]
  },
  "other_sections": [
    { "title": "", "lines": [] }
  ]
}
铁律：
1. 严禁编造、补充或删减任何经历、数字、时间、学校、公司、技能或姓名！所有事实必须来自原文。
2. 即使原文把「教育背景/技能」排在最前面、把「基本信息/姓名/联系方式」排在后面，也必须把姓名与联系方式归入 basics，把学校/专业/GPA 归入 education，把技能/证书/荣誉归入 skills_and_honors。
3. 绝不把日期、章节标题或学校名当作 basics.name；绝不让时间单独占一条没有 organization 或 role 的空 entry，必须把对应时间归入所属学校或经历的 period。
4. experience_sections.title 优先使用标准名称（工作经历/实习经历/项目经历/校园经历/科研经历/实践经历）。
5. 每条经历的 bullets 保留原有小标题（放 label，不含冒号）和完整正文（放 text）；不要合并或丢失任何一条 bullet。`;

function parseJsonObject(raw) {
  const value = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try { return JSON.parse(value); } catch { /* extract */ }
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(value.slice(start, end + 1));
  throw new Error('not json');
}

export async function structureResumeWithLlm(resumeText, { format = 'text', links = [] } = {}) {
  const source = String(resumeText || '').trim();
  if (source.length < 20) return null;
  if (process.env.AGENT_FAKE_MODE === 'true') {
    return deterministicStructureResume(source, { format, links });
  }
  if (!agentAvailable()) return null;

  const baseMessages = [
    { role: 'system', content: STRUCTURER_SYSTEM },
    { role: 'user', content: JSON.stringify({ format, links, resume_text: source.slice(0, 24000) }) }
  ];

  let best = null;
  let bestCoverage = 0;
  const origCoreLen = extractCoreChars(source).length;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const messages = attempt === 0
        ? baseMessages
        : [
            ...baseMessages,
            {
              role: 'user',
              content: '上一版结构化输出遗漏了部分原文内容（字符覆盖率不足 65%）。请完整迁移原简历中每一条教育、实习/工作/项目经历 bullet、技能与基本信息，只输出完整 JSON。'
            }
          ];
      const result = await chatAgent({
        messages,
        responseFormat: { type: 'json_object' },
        temperature: 0.1,
        maxTokens: 4500,
        timeoutMs: 90000,
        reasoningEffort: 'none'
      });
      const parsed = normalizeCanonicalResume(parseJsonObject(result.content));
      if (!parsed) continue;
      const coverage = computeCanonicalCoverage(source, parsed);
      if (coverage > bestCoverage) {
        best = parsed;
        bestCoverage = coverage;
      }
      if (origCoreLen < 120 || coverage >= 0.65) {
        return parsed;
      }
    } catch {
      // Retry or fall back gracefully
    }
  }

  if (best && (origCoreLen < 120 ? bestCoverage >= 0.5 : bestCoverage >= 0.65)) {
    return best;
  }
  return null;
}

function formatContactField(prefix, value) {
  const v = trim(value, 160);
  if (!v) return '';
  if (new RegExp(`^${prefix}[：:]`).test(v)) return v;
  return `${prefix}：${v}`;
}

export function canonicalToTemplateBlocks(canonical, { links = [] } = {}) {
  const normalized = normalizeCanonicalResume(canonical);
  if (!normalized) return [];
  const blocks = [];
  const push = (block) => {
    blocks.push({ block_id: `b${blocks.length + 1}`, ...block });
  };
  const linkMap = new Map(
    (Array.isArray(links) ? links : [])
      .map((l) => [normKey(l?.line), l?.url])
      .filter(([, url]) => /^https?:\/\//i.test(url || ''))
  );

  // 1. Header slots
  const b = normalized.basics;
  if (b.name) {
    push({ section: '基本信息', kind: 'name', slot: 'header_name', original_text: b.name });
  }
  const contactLine1 = [
    formatContactField('电话', b.phone),
    formatContactField('邮箱', b.email),
    b.birth_or_age ? (/(出生|年龄|岁)/.test(b.birth_or_age) ? b.birth_or_age : `出生年月：${b.birth_or_age}`) : '',
    formatContactField('城市', b.location)
  ].filter(Boolean).join(' | ');
  if (contactLine1) {
    push({ section: '基本信息', kind: 'contact', slot: 'header_contact', original_text: contactLine1 });
  }
  const contactLine2 = [
    formatContactField('求职意向', b.target_role),
    formatContactField('到岗时间', b.availability),
    ...(b.extra || [])
  ].filter(Boolean).join(' | ');
  if (contactLine2) {
    push({ section: '基本信息', kind: 'contact', slot: 'header_contact', original_text: contactLine2 });
  }

  // 2. Education slots
  if (normalized.education.length) {
    push({ section: '教育背景', kind: 'heading', slot: 'section_heading', original_text: '教育背景' });
    for (const edu of normalized.education) {
      const headParts = [
        edu.school,
        edu.major ? `${edu.major}${edu.degree ? `（${edu.degree}）` : ''}` : (edu.degree ? `（${edu.degree}）` : ''),
        edu.period
      ].filter(Boolean);
      if (headParts.length) {
        push({ section: '教育背景', kind: 'entry', slot: 'edu_entry', original_text: headParts.join(' ') });
      }
      for (const detail of edu.details || []) {
        const txt = stripBulletMarker(detail);
        if (!txt) continue;
        push({ section: '教育背景', kind: 'bullet', slot: 'edu_detail', original_text: `• ${txt}` });
      }
    }
  }

  // 3. Experience slots
  for (const sec of normalized.experience_sections) {
    const title = sec.title || '工作经历';
    push({ section: title, kind: 'heading', slot: 'section_heading', original_text: title });
    for (const entry of sec.entries) {
      const headTitle = entry.organization || entry.role;
      if (!headTitle) continue;
      const entryText = `${headTitle}${entry.period ? ` ${entry.period}` : ''}`.trim();
      let linkUrl = entry.link_url || linkMap.get(normKey(entryText)) || null;
      if (!linkUrl) {
        for (const [line, url] of linkMap.entries()) {
          if (line.includes(headTitle) || headTitle.includes(line)) { linkUrl = url; break; }
        }
      }
      push({
        section: title,
        kind: 'entry',
        slot: 'exp_entry',
        original_text: entryText,
        ...(linkUrl ? { link_url: linkUrl } : {})
      });
      const subParts = [entry.organization ? entry.role : '', entry.location].filter(Boolean);
      if (subParts.length) {
        push({ section: title, kind: 'subtitle', slot: 'exp_subtitle', original_text: subParts.join(' | ') });
      }
      for (const bullet of entry.bullets || []) {
        const lbl = trim(bullet.label, 30).replace(/[：:]$/, '');
        const txt = stripBulletMarker(bullet.text);
        if (!lbl && !txt) continue;
        const originalText = lbl ? `• ${lbl}：${txt}` : `• ${txt}`;
        push({
          section: title,
          kind: 'bullet',
          slot: 'exp_bullet',
          original_text: originalText,
          ...(lbl ? { label: lbl } : {}),
          body: txt
        });
      }
    }
  }

  // 4. Skills and honors slots
  if (normalized.skills_and_honors?.items?.length) {
    const skillHeading = normalized.skills_and_honors.title || '荣誉&技能';
    push({ section: '荣誉&技能', kind: 'heading', slot: 'section_heading', original_text: skillHeading });
    for (const item of normalized.skills_and_honors.items) {
      const lbl = trim(item.label, 30).replace(/[：:]$/, '');
      const txt = stripBulletMarker(item.text);
      if (!lbl && !txt) continue;
      push({
        section: '荣誉&技能',
        kind: 'bullet',
        slot: 'skill_item',
        original_text: lbl ? `${lbl}：${txt}` : txt,
        ...(lbl ? { label: lbl } : {}),
        body: txt
      });
    }
  }

  // 5. Other sections
  for (const sec of normalized.other_sections) {
    push({ section: sec.title, kind: 'heading', slot: 'section_heading', original_text: sec.title });
    for (const line of sec.lines) {
      const isBullet = BULLET_PREFIX_RE.test(line);
      push({ section: sec.title, kind: isBullet ? 'bullet' : 'paragraph', slot: 'other_line', original_text: line });
    }
  }

  return blocks;
}
