#!/usr/bin/env node
/* 真实 LLM 链路回归与生产验收：30% / 70% / 90% 三档完整改写 + 定稿 + Word 单页 A4 校验。
 *
 * 默认使用临时 SQLite DB 启动真实服务（隔离测试数据），读取当前环境的
 * OPENROUTER_* / AGENT_* / AI_* 凭据，强制 AGENT_FAKE_MODE=false。
 * 也支持 --base-url <url> + LIVE_EVAL_COOKIE / LIVE_EVAL_TOKEN 对指定环境验收。
 *
 * 用法：
 *   npm run test:rewrite-live
 *   npm run test:rewrite-live -- --base-url https://example.com
 *   LIVE_EVAL_COOKIE='tounar_session=...' npm run test:rewrite-live -- --base-url https://example.com
 *
 * 注意：Key 只从环境变量读取，脚本不会打印或落盘任何 Key。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer } from '../../server/test/helpers.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const LEVELS = [30, 70, 90];
const DRAFT_TIMEOUT_MS = 20 * 60 * 1000;
const PLACEHOLDER_RE = /(?:\[待补[^\]]*\]|【待补[^】]*】|\[待充[^\]]*\]|\[XX%?\]|【XX%?】)/;

function printHelp() {
  console.log(`真实 LLM 简历改写三档回归验收

用法：
  npm run test:rewrite-live
  node tests/e2e/rewrite-live-eval.mjs --base-url https://your-host

环境变量（本地隔离实机模式）：
  OPENROUTER_API_KEY / OPENROUTER_API_URL / OPENROUTER_MODEL
  AGENT_API_URL / AGENT_API_KEY / AGENT_MODEL
  AI_API_URL / AI_API_KEY / AI_MODEL
  AGENT_MAX_TOKENS（可选，服务端默认 8192）
  脚本会自动读取仓库根目录 .env（不覆盖已存在的环境变量）。

指定线上地址模式：
  --base-url <url>           目标环境根地址
  LIVE_EVAL_COOKIE           tounar_session=...（与 TOKEN 二选一）
  LIVE_EVAL_TOKEN            Bearer Token（与 COOKIE 二选一）
  LIVE_EVAL_RESUME_ID        可选：复用已有测试简历，避免新建临时简历
  LIVE_EVAL_APPLICATION_ID   可选：复用已有 AI 产品运营 JD 岗位

硬性验收：
  - 三档 status=ready、progress=100、retry_failed_batches=0
  - 30% 平均原文保留率 >= 0.45
  - 70% <= 0.45 且严格低于 30%
  - 90% <= 0.35 且 <= 70% + 0.02，显著低于 30%
  - 70/90 所有正文无板块名小标题、无第一人称/作文腔
  - 70/90 平均 STAR >= 2.6，改后 ATS 覆盖率高于改前
  - 无占位符、无硬 KPI 造假；定稿 Word 为合法 OOXML 且单页 A4

退出码：0=全部通过；1=缺少密钥/环境或断言失败。
`);
}

function parseArgs(argv) {
  const args = { baseUrl: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--help' || item === '-h') args.help = true;
    else if (item === '--base-url') args.baseUrl = String(argv[i + 1] || '').trim(), i += 1;
    else if (item.startsWith('--base-url=')) args.baseUrl = item.slice('--base-url='.length).trim();
    else throw new Error(`未知参数：${item}（使用 --help 查看用法）`);
  }
  return args;
}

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

function hasRealKey() {
  return Boolean(process.env.AGENT_API_KEY || process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY);
}
function hasEndpoint() {
  return Boolean(process.env.AGENT_API_URL || process.env.AI_API_URL || process.env.OPENROUTER_API_KEY);
}
function providerLabel() {
  if (process.env.AGENT_API_URL) return 'AGENT_API_URL';
  if (process.env.OPENROUTER_API_KEY) return 'OPENROUTER';
  if (process.env.AI_API_URL) return 'AI_API_URL';
  return 'none';
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function bodyOf(textValue) {
  return String(textValue || '')
    .replace(/^[\s·•●▪◦\-*]+/, '')
    .replace(/^[^：:]{1,24}[：:]\s*/, '')
    .trim();
}

function computeMetricsFallback(draft, { origCoverageRatio, scoreStarStructure }) {
  const perBlock = [];
  for (const block of Array.isArray(draft.blocks) ? draft.blocks : []) {
    if (!block?.editable || block.kind === 'summary') continue;
    const originalBody = bodyOf(block.original_text);
    const rewrittenBody = bodyOf(block.rewritten_text);
    if (!originalBody || !rewrittenBody) continue;
    perBlock.push({
      block_id: block.block_id,
      orig_retention: origCoverageRatio(originalBody, rewrittenBody),
      jaccard: null,
      star_score: scoreStarStructure(rewrittenBody).score
    });
  }
  const avg = (key) => perBlock.length
    ? perBlock.reduce((sum, item) => sum + Number(item[key] || 0), 0) / perBlock.length
    : 0;
  return {
    blind_mode: Number(draft.report?.jd_fit_level) >= 60,
    avg_orig_retention: avg('orig_retention'),
    max_orig_retention: perBlock.length ? Math.max(...perBlock.map((item) => item.orig_retention)) : 0,
    avg_jaccard: 0,
    avg_star_score: avg('star_score'),
    over_retention_count: 0,
    retry_triggered_count: 0,
    retry_rounds: 0,
    retry_failed_batches: 0,
    per_block: perBlock,
    fallback: true
  };
}

const RESUME_TEXT = `林澄
电话：13800138000 | 邮箱：lincheng@example.com | 求职意向：产品运营实习生
教育背景
复旦大学 新闻学 本科 2022.09 - 2026.06
GPA 3.7/4.0，校级一等奖学金
实习经历
星潮互娱 2025.03 - 2025.09
海外商业化运营实习生 | 上海
• 负责东南亚与欧美渠道的付费活动配置与上线核对，跟踪充值、礼包、折扣和限时活动数据，按周检查价格与展示位，单月活动配置准确率保持在 98% 以上。
• 通过用户访谈与客服工单归纳玩家消费阻力，输出 3 份需求洞察报告，推动新手礼包与首充链路调整，活动期内付费转化率提升 12%，并沉淀可复用的客诉分类模板。
• 搭建周度营收与留存复盘看板，使用 SQL 与 Excel 清洗 8 张业务表，定位某区服 ARPU 下滑 18% 的原因并推动补救方案落地，挽回约 20% 月度营收，同步输出区域复盘纪要。
云帆科技 2024.07 - 2024.12
产品运营实习生 | 杭州
• 负责 AI 客服知识库的日常维护与 Badcase 归纳，按周整理 120 条用户问法与转人工记录，推动 18 个高频问题进入知识库迭代，机器人首轮解决率提升 9 个百分点。
• 参与会员增长活动策划与 A/B 测试，使用 Excel 与神策埋点核对曝光、点击和留存数据，7 天内完成 4 组实验复盘并输出下一轮优化建议。
• 协调设计、研发与客诉团队推进版本上线，建立需求排期表、风险清单与上线检查清单，将跨团队平均对齐周期从 5 天缩短至 3 天，并保障 2 个版本按期发布。
项目经历
校园二手交易平台增长项目 2024.03 - 2024.06
• 负责校园二手平台的拉新活动与内容运营，设计 2 轮推广并通过问卷和访谈回收 260 份反馈，推动日活用户从 800 提升至 1300，活动期新增注册用户 600 人。
• 使用 Excel 与 Python 整理交易漏斗数据，定位发布环节流失问题，推动表单精简与引导优化，发布转化率提升 16%，并输出可复用的漏斗分析模板。
荣誉&技能
SQL、Excel、Python、神策埋点、问卷设计、用户访谈；英语 CET-6`;

const JD_TEXT = `AI 产品运营实习生（大模型应用方向）
岗位职责：
1. 负责 AI 产品需求分析与竞品调研，梳理用户使用路径与核心场景，输出产品运营方案；
2. 搭建用户反馈归集与 Badcase 分析机制，推动 Prompt、知识库与评测集迭代；
3. 设计 AI 功能的效果评测与 A/B 测试方案，整理核心指标看板并完成周度复盘；
4. 协同产品、算法、研发与设计团队推进版本上线，沉淀标准化运营 SOP 与复盘文档。
任职要求：
1. 本科及以上在读，每周到岗 4 天以上，可连续实习 3 个月；
2. 具备数据分析能力，熟练使用 Excel/SQL，了解 Prompt 工程与大模型评测方法优先；
3. 有用户研究、内容运营或 AI 产品实习经历优先；
4. 逻辑清晰，具备跨团队沟通与项目推进能力。`;

function makeHttpClient({ base, cookie = '', token = '' }) {
  const root = base.replace(/\/+$/, '');
  function authHeaders() {
    return {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    };
  }
  async function request(route, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(root + route, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const raw = await response.text();
    let json = null;
    try { json = JSON.parse(raw); } catch { /* non-json */ }
    if (!response.ok) throw new Error(`${method} ${route} -> HTTP ${response.status}: ${raw.slice(0, 400)}`);
    return json;
  }
  async function download(route) {
    const response = await fetch(root + route, { headers: authHeaders() });
    if (!response.ok) throw new Error(`GET ${route} -> HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
  return { root, request, download };
}

function makeLocalClient(server, cookie) {
  return {
    root: server.base,
    async request(route, { method = 'GET', body, headers = {} } = {}) {
      const response = await server.request(route, { method, body, cookie, headers });
      if (response.status >= 400) throw new Error(`${method} ${route} -> HTTP ${response.status}: ${response.text.slice(0, 400)}`);
      return response.json;
    },
    async download(route) {
      const response = await fetch(server.base + route, { headers: { Cookie: cookie } });
      if (!response.ok) throw new Error(`GET ${route} -> HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    }
  };
}

async function waitDraft(client, draftId, level) {
  const deadline = Date.now() + DRAFT_TIMEOUT_MS;
  let lastLabel = '';
  while (Date.now() < deadline) {
    const { data: draft } = await client.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draftId)}`);
    if (draft.status === 'failed') throw new Error(`档位 ${level}% 生成失败：${draft.error_message || draft.progress_label || 'unknown'}`);
    if (draft.progress_label && draft.progress_label !== lastLabel) {
      lastLabel = draft.progress_label;
      console.log(`  [${level}%] ${draft.progress_percent ?? 0}% ${draft.progress_label}`);
    }
    if (draft.status === 'ready' && Number(draft.progress_percent) >= 100 && Array.isArray(draft.blocks) && draft.blocks.length) {
      return draft;
    }
    await sleep(1000);
  }
  throw new Error(`档位 ${level}% 超时（${Math.round(DRAFT_TIMEOUT_MS / 60000)} 分钟）`);
}

function pct(value) {
  return `${Math.round(Number(value || 0) * 100)}%`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return 0; }

  loadDotEnv();
  const remoteMode = Boolean(args.baseUrl);
  if (!remoteMode) {
    if (!hasRealKey()) {
      console.error('✖ 缺少真实模型密钥：请配置 OPENROUTER_API_KEY / AGENT_API_KEY / AI_API_KEY 之一。');
      console.error('  本脚本拒绝回退到 AGENT_FAKE_MODE，以免用假模型通过验收。');
      return 1;
    }
    if (!hasEndpoint()) {
      console.error('✖ 缺少模型网关地址：请配置 AGENT_API_URL / AI_API_URL，或使用 OPENROUTER_API_KEY。');
      return 1;
    }
  } else if (!process.env.LIVE_EVAL_COOKIE && !process.env.LIVE_EVAL_TOKEN) {
    console.error('✖ 指定线上地址模式需要 LIVE_EVAL_COOKIE 或 LIVE_EVAL_TOKEN。');
    return 1;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rewrite-live-eval-'));
  // Keep module-level config (DB/master key) inside the disposable temp folder.
  process.env.DATA_DIR = path.join(tempRoot, 'module-data');
  const {
    origCoverageRatio, scoreStarStructure, extractHardFabricatedMetrics,
    FIRST_PERSON_ESSAY_RE, SECTION_LABEL_DENY_RE, normalizeValidLabel
  } = await import('../../server/src/modules/career-ai/rewrite-workbench.js');
  const { verifySingleA4Docx } = await import('../../server/src/modules/career-ai/docx-exporter.js');

  let server = null;
  let client = null;
  const createdDraftIds = [];
  const createdResultResumeIds = [];
  let createdSourceResumeId = '';
  let createdApplicationId = '';
  const failures = [];
  const results = [];

  const check = (condition, message) => {
    if (condition) {
      console.log(`✔ ${message}`);
    } else {
      failures.push(message);
      console.error(`✖ ${message}`);
    }
  };

  try {
    if (remoteMode) {
      const rawCookie = process.env.LIVE_EVAL_COOKIE || '';
      const cookie = rawCookie && !rawCookie.includes('=') ? `tounar_session=${rawCookie}` : rawCookie;
      client = makeHttpClient({
        base: args.baseUrl,
        cookie,
        token: process.env.LIVE_EVAL_TOKEN || ''
      });
      console.log(`▶ 线上验收模式：${client.root}`);
    } else {
      console.log(`▶ 本地隔离实机模式：provider=${providerLabel()} model=${process.env.AGENT_MODEL || process.env.OPENROUTER_MODEL || process.env.AI_MODEL || 'default'}`);
      server = await startTestServer({
        name: 'rewrite-live-eval',
        env: {
          DB_PATH: path.join(tempRoot, 'live-eval.sqlite'),
          ALLOWED_EMAILS: 'demo@tounar.local',
          CLOUD_PERSISTENCE_ENABLED: 'false',
          ENABLE_SCHEDULER: '0',
          AGENT_FAKE_MODE: 'false',
          NODE_ENV: 'test'
        }
      });
      const login = await server.login('demo@tounar.local');
      client = makeLocalClient(server, login.cookie);
    }

    let resumeId = process.env.LIVE_EVAL_RESUME_ID || '';
    let applicationId = process.env.LIVE_EVAL_APPLICATION_ID || '';
    if (!resumeId) {
      const created = await client.request('/api/v1/resumes/text', {
        method: 'POST',
        body: { text: RESUME_TEXT, filename: `live-eval-resume-${Date.now()}.txt` }
      });
      resumeId = created.data.id;
      createdSourceResumeId = created.data.id;
    }
    if (!applicationId) {
      const created = await client.request('/api/v1/applications/manual', {
        method: 'POST',
        headers: { 'Idempotency-Key': `live-eval-app-${Date.now()}` },
        body: {
          company_name: '某 AI 科技公司',
          job_title: 'AI 产品运营实习生',
          has_applied: true,
          status: 'applied',
          applied_at: new Date().toISOString(),
          applied_at_precision: 'datetime',
          jd_summary: '负责 AI 产品运营、用户反馈归纳、效果评测、数据分析与跨团队推进',
          jd_text: JD_TEXT,
          job_url: `https://jobs.example.com/live-eval/${Date.now()}`
        }
      });
      applicationId = created.data.id;
      createdApplicationId = created.data.id;
    }

    for (const level of LEVELS) {
      console.log(`\n▶ 档位 ${level}%：发起完整改写…`);
      const startedAt = Date.now();
      try {
        const created = await client.request('/api/v1/resumes/rewrite/drafts', {
          method: 'POST',
          body: {
            resume_id: resumeId,
            application_id: applicationId,
            jd_fit_level: level,
            include_summary: true,
            requirements: '目标岗位为 AI 产品运营实习生，请突出用户反馈归纳、数据分析、效果评测与跨团队推进能力。'
          }
        });
        createdDraftIds.push(created.data.id);
        const draft = await waitDraft(client, created.data.id, level);
        const elapsedMs = Date.now() - startedAt;
        const elapsedSec = elapsedMs / 1000;
        const within45s = elapsedSec <= 45;

        check(draft.status === 'ready', `档位 ${level}% status=ready（实际 ${draft.status}）`);
        check(Number(draft.progress_percent) === 100, `档位 ${level}% progress=100（实际 ${draft.progress_percent}）`);
        check(
          elapsedSec <= 60,
          `档位 ${level}% 端到端耗时 <= 60s（实际 ${elapsedSec.toFixed(1)}s，≤45s 目标：${within45s ? '已达成' : '未达成但 <=60s'}）`
        );

        const metrics = draft.report?.rewrite_metrics
          || computeMetricsFallback(draft, { origCoverageRatio, scoreStarStructure });
        check(Number(metrics.retry_failed_batches) === 0, `档位 ${level}% retry_failed_batches=0（实际 ${metrics.retry_failed_batches}）`);

        const editableBlocks = (draft.blocks || []).filter((block) => block.editable && block.kind !== 'summary');
        const placeholderHits = editableBlocks.filter((block) => PLACEHOLDER_RE.test(String(block.rewritten_text || '')));
        check(placeholderHits.length === 0, `档位 ${level}% 无 [待补数据] 等占位符（${placeholderHits.length} 条命中）`);

        const fabricated = [];
        for (const block of editableBlocks) {
          const fake = extractHardFabricatedMetrics(bodyOf(block.rewritten_text), RESUME_TEXT);
          if (fake.length) fabricated.push({ block_id: block.block_id, metrics: fake });
        }
        check(fabricated.length === 0, `档位 ${level}% 无硬 KPI 造假${fabricated.length ? `：${JSON.stringify(fabricated)}` : ''}`);

        if (level >= 60) {
          const labelIssues = editableBlocks.filter((block) => {
            const rawLabel = String(block.rewritten_label || '').trim();
            return !normalizeValidLabel(rawLabel) || SECTION_LABEL_DENY_RE.test(rawLabel);
          });
          check(labelIssues.length === 0, `档位 ${level}% 所有小标题均为具体业务短语、无板块名（${labelIssues.length} 条异常）`);
          const firstPersonHits = editableBlocks.filter((block) => FIRST_PERSON_ESSAY_RE.test(bodyOf(block.rewritten_text)));
          check(firstPersonHits.length === 0, `档位 ${level}% 无第一人称/作文腔（${firstPersonHits.length} 条命中）`);
        }

        const confirmed = await client.request(`/api/v1/resumes/rewrite/drafts/${draft.id}/confirm`, {
          method: 'POST',
          headers: { 'Idempotency-Key': `live-eval-confirm-${level}-${Date.now()}` },
          body: { name: `AI产品运营_${level}档_验收`, set_current: false }
        });
        check(Boolean(confirmed?.data?.download_url), `档位 ${level}% 定稿并返回 Word 下载链接`);
        if (confirmed?.data?.resume?.id) createdResultResumeIds.push(confirmed.data.resume.id);
        if (confirmed?.data?.download_url) {
          const docx = await client.download(confirmed.data.download_url);
          const validZip = docx.subarray(0, 2).toString('latin1') === 'PK' && docx.includes(Buffer.from('word/document.xml'));
          check(validZip, `档位 ${level}% 导出 Word 是合法 OOXML ZIP`);
          if (validZip) {
            try {
              verifySingleA4Docx(docx);
              check(true, `档位 ${level}% 导出 Word 通过单页 A4 校验`);
            } catch (error) {
              check(false, `档位 ${level}% 导出 Word 单页 A4 校验失败：${error?.message || error}`);
            }
          }
        }

        results.push({
          level,
          draft,
          confirm: confirmed?.data || null,
          metrics,
          elapsedMs,
          atsBefore: Number(draft.report?.ats_before?.percent ?? 0),
          atsAfter: Number(draft.report?.ats_after?.percent ?? draft.report?.keyword_coverage ?? 0),
          tier: draft.report?.jd_fit_tier?.label || draft.report?.jd_fit_tier?.id || '',
          editableBlocks
        });
      } catch (error) {
        check(false, `档位 ${level}% 执行失败：${error?.message || error}`);
      }
    }

    if (results.length === LEVELS.length) {
      const byLevel = new Map(results.map((item) => [item.level, item]));
      const retention30 = Number(byLevel.get(30)?.metrics.avg_orig_retention || 0);
      const retention70 = Number(byLevel.get(70)?.metrics.avg_orig_retention || 0);
      const retention90 = Number(byLevel.get(90)?.metrics.avg_orig_retention || 0);
      check(retention30 >= 0.45, `30% 平均原文保留率 >= 0.45（实际 ${pct(retention30)}）`);
      check(retention70 <= 0.45, `70% 平均原文保留率 <= 0.45（实际 ${pct(retention70)}）`);
      check(retention70 < retention30, `70% 保留率严格低于 30%（${pct(retention70)} < ${pct(retention30)}）`);
      check(retention90 <= 0.35, `90% 平均原文保留率 <= 0.35（实际 ${pct(retention90)}）`);
      check(retention90 <= retention70 + 0.02, `90% 保留率不超过 70% + 0.02（${pct(retention90)} vs ${pct(retention70)}）`);
      check(retention90 < retention30, `90% 保留率显著低于 30%（${pct(retention90)} < ${pct(retention30)}）`);

      for (const level of [70, 90]) {
        const item = byLevel.get(level);
        check(Number(item.metrics.avg_star_score) >= 2.6, `${level}% 平均 STAR >= 2.6（实际 ${Number(item.metrics.avg_star_score).toFixed(2)}）`);
        check(item.atsAfter >= item.atsBefore + 5, `${level}% 改后 ATS 覆盖率显著高于改前（至少 +5pp：${item.atsBefore}% → ${item.atsAfter}%）`);
      }
    }

    if (server) {
      const serverLog = server.log;
      check(!serverLog.includes('AGENT_REASONING_TRUNCATED'), '本地隔离实机日志无 AGENT_REASONING_TRUNCATED 思考截断事件');
      check(!serverLog.includes('rewrite_stage4_retry_failed'), '本地隔离实机日志无 rewrite_stage4_retry_failed 回炉失败批次');
    }

    console.log('\n================ 三档实测对比 ================');
    for (const item of results) {
      const timings = item.metrics.stage_timings_ms || {};
      const timingSummary = `s0=${((timings.stage0 || 0) / 1000).toFixed(1)}s/s12=${((timings.stage1_2 || 0) / 1000).toFixed(1)}s/s3=${((timings.stage3 || 0) / 1000).toFixed(1)}s/s4=${((timings.stage4 || 0) / 1000).toFixed(1)}s`;
      const targetTag = (item.elapsedMs / 1000) <= 45 ? '≤45s✔' : '>45s';
      console.log(
        `${String(item.level).padStart(3)}% ${item.tier.padEnd(12)} 耗时 ${(item.elapsedMs / 1000).toFixed(1)}s (${targetTag}, ${timingSummary}, cache=${item.metrics.jd_cache_hit ? 'hit' : 'miss'}, merge=${item.metrics.merged_stage1_2 ? 'yes' : 'no'})`
        + ` | 平均保留 ${pct(item.metrics.avg_orig_retention)}`
        + ` | 最大保留 ${pct(item.metrics.max_orig_retention)}`
        + ` | 重构幅度 ${pct(1 - Number(item.metrics.avg_orig_retention))}`
        + ` | 平均 STAR ${Number(item.metrics.avg_star_score).toFixed(2)}`
        + ` | ATS ${item.atsBefore}% → ${item.atsAfter}%`
        + ` | 回炉 ${item.metrics.retry_rounds} 轮 / 失败批次 ${item.metrics.retry_failed_batches}`
      );
    }

    const sampleBlocks = results[0]?.editableBlocks?.slice(0, 2) || [];
    if (sampleBlocks.length) {
      console.log('\n================ 代表性经历文本对照 ================');
      for (const [index, sample] of sampleBlocks.entries()) {
        console.log(`\n【经历 ${index + 1} · ${sample.section} · ${sample.block_id}】`);
        console.log(`原文：${sample.original_text}`);
        for (const item of results) {
          const current = item.editableBlocks.find((block) => block.block_id === sample.block_id);
          console.log(`${String(item.level).padStart(3)}%：${current?.rewritten_text || '(缺失)'}`);
        }
      }
    }

    if (failures.length) {
      console.error(`\n✖ 验收未通过：${failures.length} 项断言失败`);
      for (const failure of failures) console.error(`  - ${failure}`);
      return 1;
    }
    console.log('\n✔ 真实模型三档验收全部通过');
    return 0;
  } finally {
    // Best-effort cleanup. Public deployments may not expose resume/application
    // DELETE endpoints; local mode removes the whole temp DB below.
    if (client) {
      for (const id of createdDraftIds.reverse()) {
        await client.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      }
      for (const id of createdResultResumeIds.reverse()) {
        await client.request(`/api/v1/resumes/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      }
      if (remoteMode && createdSourceResumeId) {
        const cleaned = await client.request(`/api/v1/resumes/${encodeURIComponent(createdSourceResumeId)}`, { method: 'DELETE' })
          .then(() => true)
          .catch(() => false);
        if (!cleaned) {
          console.warn(`⚠ 目标环境未提供简历删除接口，临时简历 ${createdSourceResumeId} 需由测试账号管理员清理。`);
        }
      }
      if (remoteMode && createdApplicationId) {
        const cleaned = await client.request(`/api/v1/applications/${encodeURIComponent(createdApplicationId)}`, { method: 'DELETE' })
          .then(() => true)
          .catch(() => false);
        if (!cleaned) {
          console.warn(`⚠ 目标环境未提供岗位删除接口，临时岗位 ${createdApplicationId} 需由测试账号管理员清理。`);
        }
      }
    }
    if (server) await server.stop({ keepData: false }).catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`✖ 验收脚本异常：${error?.stack || error}`);
    process.exitCode = 1;
  });
