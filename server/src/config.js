import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(DATA_DIR, 'outbox'), { recursive: true, mode: 0o700 });

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function boolEnv(name, fallback = false) {
  if (process.env[name] == null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name]).toLowerCase());
}

function confidenceEnv(name, fallback) {
  const value = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
}

function loadOrCreateSecret(fileName) {
  const file = path.join(DATA_DIR, fileName);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const value = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return value;
}

const masterKeyHex = process.env.MASTER_KEY || loadOrCreateSecret('master.key');
if (!/^[0-9a-f]{64}$/i.test(masterKeyHex)) {
  throw new Error('MASTER_KEY must be 64 hex characters (32 bytes).');
}
const internalTickToken = process.env.INTERNAL_TICK_TOKEN || loadOrCreateSecret('internal-tick.token');
const allowedEmails = new Set(
  (process.env.ALLOWED_EMAILS ?? 'demo@tounar.local,peer@tounar.local')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
);
const hasAiGateway = Boolean(process.env.AI_API_URL && process.env.AI_API_KEY);
const mailIntakeJudgeDefault = hasAiGateway && !process.env.JEV_API_KEY ? 'flash' : 'jev';
const mailIntakeJudge = String(process.env.MAIL_INTAKE_JUDGE || mailIntakeJudgeDefault).toLowerCase();
const autoIntakeDefault = hasAiGateway && (Boolean(process.env.JEV_API_KEY) || mailIntakeJudge === 'flash');

export const config = {
  root: ROOT,
  dataDir: DATA_DIR,
  dbPath: process.env.DB_PATH || path.join(DATA_DIR, 'tounar.sqlite'),
  webDir: path.join(ROOT, 'web'),
  // 发布到托管沙箱时反向代理要求监听 0.0.0.0；本地想收窄可用 HOST=127.0.0.1 覆盖
  host: process.env.HOST || '0.0.0.0',
  port: intEnv('PORT', 4310),
  appBaseUrl: (process.env.APP_BASE_URL || `http://127.0.0.1:${intEnv('PORT', 4310)}`).replace(/\/$/, ''),
  // 托管平台要求分享码时（如 WorkBuddy 的 ?sharecode=…），邮件/深链会自动带上。
  // 不设置则完全不影响本机与普通域名。
  shareCode: process.env.SHARE_CODE || '',
  appEnv: process.env.APP_ENV || 'development',
  appVersion: process.env.APP_VERSION || '1.2.0',
  allowedEmails,
  openRegistration: boolEnv('OPEN_REGISTRATION', true),
  adminEmails: new Set((process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)),
  testMailRecipients: new Set((process.env.TEST_MAIL_RECIPIENTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)),
  enableMailBusinessTest: boolEnv('ENABLE_MAIL_BUSINESS_TEST', false),
  // 仅本机开发/自测：管理员 OTP 直接回显，不发送邮件。默认关闭，生产禁止开启。
  enableSelftestLogin: boolEnv('ENABLE_SELFTEST_LOGIN', false),
  masterKey: Buffer.from(masterKeyHex, 'hex'),
  otpPepper: process.env.OTP_PEPPER || crypto.createHash('sha256').update(masterKeyHex + ':otp').digest('hex'),
  sessionDays: intEnv('SESSION_DAYS', 30),
  otpTtlMinutes: intEnv('OTP_TTL_MINUTES', 10),
  otpMaxAttempts: intEnv('OTP_MAX_ATTEMPTS', 5),
  otpResendSeconds: intEnv('OTP_RESEND_SECONDS', 60),
  otpMaxPerHour: intEnv('OTP_MAX_PER_HOUR', 5),
  sensitiveReauthMinutes: intEnv('SENSITIVE_REAUTH_MINUTES', 10),
  internalTickToken,
  mailMode: process.env.MAIL_MODE || (process.env.SMTP_URL ? 'smtp' : 'outbox'),
  smtpUrl: process.env.SMTP_URL || '',
  mailFrom: process.env.MAIL_FROM || 'Tounar 帮你理 <no-reply@tounar.local>',
  outboxDir: path.join(DATA_DIR, 'outbox'),
  mailSyncMinutes: intEnv('MAIL_SYNC_MINUTES', 25),
  reminderHour: intEnv('REMINDER_HOUR', 8),
  reminderMinute: intEnv('REMINDER_MINUTE', 0),
  reminderTickSeconds: intEnv('REMINDER_TICK_SECONDS', 30),
  // ENABLE_SCHEDULER 是旧的全局开关；收信与提醒可各自覆盖，互不牵连。
  // 关掉提醒发信时仍可继续收信；关掉收信时也不影响 08:00 提醒窗口。
  enableScheduler: boolEnv('ENABLE_SCHEDULER', true),
  enableMailScheduler: boolEnv('ENABLE_MAIL_SCHEDULER', boolEnv('ENABLE_SCHEDULER', true)),
  enableReminderScheduler: boolEnv('ENABLE_REMINDER_SCHEDULER', boolEnv('ENABLE_SCHEDULER', true)),
  // D03 已冻结（2026-10-22）：看过未投的线索 30 天自动归档，保留可查、不计入累计投递
  browseArchiveDays: intEnv('BROWSE_ARCHIVE_DAYS', 30),
  browseArchiveSetClosed: boolEnv('BROWSE_ARCHIVE_SET_CLOSED', false),
  // D05 已冻结（2026-10-22）：终态允许人工纠错（强制填原因 + 全程留痕），机器不写死
  d05AllowTerminalCorrection: boolEnv('D05_ALLOW_TERMINAL_CORRECTION', true),
  d12AllowMissingJd: boolEnv('D12_ALLOW_MISSING_JD', false),
  d12AllowMissingLink: boolEnv('D12_ALLOW_MISSING_LINK', false),
  d12AllowMissingAppliedAt: boolEnv('D12_ALLOW_MISSING_APPLIED_AT', false),
  d12AllowMailInferredAppliedAt: boolEnv('D12_ALLOW_MAIL_INFERRED_APPLIED_AT', true),
  // D08 已冻结（2026-10-22）：高置信度（默认 ≥0.9）自动判定终态；低置信度进待确认
  autoTerminalFromMail: boolEnv('AUTO_TERMINAL_FROM_MAIL', true),
  autoTerminalConfidence: confidenceEnv('AUTO_TERMINAL_CONFIDENCE', 0.9),
  autoProgressConfidence: confidenceEnv('AUTO_PROGRESS_CONFIDENCE', 0.8),
  // D08 已冻结：待确认队列每 15 天随提醒邮件汇总一次
  reviewDigestDays: intEnv('REVIEW_DIGEST_DAYS', 15),
  aIncludeNewViews: boolEnv('A_INCLUDE_NEW_VIEWS', false),
  aDeadlineHours: intEnv('A_DEADLINE_HOURS', 0),
  imapClientId: process.env.IMAP_CLIENT_ID || 'Tounar-BangNiLi/0.1',
  imapConnectTimeoutMs: intEnv('IMAP_CONNECT_TIMEOUT_MS', 20000),
  maxEventBatch: intEnv('MAX_EVENT_BATCH', 50),
  pairingTtlMinutes: intEnv('PAIRING_TTL_MINUTES', 10),
  // 共享邀请码：默认 10 个新邮箱；邀请码由 init-beta 生成哈希，不在网页/插件内硬编码。
  betaInviteMaxUses: intEnv('BETA_INVITE_MAX_USES', 10),
  deviceTokenDays: intEnv('DEVICE_TOKEN_DAYS', 180),
  reminderLinkDays: intEnv('REMINDER_LINK_DAYS', 14),
  confirmationTtlMinutes: intEnv('CONFIRMATION_TTL_MINUTES', 10),
  // WorkBuddy 云服务（wbapp_Yw3dKlnEp4jVVAuyNDilAW）：免密钥大模型，用于邮件/页面线索的兜底识别（D09 第一阶段）。
  // endpoint/publishableKey 属于可公开配置；置空则云端能力整体关闭，自动回退纯规则解析。
  cloudEndpoint: process.env.CLOUD_ENDPOINT || '',
  cloudPublishableKey: process.env.CLOUD_PUBLISHABLE_KEY || '',
  cloudLlmEnabled: boolEnv('CLOUD_LLM_ENABLED', true),
  cloudLlmTimeoutMs: intEnv('CLOUD_LLM_TIMEOUT_MS', 20000),
  // SQLite remains the transactional store. Production uploads encrypted,
  // consistent snapshots to the app's managed database so redeploys can restore.
  cloudPersistenceEnabled: boolEnv('CLOUD_PERSISTENCE_ENABLED', false),
  cloudSnapshotStream: process.env.CLOUD_SNAPSHOT_STREAM || 'bangnili-beta-v1',
  // 简历/岗位分析通常比邮件分类长；仍由同一个 WorkBuddy 云端客户端执行。
  aiLlmTimeoutMs: intEnv('AI_LLM_TIMEOUT_MS', 60000),
  aiMaxJobs: intEnv('AI_MAX_JOBS', 12),
  // 可选：OpenAI 兼容模型网关（服务端持有 key；未配置时回退现有 WorkBuddy 云端客户端）
  // OpenRouter-only deployments also need the existing career-ai/mail paths;
  // reuse the same server-side gateway when dedicated AI_* credentials are absent.
  aiApiUrl: process.env.AI_API_URL || (process.env.OPENROUTER_API_KEY
    ? (process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions') : ''),
  aiApiKey: process.env.AI_API_KEY || (process.env.OPENROUTER_API_KEY ? process.env.OPENROUTER_API_KEY : ''),
  aiModel: process.env.AI_MODEL || (process.env.OPENROUTER_API_KEY ? (process.env.OPENROUTER_MODEL || process.env.AGENT_MODEL || '') : ''),
  aiProvider: process.env.AI_PROVIDER || ((process.env.AI_API_URL || process.env.OPENROUTER_API_KEY) ? 'openai_compatible' : 'workbuddy_cloud'),
  // v1.1.0 Agent assistant: explicit AGENT_* > OpenRouter > existing AI_*.
  agentApiUrl: process.env.AGENT_API_URL
    || (process.env.OPENROUTER_API_KEY
      ? (process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions')
      : (process.env.AI_API_URL || '')),
  agentApiKey: process.env.AGENT_API_KEY || process.env.OPENROUTER_API_KEY || process.env.AI_API_KEY || '',
  agentModel: process.env.AGENT_MODEL || process.env.OPENROUTER_MODEL || process.env.AI_MODEL || '',
  agentProvider: process.env.AGENT_API_URL ? 'agent_custom' : (process.env.OPENROUTER_API_KEY ? 'openrouter' : (process.env.AI_API_URL ? 'ai_compatible' : 'none')),
  agentTimeoutMs: intEnv('AGENT_TIMEOUT_MS', 120000),
  agentMaxTokens: intEnv('AGENT_MAX_TOKENS', 8192),
  agentFallbackModel: process.env.AGENT_FALLBACK_MODEL || '',
  openrouterReasoningEffort: process.env.OPENROUTER_REASONING_EFFORT || '',
  // 招聘进展自动工作流：LLM 提取 → 判断（Jev 或 Flash 直判）→ 服务端校验 → 自动入账/更新/待确认。
  jevApiUrl: process.env.JEV_API_URL || 'https://api.typesafe.ai/v1/systemone',
  jevApiKey: process.env.JEV_API_KEY || '',
  jevModel: process.env.JEV_MODEL || 'jev-latest',
  jevTimeoutMs: intEnv('JEV_TIMEOUT_MS', 30000),
  // 判断模型开关：mail 只影响邮件自动同步/人工确认；plugin 独立，默认继续走 Jev。
  // flash = 复用 AI_API_* 的 OpenAI 兼容模型直接判断；jev = 现有 TypeSafe 判断。
  mailIntakeJudge,
  pluginIntakeJudge: String(process.env.PLUGIN_INTAKE_JUDGE || 'jev').toLowerCase(),
  mailIntakeJudgeFallback: String(process.env.MAIL_INTAKE_JUDGE_FALLBACK || 'none').toLowerCase(),
  // 本机到 TypeSafe 被区域限制时的 Dify 云兜底（同一工作流内有真实 Jev HTTP 节点）
  difyApiUrl: process.env.DIFY_API_URL || '',
  difyApiKey: process.env.DIFY_API_KEY || '',
  difyUserId: process.env.DIFY_USER_ID || 'tounar-confirm',
  difyTimeoutMs: intEnv('DIFY_TIMEOUT_MS', 30000),
  autoIntakeEnabled: boolEnv('AUTO_INTAKE_ENABLED', autoIntakeDefault),
  autoIntakeMinProgress: confidenceEnv('AUTO_INTAKE_MIN_PROGRESS', 0.72),
  autoIntakeMinEvidence: confidenceEnv('AUTO_INTAKE_MIN_EVIDENCE', 0.65),
  autoIntakeMinStatus: confidenceEnv('AUTO_INTAKE_MIN_STATUS', 0.6),
  autoIntakeMinCandidate: confidenceEnv('AUTO_INTAKE_MIN_CANDIDATE', 0.6),
  autoIntakeMinTerminal: confidenceEnv('AUTO_INTAKE_MIN_TERMINAL', 0.85),
  autoIntakeRetryMinutes: intEnv('AUTO_INTAKE_RETRY_MINUTES', 5),
  autoIntakeMaxAttempts: Math.max(1, intEnv('AUTO_INTAKE_MAX_ATTEMPTS', 5)),
};

export const featureFlags = {
  D01: 'frozen 2026-10-22: visible cumulative >=3s; background pause; per-job re-count',
  D02: 'frozen 2026-10-22: whitelist = tencent/bytedance/alibaba/meituan/jd/xiaomi/baidu/netease; chat not collected; expand-all-sites planned',
  D03: config.browseArchiveDays > 0 ? `frozen: ${config.browseArchiveDays} days auto-archive, kept queryable` : 'disabled',
  D04: 'frozen 2026-10-22: repeat submissions on different days = separate records; company+title only => review candidate; company filter planned',
  D05: config.d05AllowTerminalCorrection ? 'frozen: manual correction allowed, reason required, fully audited' : 'disabled by env',
  D06: 'frozen 2026-10-22: daily digest; status-updated records silenced next day (consumed outbox); B-class 7-day per-record throttle',
  D07: 'frozen: no inferred interview completion; 已面 N 天 as email tag only',
  D08: `frozen: auto terminal when confidence >= ${config.autoTerminalConfidence}; else review; review digest every ${config.reviewDigestDays} days`,
  D09: 'frozen direction 2026-10-22: LLM for plugin scanning (site recognition / user behavior / lead capture); phase 1 live 2026-10-22: WorkBuddy cloud keyless LLM as mail-parse fallback (never auto-terminal, always review)',
  D10: 'custom local pairing/whitelist; external platform verification blocked (G01/G03)',
  D11: 'frozen: 08:00 Asia/Shanghai trigger; same-day retry; no second-precision guarantee',
  D12: 'frozen: auto-capture default; manual entry fallback with lead autofill',
  AUTO_INTAKE: config.autoIntakeEnabled ? `frozen 2026-11-01: LLM extraction + ${config.mailIntakeJudge === 'flash' ? 'Flash direct judgement (mail)' : 'Jev judgement'} + server validation; thresholds ${config.autoIntakeMinProgress}/${config.autoIntakeMinEvidence}` : 'disabled by config or missing AI/JEV credentials',
  D13: 'pending user decision (note field)'
};
