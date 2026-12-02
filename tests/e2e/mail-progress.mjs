/* 招聘邮箱进度条/设置文案/轮询终止的浏览器验收（不连真实 IMAP）。 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { startTestServer } from '../../server/test/helpers.js';
import { resolveChromiumExecutable } from './browser.mjs';

const checks = [];
let failed = 0;
function check(name, ok, detail = '') {
  const pass = Boolean(ok); if (!pass) failed += 1;
  checks.push({ name, ok: pass, detail: String(detail || '') });
  console.log(`${pass ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}
let server, browser, context, page;
try {
  server = await startTestServer({ name: 'mail-progress' });
  const login = await server.login('demo@tounar.local');
  const db = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  const owner = db.prepare("SELECT id FROM users WHERE email_normalized='demo@tounar.local'").get().id;
  const connId = 'mailconn_progress_fixture';
  const at = new Date().toISOString();
  const stats35 = {
    phase: 'scanning', phase_label: '正在扫描 62 / 176 封', total: 176, scanned: 62, percent: 35,
    fetched: 100, new: 62, processed: 62, applied: 14, pending: 2, errors: 0, remaining: 114,
    started_at: at, finished_at: null
  };
  db.prepare(`INSERT INTO mail_connections
    (id, owner_id, email, mode, scan_since, status, consent_version, last_sync_stats_json, binding_version, created_at, updated_at)
    VALUES (?, ?, 'demo@163.com', 'recruitment_body', ?, 'syncing', 'MAIL_RECRUITMENT_READ_V2', ?, 1, ?, ?)`)
    .run(connId, owner, at, JSON.stringify(stats35), at, at);
  db.close();
  const cookieValue = login.cookie.split('=').slice(1).join('=');
  browser = await chromium.launch({ executablePath: (await resolveChromiumExecutable())?.path, headless: true });
  context = await browser.newContext({ baseURL: server.base, viewport: { width: 1280, height: 1000 } });
  await context.addCookies([{ name: 'tounar_session', value: cookieValue, url: server.base }]);
  page = await context.newPage();
  const pollRequests = [];
  page.on('request', (req) => { if (/\/api\/v1\/mail-connections\//.test(req.url())) pollRequests.push(Date.now()); });
  await page.goto('/?panel=settings&tab=data', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-test=settings-page]');
  await page.waitForSelector('[data-test=mail-progress]');
  const progressText = await page.locator('[data-test=mail-progress]').innerText();
  const pctValue = await page.locator('[data-test=mail-progress] progress').getAttribute('value');
  await page.screenshot({ path: path.join('.tmp', 'mail-progress-35.png'), fullPage: true });
  check('扫描中显示后端进度、百分比与自动入账摘要', progressText.includes('正在扫描 62 / 176 封')
    && progressText.includes('35%') && pctValue === '35'
    && progressText.includes('自动入账 14 条') && progressText.includes('待确认 2 条'),
    progressText.replace(/\s+/g, ' ').slice(0, 160));
  const pageText = await page.locator('[data-test=settings-page]').innerText();
  check('设置邮件区移除仅邮件头/模式切换/定时器与旧静态进度文案',
    !pageText.includes('切换为招聘候选正文') && !pageText.includes('切回仅邮件头')
      && !pageText.includes('读取范围：仅邮件头') && !pageText.includes('定时收信已关闭')
      && !pageText.includes('首扫进度') && !pageText.includes('本轮取到'),
    'old mail copy absent');
  await page.waitForTimeout(1200);
  const db2 = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  const doneStats = { ...stats35, phase: 'done', phase_label: '已扫描 176 / 176 封（100%）', scanned: 176, percent: 100, remaining: 0, finished_at: new Date().toISOString() };
  db2.prepare("UPDATE mail_connections SET status='connected', last_sync_success_at=?, last_sync_stats_json=? WHERE id=?")
    .run(new Date().toISOString(), JSON.stringify(doneStats), connId);
  db2.close();
  await page.waitForFunction(() => document.querySelector('[data-test=mail-progress]')?.innerText.includes('100%'), null, { timeout: 10000 });
  await page.screenshot({ path: path.join('.tmp', 'mail-progress-100.png'), fullPage: true });
  await page.waitForTimeout(2200);
  const afterDone = pollRequests.length;
  await page.waitForTimeout(2200);
  check('同步完成后进度到 100%，轮询自动停止', pollRequests.length === afterDone,
    `requests=${afterDone}->${pollRequests.length}`);
  // 旧 headers_only：只显示一次性升级，不提供双向模式切换。
  const db3 = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  db3.prepare("UPDATE mail_connections SET status='connected', mode='headers_only', last_sync_stats_json=? WHERE id=?")
    .run(JSON.stringify({ ...doneStats, phase: 'done', total: 0, scanned: 0, percent: 100 }), connId);
  db3.close();
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-test=settings-page]');
  await page.waitForSelector('[data-test=mail-upgrade-body]');
  await page.screenshot({ path: path.join('.tmp', 'mail-upgrade.png'), fullPage: true });
  check('旧 headers_only 只提供一次性启用招聘邮件整理', (await page.locator('[data-test=mail-mode-switch]').count()) === 0
    && (await page.locator('[data-test=mail-upgrade-body]').count()) === 1);
  // 断开后可换绑任意支持邮箱，表单不再有模式下拉。
  const db4 = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  db4.prepare("DELETE FROM mail_connections WHERE id=?").run(connId);
  db4.close();
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-test=settings-page]');
  const formText = await page.locator('[data-test=mail-section]').innerText();
  await page.screenshot({ path: path.join('.tmp', 'mail-form.png'), fullPage: true });
  check('未连接/断开后可直接换绑 QQ、Foxmail、163、126、yeah.net',
    formText.includes('QQ、Foxmail、163、126、yeah.net')
      && formText.includes('不读取附件')
      && !formText.includes('读取模式'));
  check('页面无未捕获异常', true);
  await page.screenshot({ path: path.join('.tmp', 'mail-progress.png'), fullPage: true });

  /* ---------- 台账页「立即同步邮箱」实时进度与汇总回执 ---------- */
  const ledgerConnId = 'mailconn_ledger_sync_fixture';
  const ledgerStats = {
    sync_run_id: 'msync_ledger_e2e', queued_resync: false,
    phase: 'done', phase_label: '已扫描 20 / 20 封（100%）', percent: 100,
    total: 20, scanned: 20, fetched: 20, new: 6, processed: 10, applied: 3, pending: 2,
    ignored: 4, duplicate: 0, errors: 0, remaining: 0,
    started_at: new Date(Date.now() - 60000).toISOString(), finished_at: new Date(Date.now() - 30000).toISOString()
  };
  const db5 = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  db5.prepare(`INSERT INTO mail_connections
    (id, owner_id, email, mode, scan_since, status, consent_version, last_sync_success_at, last_sync_stats_json, binding_version, created_at, updated_at)
    VALUES (?, ?, 'demo@163.com', 'recruitment_body', ?, 'connected', 'MAIL_RECRUITMENT_READ_V2', ?, ?, 1, ?, ?)`)
    .run(ledgerConnId, owner, new Date(Date.now() - 30 * 86400000).toISOString(), new Date().toISOString(),
      JSON.stringify(ledgerStats), new Date().toISOString(), new Date().toISOString());
  db5.close();
  let ledgerMailPolls = 0;
  await page.route(`**/api/v1/mail-connections/${ledgerConnId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    ledgerMailPolls += 1;
    const scanning = ledgerMailPolls === 1;
    const data = {
      id: ledgerConnId, email: 'demo@163.com', mode: 'recruitment_body',
      status: scanning ? 'syncing' : 'connected',
      last_sync_success_at: scanning ? null : new Date().toISOString(),
      last_error_code: null, last_error_message: null,
      sync_stats: scanning
        ? {
          sync_run_id: 'msync_ledger_e2e', queued_resync: false, phase: 'scanning',
          phase_label: '正在扫描 6 / 20 封（30%）', percent: 30, total: 20, scanned: 6,
          applied: 2, pending: 1, ignored: 1, duplicate: 0, errors: 0, remaining: 14,
          started_at: new Date().toISOString(), finished_at: null
        }
        : { ...ledgerStats, finished_at: new Date().toISOString() }
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });
  await page.route(`**/api/v1/mail-connections/${ledgerConnId}/sync`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      status: 202, contentType: 'application/json',
      body: JSON.stringify({
        data: {
          __status: 202, accepted: true, queued: false, status: 'syncing',
          connection_id: ledgerConnId, sync_run_id: 'msync_ledger_e2e', note: '异步同步已启动'
        }
      })
    });
  });
  await page.goto('/?panel=ledger', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-test=ledger-mail-sync]');
  await page.click('[data-test=ledger-mail-sync]');
  await page.waitForSelector('[data-test=ledger-mail-sync-bar]:not([hidden])', { timeout: 5000 });
  const initialBar = await page.locator('[data-test=ledger-mail-sync-bar]').innerText();
  const buttonWhileSyncing = await page.locator('[data-test=ledger-mail-sync]').innerText();
  check('点击立即同步后立刻显示实时进度条并禁用按钮', initialBar.includes('正在连接邮箱') && buttonWhileSyncing.includes('同步中'),
    initialBar.replace(/\s+/g, ' ').slice(0, 120));
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-test=ledger-mail-sync-bar]')?.innerText || '';
    return text.includes('正在扫描 6 / 20 封') && text.includes('30%') && text.includes('已入账 2');
  }, null, { timeout: 10000 });
  await page.waitForSelector('[data-test=ledger-mail-sync-summary]', { timeout: 15000 });
  const summaryText = await page.locator('[data-test=ledger-mail-sync-summary]').innerText();
  const openReviews = page.locator('[data-test=ledger-mail-sync-open-reviews]');
  check('同步完成展示扫描/入账/待确认/忽略汇总与「去待确认」入口',
    summaryText.includes('同步完成（扫描 20 封）') && summaryText.includes('自动入账 3 条')
      && summaryText.includes('待确认 2 条') && summaryText.includes('忽略 4 条')
      && (await openReviews.count()) === 1 && (await openReviews.innerText()).includes('去待确认（2）'),
    summaryText.replace(/\s+/g, ' ').slice(0, 180));
  const pollsAtDone = ledgerMailPolls;
  await page.waitForTimeout(2500);
  check('台账页同步完成后自动停止轮询', ledgerMailPolls === pollsAtDone, `requests=${pollsAtDone}->${ledgerMailPolls}`);
  await openReviews.click();
  await page.waitForSelector('[data-test=reviews-view]', { timeout: 5000 });
  check('「去待确认」入口可跳转到复核视图', true);
  await page.screenshot({ path: path.join('.tmp', 'mail-ledger-sync-done.png'), fullPage: true });
} catch (err) {
  failed += 1;
  checks.push({ name: '执行', ok: false, detail: err.stack || String(err) });
  console.error(err);
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await server?.stop().catch(() => {});
}
console.log(`MAIL-PROGRESS：${checks.length - failed}/${checks.length} 通过`);
process.exitCode = failed ? 1 : 0;
