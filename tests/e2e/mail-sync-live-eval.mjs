#!/usr/bin/env node
/* 真实 LLM 招聘邮件识别质量 + 速度回归验收。
 *
 * 使用隔离临时 SQLite，强制走 AI_API_* 的真实 OpenAI-compatible 网关：
 *   MAIL_INTAKE_JUDGE=flash / AUTO_INTAKE_ENABLED=true / CLOUD_PERSISTENCE_ENABLED=false。
 * 10 封脱敏真实风格邮件通过 runBucketedConcurrency(..., 5, ...) 并发走 processIntakeEvent，
 * 断言识别准确率 >= 90%、核心不变量 100%、0 解析/接口失败、10 封总耗时 <= 35s。
 *
 * 用法：
 *   npm run test:mail-sync-live
 * 环境变量：
 *   AI_API_URL / AI_API_KEY / AI_MODEL（必填；缺失会明确报错并以退出码 1 结束）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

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
if (!/^https?:\/\//i.test(AI_API_URL)) fail(`AI_API_URL 不是合法 HTTP(S) 地址：${AI_API_URL}`);
if (/^test[-_]|fake|dummy|placeholder/i.test(AI_API_KEY)) {
  fail('AI_API_KEY 看起来是测试占位值；真实链路验收必须使用真实 Key。');
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tounar-mail-sync-live-'));
process.env.DATA_DIR = tempDir;
process.env.DB_PATH = path.join(tempDir, 'tounar.sqlite');
process.env.CLOUD_PERSISTENCE_ENABLED = 'false';
process.env.ENABLE_SCHEDULER = '0';
process.env.ENABLE_MAIL_SCHEDULER = '0';
process.env.ENABLE_REMINDER_SCHEDULER = '0';
process.env.MAIL_INTAKE_JUDGE = 'flash';
process.env.AUTO_INTAKE_ENABLED = 'true';
if (!process.env.AI_LLM_TIMEOUT_MS) process.env.AI_LLM_TIMEOUT_MS = '60000';

const db = await import('../../server/src/db.js');
const util = await import('../../server/src/util.js');
const applications = await import('../../server/src/domain/applications.js');
const workflow = await import('../../server/src/modules/recruitment-intake/workflow.js');
const mailSync = await import('../../server/src/modules/data-capture/mail/sync.js');
const parser = await import('../../server/src/modules/data-capture/mail/parser.js');
const { companyIdentity } = await import('../../server/src/domain/mailMatching.js');
const { runBucketedConcurrency } = mailSync;
const { isRecruitmentHeader, extractMailFields, classifyRecruitmentMail } = parser;

const OWNER = 'usr_mail_sync_live_eval';
const CONNECTION = 'mailconn_mail_sync_live_eval';

const CASES = [
  {
    key: 'A-投递成功', uid: 1, subject: '【星海科技】产品经理实习生投递成功通知',
    fromName: '星海科技校园招聘', fromAddress: 'campus@xinghai-tech.example.com',
    body: `您好：

我们已收到您应聘【星海科技】「产品经理实习生」岗位的申请，您的简历已进入筛选流程。
申请编号：XH2027PM001
投递时间：2026-11-20

后续进展将通过邮件通知，请留意查收。
感谢您对星海科技的关注。

星海科技校园招聘团队`,
    expect: { decision: 'applied', status: 'applied', company: '星海科技', job: '产品经理实习生' }
  },
  {
    key: 'A-测评邀请', uid: 2, subject: '【星海科技】产品经理实习生在线测评邀请',
    fromName: '星海科技校园招聘', fromAddress: 'campus@xinghai-tech.example.com',
    body: `同学您好：

恭喜您通过简历初筛，现邀请您参加星海科技产品经理实习生岗位的在线测评。

测评链接：https://assessment.example.com/xh-pm
请在 2026-11-25 23:59 前完成，逾期视为放弃。
测评时长约 45 分钟，请使用电脑完成。

星海科技校园招聘团队`,
    expect: { decision: 'applied', status: 'assessment', company: '星海科技', job: '产品经理实习生' }
  },
  {
    key: 'B-一面邀请', uid: 3, subject: '云图数据 · 数据分析实习生面试邀请',
    fromName: '云图数据招聘团队', fromAddress: 'hr@yuntu-data.example.com',
    body: `您好：

恭喜您进入云图数据分析实习生岗位的一面环节，现邀请您参加线上面试。

面试时间：2026-11-26 14:00
面试形式：腾讯会议（链接将在面试前一天发送）
面试官：数据平台组

请回复本邮件确认是否参加。

云图数据招聘团队`,
    expect: { decision: 'applied', status: 'interview', company: '云图数据', job: '数据分析实习生' }
  },
  {
    key: 'C-录用 Offer', uid: 4, subject: '【拾光文化】运营实习生录用通知（Offer Letter）',
    fromName: '拾光文化人力资源部', fromAddress: 'hr@shiguang-culture.example.com',
    body: `亲爱的同学：

很高兴通知您，经过综合评估，我们决定正式录用您为拾光文化运营实习生。

入职时间：2026-12-08
工作地点：上海
薪资与福利细节见附件 Offer Letter。

请您在 2026-11-30 前回复确认是否接受本次录用。

拾光文化人力资源部`,
    expect: { decision: 'applied', status: 'offer', company: '拾光文化', job: '运营实习生' }
  },
  {
    key: 'D-明确拒信', uid: 5, subject: '【明德咨询】商业分析实习生申请结果通知',
    fromName: '明德咨询招聘中心', fromAddress: 'talent@mingde-consulting.example.com',
    body: `您好：

感谢您对明德咨询商业分析实习生岗位的关注与投入。

很遗憾，经过本次面试综合评估，您未能通过本次筛选，我们暂时无法为您提供该岗位机会。
您的简历已进入我们的人才库，后续有合适机会会再与您联系。

祝您求职顺利。

明德咨询招聘中心`,
    expect: { decision: 'applied', status: 'rejected', company: '明德咨询', job: '商业分析实习生' }
  },
  {
    key: 'E-ATS 笔试通知', uid: 6, subject: '【智核智能】算法实习生笔试通知',
    fromName: '智核智能校园招聘', fromAddress: 'noreply@mokahr.com',
    body: `您好：

这里是智核智能 2027 校园招聘项目组。恭喜您进入算法实习生岗位的笔试环节。

笔试时间：2026-11-27 19:00
笔试时长：90 分钟
笔试链接将在开考前 30 分钟发送至本邮箱。

请提前准备好电脑和稳定网络。
智核智能校园招聘项目组

（本邮件由 Moka 招聘管理系统发送，请勿直接回复）`,
    expect: { decision: 'applied', status: 'assessment', company: '智核智能', job: '算法实习生', companyExcludes: 'moka' }
  },
  {
    key: 'F-转发线程噪音', uid: 7, subject: 'Re: 面试安排确认',
    fromName: '王同学', fromAddress: 'wang.classmate@example.com',
    body: `转发给你参考：

以下是我上周收到的面试安排，不是你的进展，请勿当作自己的应聘记录。
面试时间：11月12日 14:00
面试岗位：产品运营实习生
公司：某示例公司
（仅供同学之间交流参考，请勿直接回复）`,
    expect: { decision: 'ignored' }
  },
  {
    key: 'G-宣讲会流程噪音', uid: 8, subject: '2027 校招空中宣讲会报名开启｜招聘流程包含笔试和面试',
    fromName: '职通校园', fromAddress: 'campus@zhitong-campus.example.org',
    body: `2027 校园招聘空中宣讲会开始报名！

宣讲会时间：2026-11-28 19:30
参与方式：线上直播，报名后获取链接。

招聘流程说明：网申 → 笔试 → 面试 → 录用。
本邮件仅为宣讲会报名与流程介绍，不代表任何个人申请进展。
欢迎同学们报名参加。`,
    expect: { decision: 'ignored' }
  },
  {
    key: 'H-多岗位歧义', uid: 9, subject: '面试通知 峰讯科技2027校园招聘',
    fromName: '峰讯科技', fromAddress: 'hr@fengxun-tech.example.com',
    body: `您好：

恭喜您通过简历筛选，诚挚邀请您参加峰讯科技面试。
具体面试岗位与时间将由 HR 通过电话与您另行沟通。

峰讯科技人力资源部`,
    expect: { decision: 'review' }
  },
  {
    key: 'I-英文面试邀请', uid: 10, subject: 'Vector Labs · Software Engineer Intern Interview Invitation',
    fromName: 'Vector Labs', fromAddress: 'recruiting@vectorlabs.example.com',
    body: `Dear Candidate,

Thank you for your application to the Software Engineer Intern position at Vector Labs.
We would like to invite you to a first-round technical interview.

Interview date: November 29, 2026, 10:00 AM (PT)
Format: 45-minute video call
Your interviewer will be a member of the engineering team.

Please reply to confirm your availability.

Best regards,
Vector Labs Recruiting Team`,
    expect: { decision: 'applied', status: 'interview', company: 'Vector Labs', job: 'Software Engineer Intern' }
  }
];

function receivedAtFor(uid) {
  return new Date(Date.UTC(2026, 10, 20, 2, uid, 0)).toISOString();
}

function insertUserAndConnection() {
  db.getDb();
  db.run(`INSERT INTO users (id,email_normalized,email_display,allowlisted,created_at) VALUES (?,?,?,?,?)`,
    [OWNER, 'mail-sync-live@test.local', 'mail-sync-live@test.local', 1, util.nowIso()]);
  const at = util.nowIso();
  db.run(`INSERT INTO mail_connections
    (id, owner_id, email, mode, scan_since, status, consent_version, binding_version, created_at, updated_at)
    VALUES (?, ?, 'mail-sync-live@163.com', 'recruitment_body', ?, 'connected', 'MAIL_RECRUITMENT_READ_V2', 1, ?, ?)`,
  [CONNECTION, OWNER, new Date(Date.now() - 30 * 86400000).toISOString(), at, at]);
}

function seedAmbiguousCompany() {
  for (const [title, appliedAt] of [['前端开发实习生', '2026-11-01T00:00:00.000Z'], ['后端开发实习生', '2026-11-02T00:00:00.000Z']]) {
    applications.createApplication({
      ownerId: OWNER, sourceMethod: 'manual', status: 'applied',
      fields: {
        company_name: '峰讯科技', job_title: title, applied_at: appliedAt,
        applied_at_precision: 'date', jd_summary: '真实链路回归种子岗位'
      }
    });
  }
}

function parseCase(testCase) {
  const fromDomain = String(testCase.fromAddress.split('@')[1] || '').toLowerCase();
  const classification = classifyRecruitmentMail({
    subject: testCase.subject, fromDomain, fromName: testCase.fromName, bodyText: testCase.body, mode: 'recruitment_body'
  });
  const fields = extractMailFields({
    subject: testCase.subject, bodyText: testCase.body, fromAddress: testCase.fromAddress, fromName: testCase.fromName
  });
  const receivedAt = receivedAtFor(testCase.uid);
  return { fromDomain, classification, fields, receivedAt };
}

function insertMailEvent(testCase, parsed, index) {
  const eventId = util.newId('evt');
  const now = util.nowIso();
  const payload = {
    source_mail_id: null,
    source_received_at: parsed.receivedAt,
    category: parsed.classification.category,
    confidence: parsed.classification.confidence,
    status_text: parsed.classification.category,
    mapped_status: parsed.classification.status,
    company_name: parsed.fields.company_name,
    job_title: parsed.fields.job_title,
    site_application_id: parsed.fields.site_application_id,
    from_domain: parsed.fromDomain,
    from_name: parsed.fields.from_name || testCase.fromName || null,
    subject_excerpt: util.clipText(testCase.subject, 120),
    body_excerpt: util.clipText(parser.stripHtml(testCase.body), 300),
    read_mode: 'recruitment_body',
    body_review_version: 1,
    ai_body_excerpt: util.normalizeWhitespace(testCase.body, 4000) || null,
    round_label: parsed.classification.round_label,
    interview_scheduled_at: parsed.classification.interview_scheduled_at
  };
  db.run(`INSERT INTO events
    (id, owner_id, client_event_id, source_method, event_type, site_key, site_application_id, occurred_at, observed_at,
     received_at, schema_version, parser_version, evidence_level, evidence_code, payload_json, payload_hash,
     processing_state, connection_id, mailbox, uidvalidity, uid)
    VALUES (?, ?, ?, 'mail', 'mail_progress_detected', NULL, ?, ?, ?, ?, 'C1', 'mail-rules-1', ?, ?, ?, ?, 'pending', ?, 'INBOX', 'live-eval', ?)`,
  [eventId, OWNER, `mail:live:${index}:${testCase.uid}`, parsed.fields.site_application_id || null,
    parsed.receivedAt, now, now, parsed.classification.confidence >= 0.85 ? 'strong' : 'weak',
    `mail-${parsed.classification.category}`, JSON.stringify(payload),
    util.sha256(`live-eval:${index}:${testCase.subject}:${testCase.uid}`), CONNECTION, String(testCase.uid)]);
  const event = db.one('SELECT * FROM events WHERE id = ?', [eventId]);
  event.payload = payload;
  return event;
}

function decisionOf(result) {
  if (!result) return 'error';
  if (result.state === 'applied') return 'applied';
  if (result.state === 'pending') return 'review';
  if (result.state === 'ignored') return 'ignored';
  return 'error';
}

function formatRow(index, testCase, result) {
  const actual = result || { decision: 'error', status: null, company: null, job: null, durationMs: 0 };
  return {
    '#': index + 1,
    用例: testCase.key,
    '预期': testCase.expect.status ? `${testCase.expect.decision}/${testCase.expect.status}` : testCase.expect.decision,
    '实际': actual.decision + (actual.status ? `/${actual.status}` : ''),
    公司: actual.company || '—',
    岗位: actual.job || '—',
    耗时ms: actual.durationMs
  };
}

let failed = 0;
let dbClosed = false;
try {
  insertUserAndConnection();
  seedAmbiguousCompany();
  const prepared = CASES.map((testCase, index) => {
    const parsed = parseCase(testCase);
    const compKey = companyIdentity(parsed.fields.company_name, parsed.fromDomain);
    return {
      index, testCase, parsed,
      bucketKey: compKey ? `co:${compKey}` : `uid:${testCase.uid}`,
      event: insertMailEvent(testCase, parsed, index)
    };
  });
  const results = new Array(CASES.length);
  const wallStart = Date.now();
  await runBucketedConcurrency(prepared, 5, async (entry) => {
    const startedAt = Date.now();
    try {
      const result = await workflow.processIntakeEvent(entry.event, {
        bodyText: entry.testCase.body,
        subject: entry.testCase.subject,
        fromDomain: entry.parsed.fromDomain,
        fromName: entry.testCase.fromName,
        receivedAt: entry.parsed.receivedAt,
        statusText: entry.parsed.classification.category
      });
      const app = result?.application ? db.one('SELECT * FROM applications WHERE id = ?', [result.application.id]) : null;
      const review = result?.review || null;
      const suggested = review ? (util.safeJsonParse(review.suggested_changes_json, {}) || {}) : {};
      results[entry.index] = {
        decision: decisionOf(result), status: app?.status || null,
        company: app?.company_name || suggested.company_name || null,
        job: app?.job_title || suggested.job_title || null,
        applicationId: app?.id || null,
        reviewId: review?.id || null,
        error: ['retry', 'failed'].includes(result?.state) ? (result.error_code || result.state) : null,
        durationMs: Date.now() - startedAt
      };
    } catch (error) {
      results[entry.index] = {
        decision: 'error', status: null, company: null, job: null,
        applicationId: null, reviewId: null, error: error?.code || error?.message || 'EXCEPTION',
        durationMs: Date.now() - startedAt
      };
    }
  });
  const totalMs = Date.now() - wallStart;
  const all = db.all('SELECT * FROM applications WHERE owner_id = ? AND archived_at IS NULL', [OWNER]);
  const fApps = all.filter((a) => String(a.company_name).includes('峰讯'));
  const aApps = all.filter((a) => String(a.company_name).includes('星海'));
  const case6 = results[5];
  const case6App = case6?.applicationId ? db.one('SELECT * FROM applications WHERE id = ?', [case6.applicationId]) : null;
  const errors = results.filter((r) => !r || r.error || r.decision === 'error').length;

  let exact = 0;
  const mismatches = [];
  results.forEach((result, index) => {
    const testCase = CASES[index];
    const statusOk = !testCase.expect.status || result.status === testCase.expect.status;
    if (result.decision === testCase.expect.decision && statusOk) exact += 1;
    else mismatches.push(`${testCase.key}: 预期 ${testCase.expect.decision}${testCase.expect.status ? '/' + testCase.expect.status : ''}，实际 ${result.decision}${result.status ? '/' + result.status : ''}${result.error ? ` (${result.error})` : ''}`);
  });
  const accuracy = exact / CASES.length;

  console.log('\n=== 真实 LLM 招聘邮件识别逐封对照 ===');
  console.table(CASES.map((testCase, index) => formatRow(index, testCase, results[index])));
  console.log(`\n识别准确率：${exact}/${CASES.length}（${(accuracy * 100).toFixed(0)}%）`);
  console.log(`10 封并发总耗时：${totalMs}ms（平均 ${(totalMs / CASES.length).toFixed(0)}ms/封）`);
  console.log(`接口/解析失败：${errors} 次`);
  console.log(`AI 网关：${AI_MODEL} @ ${new URL(AI_API_URL).host} · judge=flash · reasoning disabled`);

  const invariantFailures = [];
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? '✔' : '✖'} 不变量：${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) invariantFailures.push(`${name}${detail ? `（${detail}）` : ''}`);
  };
  check('同公司连续两封更新同一条 application', aApps.length === 1 && aApps[0]?.status === 'assessment',
    `星海记录 ${aApps.length} 条，最终状态 ${aApps[0]?.status || '无'}`);
  check('ATS 邮件识别真实雇主且不含 Moka', Boolean(case6App) && !/moka|mokahr/i.test(String(case6App.company_name)) && String(case6App.company_name).includes('智核'),
    `实际公司 ${case6App?.company_name || '无'}`);
  check('多岗位歧义进入待确认且不覆盖已有岗位', results[8]?.decision === 'review' && Boolean(results[8]?.reviewId) && fApps.length === 2,
    `决策 ${results[8]?.decision}，峰讯记录 ${fApps.length} 条`);
  check('噪音邮件不得新建台账', results[6]?.decision === 'ignored' && results[7]?.decision === 'ignored' && !results[6]?.applicationId && !results[7]?.applicationId && all.length <= 8,
    `噪音决策 ${results[6]?.decision}/${results[7]?.decision}，台账总数 ${all.length}`);

  const hardFailures = [];
  if (accuracy < 0.9) hardFailures.push(`识别准确率 ${(accuracy * 100).toFixed(0)}% < 90%`);
  if (invariantFailures.length) hardFailures.push(`核心不变量失败：${invariantFailures.join('；')}`);
  if (errors > 0) hardFailures.push(`存在 ${errors} 次解析/接口失败`);
  if (totalMs > 35000) hardFailures.push(`总耗时 ${totalMs}ms > 35s`);
  if (totalMs / CASES.length > 5000) hardFailures.push(`平均单封 ${Math.round(totalMs / CASES.length)}ms > 5s`);
  if (mismatches.length) console.log(`\n逐封差异：\n- ${mismatches.join('\n- ')}`);
  if (hardFailures.length) {
    failed = 1;
    console.error(`\n✖ 验收失败：\n- ${hardFailures.join('\n- ')}`);
  } else {
    console.log('\n✔ 真实 LLM 邮件识别质量与速度验收全部通过');
  }
} catch (error) {
  failed = 1;
  console.error(error?.stack || String(error));
} finally {
  try { db.closeDb(); dbClosed = true; } catch { /* ignore */ }
  if (dbClosed) fs.rmSync(tempDir, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
