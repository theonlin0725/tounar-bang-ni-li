/*
 * 开放注册（v1.2 open-registration）真实链路 E2E 回归：
 *  1) 模拟真实生产库带 beta_invites 存量记录（启用中已满额 + 已关闭），且 ALLOWED_EMAILS 为空
 *  2) 官网首页中英文页脚与登录页 UI 校验（无邀请码输入框、无过时内测文案、0 脚本报错）
 *  3) 全新随机邮箱 OTP 注册 → /api/v1/me → 新建/查看台账 → 设置页 → 退出 → 同邮箱复登保留数据
 *  4) /r/<token> 邮件回看落地页 compact 登录（无邀请码输入框、正常登录并查看回看卡片）
 *  5) 应急开关 OPEN_REGISTRATION=false 下服务端返回 403 时登录页正常提示且无 ReferenceError
 *
 * 运行：npm run test:open-reg
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { startTestServer } from '../../server/test/helpers.js';
import { resolveChromiumExecutable } from './browser.mjs';

const checks = [];
let failed = 0;

function check(name, ok, detail = '') {
  const pass = Boolean(ok);
  if (!pass) failed += 1;
  checks.push({ name, ok: pass, detail: String(detail || '') });
  console.log(`${pass ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function inviteCodeHash(dir, code) {
  const key = fs.readFileSync(`${dir}/master.key`, 'utf8').trim();
  const norm = String(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`${key}:beta-invite:${norm}`).digest('hex');
}

function ymdDaysAgo(days) {
  const d = new Date(Date.now() - days * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, { timeout = 15000, interval = 150, label = '条件' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

let server = null;
let closedServer = null;
let browser = null;

try {
  const resolved = await resolveChromiumExecutable();
  if (!resolved) throw new Error('未找到可用 Chromium');
  browser = await chromium.launch({ headless: true, executablePath: resolved.path });

  /* ================= 场景 1：预置存量 beta_invites 记录 ================= */
  server = await startTestServer({
    name: 'open-reg-e2e',
    env: { ALLOWED_EMAILS: '', ADMIN_EMAILS: 'admin@tounar.local', CLOUD_LLM_ENABLED: 'false' }
  });
  {
    const db = new DatabaseSync(`${server.dir}/tounar.sqlite`);
    try {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO beta_invites (id, code_hash, max_uses, used_count, active, created_at)
        VALUES ('inv_e2e_full', ?, 10, 10, 1, ?)`).run(inviteCodeHash(server.dir, 'BNL-FULL-0001-0001'), now);
      db.prepare(`INSERT INTO beta_invites (id, code_hash, max_uses, used_count, active, created_at)
        VALUES ('inv_e2e_closed', ?, 10, 4, 0, ?)`).run(inviteCodeHash(server.dir, 'BNL-CLSD-0002-0002'), now);
    } finally {
      db.close();
    }
  }
  check('OR-01 已在隔离库预置启用已满额与已关闭的存量 beta_invites 记录', true);

  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, baseURL: server.base, locale: 'zh-CN' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !/401|404/.test(msg.text())) errors.push(`console: ${msg.text()}`);
  });

  /* ================= 场景 2：官网首页 → 登录页 UI 校验 ================= */
  await page.goto('/', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-test=home-page]');
  const zhFooter = await page.locator('.tn-home-footer').innerText();
  check('OR-02a 官网中文页脚已移除受邀内测文案',
    !zhFooter.includes('受邀用户') && !zhFooter.includes('内测说明'), zhFooter.replace(/\s+/g, ' '));

  await page.click('[data-test=home-lang-en]');
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  const enFooter = await page.locator('.tn-home-footer').innerText();
  check('OR-02b 官网英文页脚已移除 Invite-only 文案',
    !/invite-only/i.test(enFooter), enFooter.replace(/\s+/g, ' '));

  await page.click('[data-test=home-lang-zh]');
  await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
  await page.click('[data-test=home-cta-login]');
  await page.waitForSelector('[data-test=login-email]');

  const loginBody = await page.locator('#tn-root').innerText();
  check('OR-02c 登录页不存在邀请码输入框与内测文案',
    (await page.locator('[data-test=login-invite]').count()) === 0
      && !loginBody.includes('内测邀请码')
      && !loginBody.includes('仅开放给受邀用户')
      && loginBody.includes('使用邮箱验证码即可登录或自动创建账号'));

  await page.click('[data-test=login-plugin-help]');
  await page.waitForSelector('[data-test=plugin-help-modal]');
  const helpBody = await page.locator('[data-test=plugin-help-modal]').innerText();
  check('OR-02d 插件安装指引弹窗不再出现应用邀请码过时文案',
    helpBody.includes('平台分享码') && !helpBody.includes('应用邀请码'));
  await page.click('[data-test=plugin-help-close]');
  await page.locator('[data-test=plugin-help-modal]').waitFor({ state: 'detached' });

  /* ================= 场景 3：全新随机邮箱注册 → 业务 → 退出 → 复登 ================= */
  const randomEmail = `openreg-${Date.now()}-${Math.floor(Math.random() * 10000)}@example.com`;
  await page.fill('[data-test=login-email]', randomEmail);
  await page.click('[data-test=login-send]');
  await page.waitForSelector('[data-test=login-code]', { state: 'visible' });
  const otp1 = await server.readOtpCode(randomEmail);
  await page.fill('[data-test=login-code]', otp1);
  await page.click('[data-test=login-submit]');
  await page.waitForSelector('[data-test=header-email]');
  await page.waitForFunction(() => document.querySelector('[data-test=stat-total]')?.textContent.trim() === '0');

  const meRes = await page.evaluate(async () => {
    const r = await fetch('/api/v1/me');
    return { status: r.status, json: await r.json() };
  });
  check('OR-03a 全新随机邮箱直接 OTP 注册并登录成功（非管理员、allowlisted=true）',
    meRes.status === 200
      && meRes.json?.data?.user?.email === randomEmail
      && meRes.json?.data?.user?.is_admin === false
      && meRes.json?.data?.user?.allowlisted === true,
    JSON.stringify(meRes.json?.data?.user));

  {
    const db = new DatabaseSync(`${server.dir}/tounar.sqlite`);
    try {
      const fullRow = db.prepare('SELECT used_count FROM beta_invites WHERE id=?').get('inv_e2e_full');
      const closedRow = db.prepare('SELECT used_count FROM beta_invites WHERE id=?').get('inv_e2e_closed');
      check('OR-03b 存量 beta_invites.used_count 未被修改',
        fullRow?.used_count === 10 && closedRow?.used_count === 4,
        `full=${fullRow?.used_count}, closed=${closedRow?.used_count}`);
    } finally {
      db.close();
    }
  }

  if (await page.locator('[data-test=onboarding-skip]').isVisible().catch(() => false)) {
    await page.click('[data-test=onboarding-skip]');
  }

  await page.click('[data-test=open-manual]');
  await page.waitForSelector('[data-test=manual-modal]');
  await page.fill('[data-test=manual-company]', '开放注册科技');
  await page.fill('[data-test=manual-title]', '全栈工程师');
  await page.fill('[data-test=manual-applied-date]', ymdDaysAgo(20));
  await page.locator('[data-test=manual-modal] textarea').first().fill('负责核心业务前后端研发与质量保障');
  await page.locator('[data-test=manual-modal] input[type=url]').first().fill('https://jobs.example.com/openreg/fullstack');
  await page.click('[data-test=manual-submit]');
  await page.waitForSelector('[data-test=detail-drawer]');
  await page.waitForFunction(() => document.querySelector('[data-test=stat-total]')?.textContent.trim() === '1');
  await page.click('[data-test=detail-drawer] .tn-drawer-close');
  await page.waitForSelector('[data-test=detail-drawer]', { state: 'detached' });
  check('OR-03c 新注册用户可正常新建并查看台账记录',
    (await page.locator('[data-test=ledger-row]', { hasText: '开放注册科技' }).count()) === 1);

  await page.click('[data-test=nav-settings]');
  await page.waitForSelector('[data-test=settings-page]');
  await page.waitForSelector('[data-test=pref-mode]');
  await page.selectOption('[data-test=pref-frequency]', 'daily');
  await page.click('[data-test=pref-save]');
  await page.waitForFunction(() => [...document.querySelectorAll('#tn-toasts .tn-toast')].some((n) => n.textContent.includes('提醒设置已保存')));
  check('OR-03d 设置页可正常打开与保存偏好',
    (await page.locator('[data-test=settings-page]').count()) === 1
      && (await page.locator('[data-test=settings-tab-mail-admin]').count()) === 0);

  await page.click('[data-test=logout]');
  await page.waitForSelector('[data-test=confirm-ok]');
  await page.click('[data-test=confirm-ok]');
  await page.waitForSelector('[data-test=login-email]');

  const prevOtpFile = server.latestOutbox('otp', randomEmail)?.__file || null;
  await page.fill('[data-test=login-email]', randomEmail);
  await page.click('[data-test=login-send]');
  await page.waitForSelector('[data-test=login-code]', { state: 'visible' });
  const otp2 = await waitFor(() => {
    const rec = server.latestOutbox('otp', randomEmail);
    return rec && rec.__file !== prevOtpFile ? rec.metadata?.dev_code : null;
  }, { label: '复登 OTP 写入 outbox' });
  await page.fill('[data-test=login-code]', otp2);
  await page.click('[data-test=login-submit]');
  await page.waitForSelector('[data-test=header-email]');
  await page.waitForFunction(() => document.querySelector('[data-test=stat-total]')?.textContent.trim() === '1');
  check('OR-03e 退出后同邮箱重新 OTP 登录正常且台账数据完整保留',
    (await page.textContent('[data-test=header-email]')).trim() === randomEmail
      && (await page.locator('[data-test=ledger-row]', { hasText: '开放注册科技' }).count()) === 1);

  /* ================= 场景 4：/r/<token> 邮件回看落地页 compact 登录 ================= */
  const tickRes = await server.tick({ reminders: true });
  const reminderMail = await waitFor(() => server.latestOutbox('reminder', randomEmail), { label: '提醒邮件写入 outbox' });
  const tokenMatch = String(reminderMail?.text || '').match(/\/r\/(rl_[A-Za-z0-9_-]+)/);
  const reminderToken = tokenMatch ? tokenMatch[1] : null;
  if (tickRes.status !== 200 || !reminderToken) {
    throw new Error(`未生成回看链接：tick=${tickRes.status}`);
  }

  const landingCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, baseURL: server.base, locale: 'zh-CN' });
  const landingPage = await landingCtx.newPage();
  landingPage.setDefaultTimeout(20000);
  landingPage.on('pageerror', (err) => errors.push(`landing pageerror: ${err.message}`));
  landingPage.on('console', (msg) => {
    if (msg.type() === 'error' && !/401|404/.test(msg.text())) errors.push(`landing console: ${msg.text()}`);
  });

  await landingPage.goto(`/r/${reminderToken}`, { waitUntil: 'networkidle' });
  await landingPage.waitForSelector('[data-test=landing-login]');
  const compactText = await landingPage.locator('[data-test=landing-login]').innerText();
  check('OR-04a /r/<token> 未登录 compact 登录页无邀请码输入框且无内测邀请码文案',
    (await landingPage.locator('[data-test=login-invite]').count()) === 0
      && !compactText.includes('内测邀请码'));

  const prevLandingOtp = server.latestOutbox('otp', randomEmail)?.__file || null;
  await landingPage.fill('[data-test=login-email]', randomEmail);
  await landingPage.click('[data-test=login-send]');
  await landingPage.waitForSelector('[data-test=login-code]', { state: 'visible' });
  const otp3 = await waitFor(() => {
    const rec = server.latestOutbox('otp', randomEmail);
    return rec && rec.__file !== prevLandingOtp ? rec.metadata?.dev_code : null;
  }, { label: '落地页 OTP 写入 outbox' });
  await landingPage.fill('[data-test=login-code]', otp3);
  await landingPage.click('[data-test=login-submit]');
  await landingPage.waitForSelector('[data-test=landing-card]');
  const cardText = await landingPage.locator('[data-test=landing-card]').innerText();
  check('OR-04b /r/<token> compact 登录成功后正常展示回看记录卡片',
    cardText.includes('开放注册科技') && cardText.includes('全栈工程师'));
  await landingCtx.close();
  await ctx.close();

  /* ================= 场景 5：OPEN_REGISTRATION=false 前端兜底不崩溃 ================= */
  closedServer = await startTestServer({
    name: 'open-reg-closed-e2e',
    env: { OPEN_REGISTRATION: 'false', ALLOWED_EMAILS: '', CLOUD_LLM_ENABLED: 'false' }
  });
  const closedCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, baseURL: closedServer.base, locale: 'zh-CN' });
  const closedPage = await closedCtx.newPage();
  closedPage.setDefaultTimeout(20000);
  closedPage.on('pageerror', (err) => errors.push(`closed pageerror: ${err.message}`));

  await closedPage.goto('/?view=login', { waitUntil: 'networkidle' });
  await closedPage.waitForSelector('[data-test=login-email]');
  const blockedEmail = `blocked-${Date.now()}@example.com`;
  await closedPage.fill('[data-test=login-email]', blockedEmail);
  await closedPage.click('[data-test=login-send]');
  await closedPage.waitForSelector('[data-test=login-code]', { state: 'visible' });
  const blockedOtp = await closedServer.readOtpCode(blockedEmail);
  await closedPage.fill('[data-test=login-code]', blockedOtp);
  await closedPage.click('[data-test=login-submit]');
  await closedPage.waitForFunction(() => {
    const text = document.querySelector('[data-test=login-msg]')?.textContent || '';
    return text.includes('暂未获得内测资格');
  });
  const msg1 = await closedPage.locator('[data-test=login-msg]').innerText();
  check('OR-05a OPEN_REGISTRATION=false 返回 NOT_ALLOWLISTED 时前端正常显示中文提示且无脚本报错',
    msg1.includes('当前账号暂未获得内测资格'), msg1.trim());

  {
    const db = new DatabaseSync(`${closedServer.dir}/tounar.sqlite`);
    try {
      db.prepare(`INSERT INTO beta_invites (id, code_hash, max_uses, used_count, active, created_at)
        VALUES ('inv_closed_switch', ?, 10, 0, 1, ?)`).run(inviteCodeHash(closedServer.dir, 'BNL-OPEN-2026-0001'), new Date().toISOString());
    } finally {
      db.close();
    }
  }
  const blockedEmail2 = `blocked-invite-${Date.now()}@example.com`;
  await closedPage.fill('[data-test=login-email]', blockedEmail2);
  await closedPage.click('[data-test=login-send]');
  await closedPage.waitForSelector('[data-test=login-code]', { state: 'visible' });
  const blockedOtp2 = await closedServer.readOtpCode(blockedEmail2);
  await closedPage.fill('[data-test=login-code]', blockedOtp2);
  await closedPage.click('[data-test=login-submit]');
  await closedPage.waitForFunction(() => {
    const text = document.querySelector('[data-test=login-msg]')?.textContent || '';
    return text.includes('内测邀请码');
  });
  const msg2 = await closedPage.locator('[data-test=login-msg]').innerText();
  check('OR-05b OPEN_REGISTRATION=false 返回 INVITE_REQUIRED 时前端正常显示中文提示且无 ReferenceError',
    msg2.includes('首次激活需要内测邀请码'), msg2.trim());
  await closedCtx.close();

  check('OR-06 全流程浏览器控制台 0 错误且无未捕获异常', errors.length === 0, errors.join(' | '));
} catch (err) {
  failed += 1;
  console.error('✖ 开放注册真实链路 E2E 异常：', err);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (closedServer) await closedServer.stop();
  if (server) await server.stop();
}

console.log(`\n开放注册真实链路 E2E：${checks.length - failed}/${checks.length} 通过`);
if (failed) process.exitCode = 1;
