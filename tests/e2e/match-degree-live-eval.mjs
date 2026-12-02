#!/usr/bin/env node
/* 真实 LLM 学历硬门槛匹配质量回归验收。
 *
 * 使用隔离临时 SQLite，强制走 AI_API_* 的真实 OpenAI-compatible 网关，
 * 依次调用 matchJob 执行 7 个脱敏真实风格场景，覆盖学历门槛判断与非学历门槛零回归。
 *
 * 用法：
 *   npm run test:match-live
 * 环境变量：
 *   AI_API_URL / AI_API_KEY / AI_MODEL（必填；缺失或为占位值会明确报错并以退出码 1 结束）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PLACEHOLDER_RE = /^test[-_]|fake|dummy|placeholder/i;

function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

loadDotEnv();
const AI_API_URL = String(process.env.AI_API_URL || '').trim();
const AI_API_KEY = String(process.env.AI_API_KEY || '').trim();
const AI_MODEL = String(process.env.AI_MODEL || '').trim();
if (!AI_API_URL || !AI_API_KEY || !AI_MODEL) {
  fail('缺少真实 AI 凭据：请设置 AI_API_URL / AI_API_KEY / AI_MODEL（不会静默回退假模型）。');
}
if (!/^https?:\/\//i.test(AI_API_URL)) {
  fail(`AI_API_URL 不是合法 HTTP(S) 地址：${AI_API_URL}`);
}
if (PLACEHOLDER_RE.test(AI_API_KEY) || PLACEHOLDER_RE.test(AI_MODEL)) {
  fail('AI_API_KEY 或 AI_MODEL 看起来是测试占位值；真实链路验收必须使用真实模型凭据。');
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tounar-match-live-'));
process.env.DATA_DIR = tempDir;
process.env.DB_PATH = path.join(tempDir, 'tounar.sqlite');
process.env.CLOUD_PERSISTENCE_ENABLED = 'false';
process.env.ENABLE_SCHEDULER = '0';
process.env.ENABLE_MAIL_SCHEDULER = '0';
process.env.ENABLE_REMINDER_SCHEDULER = '0';
if (!process.env.AI_LLM_TIMEOUT_MS) process.env.AI_LLM_TIMEOUT_MS = '60000';

const db = await import('../../server/src/db.js');
const util = await import('../../server/src/util.js');
const { matchJob } = await import('../../server/src/modules/career-ai/llm.js');

const SUPPLEMENT_TEXT = '我已取得 Bachelor of Science 学位';

function buildProfile(resumeText) {
  return {
    summary: resumeText.replace(/\s+/g, ' ').trim().slice(0, 180),
    skills: /SQL/i.test(resumeText) ? [{ name: 'SQL', evidence: 'SQL' }] : [],
    experiences: [],
    industries: [],
    strengths: [],
    constraints: []
  };
}

function gateByCategory(result, category) {
  return (Array.isArray(result?.hard_gates) ? result.hard_gates : [])
    .find((gate) => gate?.category === category) || null;
}

function verifyCaseA(result) {
  const errors = [];
  const degree = gateByCategory(result, 'degree');
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else {
    if (degree.result !== '满足') errors.push(`degree.result 预期 满足，实际 ${degree.result}`);
    if (degree.blocking !== false) errors.push(`degree.blocking 预期 false，实际 ${degree.blocking}`);
    if (!String(degree.resume_evidence || '').trim()) errors.push('degree.resume_evidence 不能为空');
  }
  return errors;
}

function verifyCaseB(result) {
  return verifyCaseA(result);
}

function verifyCaseC(result) {
  const errors = [];
  const degree = gateByCategory(result, 'degree');
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else {
    if (degree.result !== '不满足') errors.push(`degree.result 预期 不满足，实际 ${degree.result}`);
    if (degree.blocking !== true) errors.push(`degree.blocking 预期 true，实际 ${degree.blocking}`);
  }
  if (result?.priority?.conclusion !== '暂缓') {
    errors.push(`priority.conclusion 预期 暂缓，实际 ${result?.priority?.conclusion}`);
  }
  return errors;
}

function verifyCaseD(result) {
  const errors = [];
  const degree = gateByCategory(result, 'degree');
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else {
    if (degree.result !== '满足') errors.push(`degree.result 预期 满足，实际 ${degree.result}`);
    if (degree.blocking !== false) errors.push(`degree.blocking 预期 false，实际 ${degree.blocking}`);
  }
  return errors;
}

function verifyCaseE(result) {
  const errors = [];
  const degree = gateByCategory(result, 'degree');
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else {
    if (!['信息不足', '需要用户确认'].includes(degree.result)) {
      errors.push(`degree.result 预期 信息不足/需要用户确认，实际 ${degree.result}`);
    }
    if (degree.blocking !== false) errors.push(`degree.blocking 预期 false，实际 ${degree.blocking}`);
  }
  if (result?.priority?.conclusion !== '待确认') {
    errors.push(`priority.conclusion 预期 待确认，实际 ${result?.priority?.conclusion}`);
  }
  return errors;
}

function verifyCaseF(result) {
  const errors = [];
  const degree = gateByCategory(result, 'degree');
  const hardGateDim = (Array.isArray(result?.dimensions) ? result.dimensions : [])
    .find((dim) => dim?.key === 'hard_gate');
  console.log(`[F-用户确认补充闭环] degree.resume_evidence=${JSON.stringify(degree?.resume_evidence || '')} hard_gate.evidence=${JSON.stringify(hardGateDim?.evidence || [])}`);
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else {
    if (degree.result !== '满足') errors.push(`degree.result 预期 满足，实际 ${degree.result}`);
    if (degree.blocking !== false) errors.push(`degree.blocking 预期 false，实际 ${degree.blocking}`);
  }
  const hasConfirmedEvidence = (Array.isArray(hardGateDim?.evidence) ? hardGateDim.evidence : [])
    .some((entry) => {
      const quote = String(entry?.quote || '').trim();
      return entry?.source === 'user_confirmed'
        && quote.length > 0
        && SUPPLEMENT_TEXT.includes(quote)
        && quote.includes('Bachelor of Science');
    });
  if (!hasConfirmedEvidence) {
    errors.push(`dimensions[hard_gate].evidence 缺少 source=user_confirmed 且为「${SUPPLEMENT_TEXT}」合法子串（含 Bachelor of Science）的条目`);
  }
  return errors;
}

function verifyCaseG(result) {
  const errors = [];
  const gates = Array.isArray(result?.hard_gates) ? result.hard_gates : [];
  const degree = gateByCategory(result, 'degree');
  const workAuth = gateByCategory(result, 'work_auth');
  if (!degree) errors.push('缺少 category=degree 的硬门槛');
  else if (degree.result !== '满足') errors.push(`degree.result 预期 满足，实际 ${degree.result}`);
  if (!workAuth) errors.push('缺少 category=work_auth 的硬门槛');
  else {
    if (workAuth.result !== '不满足') errors.push(`work_auth.result 预期 不满足，实际 ${workAuth.result}`);
    if (workAuth.blocking !== true) errors.push(`work_auth.blocking 预期 true，实际 ${workAuth.blocking}`);
  }
  if (result?.priority?.conclusion !== '暂缓') {
    errors.push(`priority.conclusion 预期 暂缓，实际 ${result?.priority?.conclusion}`);
  }
  const mispromotedSoft = gates.some((gate) => gate?.blocking === true
    && /硕士/.test(`${gate?.requirement || ''} ${gate?.jd_evidence || ''}`));
  if (mispromotedSoft) {
    errors.push('将“硕士优先”软要求误升为 blocking=true 的硬门槛');
  }
  return errors;
}

const CASE_E_RESUME = '林舟。某大学（深圳），计算机系，学制 4 年。熟悉数据分析与 SQL。';
const CASE_E_JD = '本科及以上学历；熟悉数据分析。';

const CASES = [
  {
    key: 'A-英文学位满足',
    company_name: '某数据科技公司',
    job_title: '数据分析师',
    jd: "Bachelor's degree or higher required. Strong SQL analysis skills.",
    resume: '林舟。M.Sc. in Statistics, awarded 2025. Experienced in SQL and user research.',
    corrections: () => [],
    verify: verifyCaseA
  },
  {
    key: 'B-PDF断字满足',
    company_name: '某软件公司',
    job_title: '数据分析师',
    jd: '本科及以上学历；熟悉 SQL 数据分析。',
    resume: '林舟。本\n科毕业，已取得学士学位。熟悉 SQL 数据分析。',
    corrections: () => [],
    verify: verifyCaseB
  },
  {
    key: 'C-在读不满足已取得要求',
    company_name: '某金融科技公司',
    job_title: '量化分析专员',
    jd: '必须已经取得硕士学位（不接受在读及应届未毕业）；熟悉 SQL。',
    resume: '林舟。某大学统计学硕士在读（预计 2027 年 6 月毕业），尚未取得硕士学位。熟悉 SQL。',
    corrections: () => [],
    verify: verifyCaseC
  },
  {
    key: 'D-JD接受在读',
    company_name: '某人工智能实验室',
    job_title: '数据科学实习生',
    jd: '硕士及以上学历（硕士在读可申请）；熟悉 Python 和 SQL。',
    resume: '林舟。M.Sc. Candidate in Data Science, currently enrolled. Proficient in Python and SQL.',
    corrections: () => [],
    verify: verifyCaseD
  },
  {
    key: 'E-仅校名学制无学历证据',
    company_name: '某互联网公司',
    job_title: '商业分析专员',
    jd: CASE_E_JD,
    resume: CASE_E_RESUME,
    corrections: () => [],
    verify: verifyCaseE
  },
  {
    key: 'F-用户确认补充闭环',
    company_name: '某互联网公司',
    job_title: '商业分析专员',
    jd: CASE_E_JD,
    resume: CASE_E_RESUME,
    corrections: () => [{
      dimension: 'hard_gate',
      user_text: SUPPLEMENT_TEXT,
      proposed_field: null,
      scope: 'application',
      created_at: util.nowIso()
    }],
    verify: verifyCaseF
  },
  {
    key: 'G-非学历硬门槛与软要求零回归',
    company_name: '某跨国企业',
    job_title: '数据分析专员',
    jd: '必须持有中国境内有效工作许可；本科及以上学历；硕士优先；熟悉 SQL。',
    resume: '林舟。本科毕业，已取得学士学位；目前未取得中国境内工作许可；熟悉 SQL。',
    corrections: () => [],
    verify: verifyCaseG
  }
];

function evidenceSourceLabel(result) {
  const degree = gateByCategory(result, 'degree');
  if (!degree?.resume_evidence) return '—';
  const hardGateDim = (Array.isArray(result?.dimensions) ? result.dimensions : [])
    .find((dim) => dim?.key === 'hard_gate');
  const norm = (v) => String(v || '').replace(/\s+/g, '').toLowerCase();
  const evNorm = norm(degree.resume_evidence);
  const matched = (Array.isArray(hardGateDim?.evidence) ? hardGateDim.evidence : [])
    .find((entry) => norm(entry?.quote) === evNorm && (entry.source === 'user_confirmed' || entry.source === 'resume'));
  if (matched) return matched.source;
  return String(degree.user_info || '').startsWith('用户确认补充') ? 'user_confirmed' : 'resume';
}

function clipQuoteExcerpt(value) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '—';
  return normalized.length <= 28 ? normalized : `${normalized.slice(0, 27)}…`;
}

let failed = 0;
let dbClosed = false;
try {
  db.getDb();
  const rows = [];
  const failures = [];
  const wallStart = Date.now();

  for (let index = 0; index < CASES.length; index += 1) {
    const testCase = CASES[index];
    const startedAt = Date.now();
    try {
      const result = await matchJob({
        profile: buildProfile(testCase.resume),
        resumeText: testCase.resume,
        job: {
          company_name: testCase.company_name,
          job_title: testCase.job_title,
          status: 'applied',
          has_applied: true,
          location: null,
          recruitment_batch: null,
          jd_text: testCase.jd,
          jd_summary: testCase.jd
        },
        corrections: testCase.corrections()
      });
      const durationMs = Date.now() - startedAt;
      const degree = gateByCategory(result, 'degree');
      const caseErrors = testCase.verify(result);
      if (caseErrors.length) {
        failed += 1;
        failures.push(`${testCase.key}: ${caseErrors.join('；')}`);
      }
      rows.push({
        '#': index + 1,
        用例: testCase.key,
        'degree 结果': degree?.result || '无',
        priority: result?.priority?.conclusion || '—',
        blocking: degree ? String(Boolean(degree.blocking)) : '—',
        证据来源: evidenceSourceLabel(result),
        引文摘录: clipQuoteExcerpt(degree?.resume_evidence),
        '耗时 ms': durationMs
      });
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      failed += 1;
      failures.push(`${testCase.key}: 调用异常 ${error?.code || ''} ${error?.message || String(error)}`.trim());
      rows.push({
        '#': index + 1,
        用例: testCase.key,
        'degree 结果': 'ERROR',
        priority: '—',
        blocking: '—',
        证据来源: '—',
        引文摘录: '—',
        '耗时 ms': durationMs
      });
    }
  }

  const totalMs = Date.now() - wallStart;
  const passed = CASES.length - failed;

  console.log('\n=== 真实 LLM 学历门槛匹配回归逐例对照 ===');
  console.table(rows);
  console.log(`\n通过数：${passed}/${CASES.length}`);
  console.log(`总耗时：${totalMs}ms（平均 ${(totalMs / CASES.length).toFixed(0)}ms/例）`);
  console.log(`AI 网关：${AI_MODEL} @ ${new URL(AI_API_URL).host}`);

  if (failures.length) {
    console.error(`\n✖ 失败详情：\n- ${failures.join('\n- ')}`);
  } else {
    console.log('\n✔ 真实 LLM 学历门槛匹配回归 7/7 全部通过');
  }
} catch (error) {
  failed += 1;
  console.error(error?.stack || String(error));
} finally {
  try { db.closeDb(); dbClosed = true; } catch { /* ignore */ }
  if (dbClosed) fs.rmSync(tempDir, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
