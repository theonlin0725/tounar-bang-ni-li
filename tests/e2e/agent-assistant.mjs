/* v1.1.0 Agent assistant browser acceptance: deterministic fake model, real API/SQLite/UI. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startTestServer } from '../../server/test/helpers.js';
import { DatabaseSync } from 'node:sqlite';
import { resolveChromiumExecutable } from './browser.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = path.join(ROOT, '.tmp', 'agent-e2e');
fs.mkdirSync(OUT, { recursive: true });
let server, browser, context, page;
const checks = [];
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  checks.push({ name, ok: true });
  console.log(`✔ ${name}`);
}
async function waitText(selector, text, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if ((await page.locator(selector).innerText().catch(() => '')).includes(text)) return true;
    await page.waitForTimeout(150);
  }
  throw new Error(`timeout waiting ${selector} for ${text}`);
}
try {
  server = await startTestServer({
    name: 'agent-e2e',
    env: { AGENT_FAKE_MODE: 'true', AGENT_API_URL: '', AGENT_API_KEY: '', AI_API_URL: '', AI_API_KEY: '' }
  });
  const login = await server.login('demo@tounar.local');
  const cookie = login.cookie;
  const resumeBody = await server.request('/api/v1/resumes/text', {
    method: 'POST', cookie, body: { text: '张三\n教育背景：本科计算机科学\n实习经历\n示例公司 05/2025 - 08/2025\n负责报表：使用 SQL 整理业务指标。\n项目经历\n用户增长项目 03/2026\n• 使用 Python 做数据分析，完成用户增长项目，指标提升 20%。\n第二个项目 07/2026\n• 设计访谈流程并整理反馈。\n技能：Python SQL 数据分析', filename: '产品简历' }
  });
  check('测试简历创建成功', resumeBody.status === 201, resumeBody.text);
  const app1 = (await server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': 'agent-e2e-app-1' },
    body: { company_name: '字节跳动', job_title: '数据分析师', has_applied: true, status: 'applied', applied_at: '2026-11-01T04:00:00Z', applied_at_precision: 'date', jd_summary: '负责数据分析和用户增长，要求 Python SQL 与业务分析能力', job_url: 'https://jobs.example.com/agent/e2e-1' }
  })).json.data;
  const viewed = (await server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': 'agent-e2e-viewed-1' },
    body: { company_name: '看过公司', job_title: '产品经理', has_applied: false, status: 'pending', jd_summary: '负责产品规划与需求分析', job_url: 'https://jobs.example.com/agent/e2e-viewed' }
  })).json.data;
  const noJd = (await server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': 'agent-e2e-no-jd' },
    body: { company_name: '缺JD公司', job_title: '待补岗位', has_applied: false, status: 'pending', jd_summary: '待补', job_url: 'https://jobs.example.com/agent/e2e-no-jd' }
  })).json.data;
  const app2 = (await server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': 'agent-e2e-app-2' },
    body: { company_name: '网易', job_title: '游戏策划', has_applied: true, status: 'assessment', applied_at: '2026-11-02T04:00:00Z', applied_at_precision: 'date', jd_summary: '负责游戏玩法策划与关卡设计', job_url: 'https://jobs.example.com/agent/e2e-2' }
  })).json.data;
  check('测试岗位创建成功', app1?.id && app2?.id && noJd?.id);

  browser = await chromium.launch({ headless: true, executablePath: (await resolveChromiumExecutable()).path });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: 'tounar_session', value: cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }]);
  page = await context.newPage();
  await page.goto(`${server.base}/?panel=assistant`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-view]', { timeout: 15000 });
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-input]', { timeout: 15000 });
  check('深链 /?panel=assistant 只挂载一个半屏抽屉，主工作区仍是投递台账', (await page.locator('[data-test=assistant-view]').count()) === 1
    && (await page.locator('#tn-main [data-test=assistant-view]').count()) === 0
    && (await page.textContent('[data-test=page-title]')).trim() === '投递台账'
    && (await page.locator('[data-test=nav-ledger].active').count()) === 1
    && !(await page.url()).includes('panel=assistant'));
  check('底部 AI 投递助理入口高亮且文案正确', (await page.locator('[data-test=nav-assistant].active').count()) === 1
    && (await page.locator('[data-test=nav-assistant]').innerText()).includes('AI 投递助理')
    && (await page.locator('.tn-nav-section', { hasText: '分析' }).getByText('AI 助手', { exact: true }).count()) === 0);
  const drawerBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  const composerBox = await page.locator('[data-test=assistant-input]').boundingBox();
  check('抽屉默认约半屏且底部输入框完整可见', drawerBox.width >= 600 && drawerBox.width <= 760
    && composerBox.y + composerBox.height <= 1000, JSON.stringify({ drawerBox, composerBox }));
  check('欢迎卡 4 张、画像状态真实、无工具原始结果', (await page.locator('.tn-agent-quick-card').count()) === 4
    && (await page.locator('[data-test=assistant-profile-pill]').innerText()).includes('画像：')
    && !(await page.locator('[data-test=assistant-view]').innerText()).includes('tool_call'));
  const markdown = await page.evaluate(async () => {
    const mod = await import('/assets/js/markdown.js');
    const root = document.createElement('div');
    root.append(mod.renderMarkdownNodes('## 结论\n**重点**\n- 第一条\n<script>window.__xss=1</script>'));
    return { strong: root.querySelectorAll('strong').length, list: root.querySelectorAll('ul li').length, script: root.querySelectorAll('script').length, text: root.textContent };
  });
  check('安全 Markdown 渲染标题/加粗/列表并转义 script', markdown.strong === 1 && markdown.list === 1 && markdown.script === 0 && markdown.text.includes('<script>'), JSON.stringify(markdown));
  await page.screenshot({ path: path.join(OUT, 'assistant-desktop.png'), fullPage: true });

  await page.click('[data-test="assistant-quick-查看本周投递情况"]');
  await waitText('[data-test=assistant-message]', '岗位记录', 15000);
  check('快捷卡完成只读筛选，状态文案收起', (await page.locator('[data-test=assistant-status]').count()) === 0
    && (await page.locator('[data-test=assistant-message]').count()) >= 1);
  check('首轮对话后顶部欢迎与快捷卡仍常驻', (await page.locator('.tn-agent-quick-card').count()) === 4
    && (await page.locator('[data-test=assistant-profile-onboarding]').count()) === 1);
  check('欢迎区位于对话滚动容器内部，不固定吸顶', await page.evaluate(() => {
    const thread = document.querySelector('[data-test=assistant-thread]');
    const welcome = document.querySelector('.tn-assistant-welcome');
    return Boolean(thread && welcome && thread.contains(welcome));
  }));
  await page.screenshot({ path: path.join(OUT, 'assistant-filter.png'), fullPage: true });

  await page.route('**/api/v1/agent/sessions/*/chat', (route) => route.abort());
  await page.fill('[data-test=assistant-input]', '网络异常可见错误');
  await page.click('[data-test=assistant-send]');
  await page.waitForSelector('[data-test=assistant-retry]', { timeout: 10000 });
  check('网络中断时消息流保留错误气泡与重试按钮', (await page.locator('[data-test=assistant-retry]').count()) === 1);
  await page.unroute('**/api/v1/agent/sessions/*/chat');
  await page.click('[data-test=assistant-retry]');
  await page.waitForTimeout(700);
  check('重试按钮可重新发起本轮', (await page.locator('[data-test=assistant-retry]').count()) === 0);

  await page.click('[data-test=assistant-context-profile]');
  await page.waitForSelector('[data-test=assistant-action-card]', { timeout: 15000 });
  const profileCardText = await page.locator('[data-test=assistant-action-card]').last().innerText();
  check('画像确认卡展示六维内容', profileCardText.includes('保存求职画像') && profileCardText.includes('产品经理'), profileCardText);
  await page.locator('[data-test=assistant-action-card]').last().locator('button.tn-btn-primary').click();
  await page.waitForTimeout(700);
  const savedProfile = (await server.request('/api/v1/profile', { cookie })).json.data.profile;
  check('确认后画像落盘为 confirmed', savedProfile?.status === 'confirmed' && savedProfile.preferred_locations.includes('上海'));
  await page.waitForTimeout(400);
  check('画像确认后顶部胶囊与横条实时切换', (await page.locator('[data-test=assistant-profile-pill]').innerText()).includes('画像：已建立')
    && (await page.locator('[data-test=assistant-profile-bar]').count()) === 1
    && (await page.locator('[data-test=assistant-profile-edit]').count()) === 1);

  await page.click('[data-test=assistant-context-application]');
  await page.click('[data-test=job-picker-viewed]');
  await page.waitForSelector(`[data-test=job-picker-option][data-job-id="${viewed.id}"]`, { timeout: 10000 });
  check('二级岗位选择器可展开看过没投', (await page.locator(`[data-test=job-picker-option][data-job-id="${viewed.id}"]`).count()) === 1);
  await page.keyboard.press('Escape');
  await page.click('[data-test=assistant-context-application]');
  await page.click('[data-test=job-picker-applied]');
  await page.click(`[data-test=job-picker-option][data-job-id="${app1.id}"]`);
  await page.waitForTimeout(500);
  await page.fill('[data-test=assistant-input]', '把状态改为面试');
  await page.click('[data-test=assistant-send]');
  await page.waitForSelector('[data-test=assistant-action-card]', { timeout: 15000 });
  const actionCardText = await page.locator('[data-test=assistant-action-card]').first().innerText();
  check('写操作先在确认卡展示，未直接写库', actionCardText.includes('修改') || actionCardText.includes('确认'));
  const before = (await server.request(`/api/v1/applications/${app1.id}`, { cookie })).json.data;
  check('确认前状态未变', before.status === 'applied');
  await page.locator('[data-test=assistant-action-card]').last().locator('button.tn-btn-primary').click();
  await page.waitForTimeout(500);
  const after = (await server.request(`/api/v1/applications/${app1.id}`, { cookie })).json.data;
  check('确认后状态写入台账', after.status === 'interview', after.status);

  await page.fill('[data-test=assistant-input]', '帮我按这个岗位的 JD 优化简历');
  await page.click('[data-test=assistant-send]');
  await page.waitForSelector('[data-test=assistant-action-card]', { timeout: 15000 });
  const card = page.locator('[data-test=assistant-action-card]').last();
  await card.locator('button.tn-btn-primary').click();
  await page.waitForTimeout(700);
  const versions = (await server.request('/api/v1/resumes?limit=10', { cookie })).json.data;
  check('改写确认后生成新简历版本，原版本保留', versions.length >= 2 && versions.some((item) => item.parent_resume_id));

  await page.click('[data-test=assistant-context-application]');
  await page.click('[data-test=job-picker-viewed]');
  await page.click(`[data-test=job-picker-option][data-job-id="${noJd.id}"]`);
  await page.waitForTimeout(500);
  await page.fill('[data-test=assistant-input]', '分析这个岗位的匹配度');
  await page.click('[data-test=assistant-send]');
  await page.waitForSelector('[data-test=assistant-missing-jd-card]', { timeout: 15000 });
  check('缺 JD 岗位在对话内展示补录卡', (await page.locator('[data-test=assistant-missing-jd-card]').innerText()).includes('待补岗位'));
  const jdText = '岗位职责：负责跨境业务的数据分析与用户增长策略，搭建指标体系并推动产品迭代。任职要求：本科及以上，熟悉 SQL、Python 与 A/B 测试，有跨团队沟通能力。';
  await page.fill('[data-test=missing-jd-input]', jdText);
  await page.click('[data-test=missing-jd-save]');
  await page.waitForFunction(() => document.querySelector('[data-test=assistant-missing-jd-card]')?.innerText.includes('JD 已保存'), null, { timeout: 15000 });
  const savedNoJd = (await server.request(`/api/v1/applications/${noJd.id}`, { cookie })).json.data;
  check('补录 JD 真实写入台账并自动续接', savedNoJd.jd_text.includes('跨境业务的数据分析'));
  await page.click('[data-test=assistant-context-application]');
  await page.click('[data-test=job-picker-applied]');
  await page.click(`[data-test=job-picker-option][data-job-id="${app2.id}"]`);
  await page.waitForTimeout(700);
  check('切换岗位后上下文边界可见', (await page.locator('[data-test=assistant-boundary]').last().innerText()).includes('网易'));

  await page.setViewportSize({ width: 390, height: 900 });
  await page.waitForTimeout(250);
  const mobile = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, cards: document.querySelectorAll('.tn-agent-quick-card').length }));
  check('390px 助手无页面级横向溢出', mobile.scrollWidth <= mobile.innerWidth + 1, JSON.stringify(mobile));
  const scrollState = await page.evaluate(() => {
    const thread = document.querySelector('[data-test=assistant-thread]');
    return { scrollTop: thread?.scrollTop || 0, scrollHeight: thread?.scrollHeight || 0, clientHeight: thread?.clientHeight || 0, pageY: window.scrollY };
  });
  check('长对话使用独立滚动区且不跳回页面顶部', scrollState.scrollHeight <= scrollState.clientHeight + 1 || scrollState.scrollTop > 0, JSON.stringify(scrollState));
  await page.screenshot({ path: path.join(OUT, 'assistant-mobile.png'), fullPage: true });
  await page.goto(`${server.base}/?panel=career&section=resume`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=resume-rewritten-list]', { timeout: 15000 });
  await page.waitForSelector('[data-test=resume-ai-rewrite-source]', { timeout: 15000 });
  const rewrittenListText = await page.locator('[data-test=resume-rewritten-list]').innerText();
  check('简历库「最新改写简历」展示定向公司与岗位且不覆盖原版本',
    rewrittenListText.includes('字节跳动') && rewrittenListText.includes('数据分析师')
      && (await page.locator('[data-test=resume-ai-rewrite-source]').first().innerText()).includes('AI 定向改写版本'));
  await page.locator('[data-test=resume-current] [data-test=resume-rename]').click();
  await page.waitForSelector('[data-test=resume-rename-input]', { timeout: 5000 });
  await page.fill('[data-test=resume-rename-input]', '主简历_重命名验收');
  await page.click('[data-test=resume-rename-save]');
  await page.waitForFunction(() => document.querySelector('[data-test=resume-current]')?.innerText.includes('主简历_重命名验收'), null, { timeout: 10000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=resume-current]', { timeout: 15000 });
  check('点击笔图标内联重命名简历并刷新持久化', (await page.locator('[data-test=resume-current]').innerText()).includes('主简历_重命名验收'));
  await page.screenshot({ path: path.join(OUT, 'resume-rewrite-source.png'), fullPage: true });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${server.base}/?panel=career&section=rewrite&app=${app1.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=resume-rewrite-view]', { timeout: 15000 });
  await page.waitForSelector('[data-test=rewrite-start]', { timeout: 15000 });
  check('简历改写工作台展示四卡、改写力度与历史记录区', (await page.locator('[data-test=rewrite-job-card]').count()) === 1
    && (await page.locator('[data-test=rewrite-resume-card]').count()) === 1
    && (await page.locator('[data-test=rewrite-profile-card]').count()) === 1
    && (await page.locator('[data-test=rewrite-jd-card]').count()) === 1
    && (await page.locator('[data-test=rewrite-intensity]').count()) === 1
    && (await page.locator('[data-test=rewrite-history]').count()) === 1);
  await page.click('[data-test=rewrite-start]');
  await page.waitForSelector('[data-test=rewrite-progress]', { timeout: 5000 });
  check('改写生成期间展示真实进度条', (await page.locator('[data-test=rewrite-progress-percent]').count()) === 1);
  await page.waitForSelector('[data-test=rewrite-block]', { timeout: 20000 });
  const editable = page.locator('[data-test=rewrite-description][contenteditable]');
  const labelEditable = page.locator('[data-test=rewrite-label][contenteditable]');
  check('实习和项目描述及行内小标题可编辑，章节与经历标题锁定', (await page.locator('.tn-resume-paper').count()) === 1
    && (await editable.count()) === 3 && (await labelEditable.count()) >= 1
    && (await page.locator('[data-test=rewrite-jd-overview]').count()) === 1
    && (await page.locator('.tn-resume-row[data-kind=entry] [contenteditable]').count()) === 0);
  await labelEditable.first().fill('业务指标拆解与数据报表');
  await editable.first().fill('使用 Python 整理业务指标。');
  await editable.nth(1).fill('使用 Python 做用户增长分析，项目指标提升 20%。');
  await editable.nth(1).blur();
  check('已改小标题和正文画绿色虚下划线，标题不标记',
    await editable.first().evaluate((node) => node.textContent === '使用 Python 整理业务指标。' && getComputedStyle(node).textDecorationStyle === 'dashed')
      && await labelEditable.first().evaluate((node) => node.classList.contains('is-rewritten') && getComputedStyle(node).textDecorationStyle === 'dashed')
      && (await page.locator('.tn-resume-row[data-kind=entry] .is-rewritten').count()) === 0);
  const initialSize = page.viewportSize();
  await page.setViewportSize({ width: 1800, height: 1000 });
  const paper = page.locator('.tn-resume-paper');
  const review = await page.locator('.tn-resume-review').boundingBox();
  const centered = await paper.boundingBox();
  check('没有打开原文时，简历在审阅区域居中', review.width >= 1156
    && Math.abs(2 * centered.x + centered.width - (2 * review.x + review.width)) < 2);
  await page.locator('[data-test=rewrite-change-count]').click();
  const note = page.locator('.tn-resume-note-body:visible');
  const opened = await paper.boundingBox();
  const rail = await note.boundingBox();
  check('桌面打开原文才留右栏，A4 纸宽和正文高度不变', opened.x < centered.x
    && Math.abs(opened.width - centered.width) < 1 && Math.abs(opened.height - centered.height) < 1
    && rail.x >= opened.x + opened.width && rail.x + rail.width <= review.x + review.width + 1);
  check('查看原文显示整条干净原文及命中 JD 关键词徽标，不划删除线', (await note.count()) === 1
    && (await note.innerText()).includes('示例公司') && (await note.locator('.tn-resume-note-copy').innerText()) === '负责报表：使用 SQL 整理业务指标。'
    && (await note.locator('[data-test=rewrite-note-keywords]').innerText()).includes('数据分析')
    && (await note.locator('del').count()) === 0 && (await page.locator('.tn-resume-note-toggle[aria-expanded=true]').innerText()) === '查看原文');
  const projectToggle = editable.nth(1).locator('xpath=../..').locator('.tn-resume-note-toggle');
  await projectToggle.click();
  check('切换查看另一条原文不移动简历', (await note.innerText()).includes('用户增长项目')
    && Math.abs((await paper.boundingBox()).x - opened.x) < 1);
  await note.getByRole('button', { name: '关闭', exact: true }).click();
  check('关闭原文后简历回到居中位置', (await note.count()) === 0 && Math.abs((await paper.boundingBox()).x - centered.x) < 1);
  await page.locator('[data-test=rewrite-change-count]').click();
  await note.getByRole('button', { name: '恢复本条原文' }).click();
  check('恢复同时还原小标题与正文并移除绿线', (await labelEditable.first().innerText()).includes('负责报表')
    && !(await labelEditable.first().evaluate((node) => node.classList.contains('is-rewritten')))
    && (await editable.first().innerText()).includes('SQL')
    && !(await editable.first().evaluate((node) => node.classList.contains('is-rewritten'))) && (await editable.nth(1).innerText()).includes('做用户增长分析'));
  await page.waitForResponse((res) => res.request().method() === 'PATCH' && /rewrite\/drafts\//.test(res.url()));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=rewrite-description]');
  await page.locator('[data-test=rewrite-change-count]').click();
  check('刷新后标注与对应原文保持一致', (await note.count()) === 1 && (await note.innerText()).includes('用户增长项目')
    && (await editable.nth(1).evaluate((node) => getComputedStyle(node).textDecorationStyle === 'dashed')));
  await page.screenshot({ path: path.join(OUT, 'resume-line-compare.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileEditor = await editable.nth(1).boundingBox();
  const mobileNote = await note.boundingBox();
  check('窄屏原文在对应条目下方，不压住正文', mobileNote.y >= mobileEditor.y + mobileEditor.height - 1
    && mobileNote.x + mobileNote.width <= 391);
  await page.setViewportSize(initialSize);
  await page.fill('[data-test=rewrite-name]', 'E2E定向简历');
  await page.click('[data-test=rewrite-confirm]');
  await page.waitForSelector('[data-test=rewrite-success]', { timeout: 20000 });
  const success = page.locator('[data-test=rewrite-success]');
  const href = await success.locator('a[data-test=rewrite-download]').getAttribute('href');
  check('确认后生成 Word 下载链接并保存新版本', Boolean(href?.includes('/export.docx')));
  const word = await fetch(`${server.base}${href}`, { headers: { Cookie: cookie } });
  const wordBytes = Buffer.from(await word.arrayBuffer());
  check('下载 Word 是合法 OOXML ZIP', word.status === 200 && wordBytes.subarray(0, 2).toString('latin1') === 'PK' && wordBytes.includes(Buffer.from('word/document.xml')));
  await page.screenshot({ path: path.join(OUT, 'resume-rewrite-workbench.png'), fullPage: true });

  await page.goto(`${server.base}/?panel=career&section=rewrite&app=${app1.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=rewrite-history-item]', { timeout: 15000 });
  const historyText = await page.locator('[data-test=rewrite-history]').innerText();
  check('改写历史记录列表展示已定稿记录与目标岗位', historyText.includes('字节跳动') && historyText.includes('已定稿'));
  await page.locator('[data-test=rewrite-history-open]').first().click();
  await page.waitForSelector('[data-test=rewrite-block]', { timeout: 15000 });
  check('从改写历史可点开回看 A4 审阅稿并同步 draft 参数', page.url().includes('draft=') && (await page.locator('.tn-resume-paper').count()) === 1);
  await page.goto(`${server.base}/?panel=career&section=rewrite&app=${app1.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=rewrite-resume-change]', { timeout: 15000 });
  await page.click('[data-test=rewrite-resume-change]');
  await page.waitForSelector('[data-test=rewrite-resume-picker]', { timeout: 10000 });
  const uploadFile = path.join(OUT, '新上传简历.txt');
  fs.writeFileSync(uploadFile, [
    '赵六',
    '教育背景',
    '复旦大学 2022年9月 - 2026年6月',
    '实习经历',
    '腾讯科技 2024年6月 - 2024年9月',
    '• 负责数据分析与用户增长指标体系搭建，转化率提升 15%。',
    '专业技能',
    'Python SQL'
  ].join('\n'), 'utf8');
  await page.setInputFiles('[data-test=rewrite-resume-file]', uploadFile);
  await page.waitForSelector('[data-test=rewrite-resume-picker]', { state: 'detached', timeout: 15000 });
  await waitText('[data-test=rewrite-resume-card]', '新上传简历.txt', 10000);
  check('更换简历弹窗支持直接上传新简历并自动切换选中', (await page.locator('[data-test=rewrite-resume-card]').innerText()).includes('新上传简历.txt'));
  await page.click('[data-test=rewrite-start]');
  await page.waitForSelector('[data-test=rewrite-block]', { timeout: 20000 });
  check('新上传的简历可直接发起定向改写并进入 A4 审阅', (await page.locator('.tn-resume-paper').count()) === 1
    && (await page.locator('[data-test=rewrite-description][contenteditable]').count()) >= 1);

  // Phase 1 + Phase 2: Fact Bank + 30s HR Flash QA + ATS Dashboard + Summary Toggle + Export
  const crossAppRes = await server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': 'agent-e2e-cross-app' },
    body: {
      company_name: '米哈游', job_title: '游戏策划（本地化）', has_applied: true, status: 'applied',
      applied_at: '2026-11-05T04:00:00Z', applied_at_precision: 'date',
      jd_summary: '负责游戏玩法策划、关卡设计与海外本地化运营，需要跨团队沟通与内容审核能力。',
      jd_text: '岗位职责：负责游戏玩法策划、关卡设计与海外本地化运营，需要跨团队沟通与内容审核能力。',
      job_url: 'https://jobs.example.com/agent/e2e-cross'
    }
  });
  check('跨领域测试岗位创建成功', crossAppRes.status === 201, crossAppRes.text);
  const crossApp = crossAppRes.json.data;
  await page.goto(`${server.base}/?panel=career&section=rewrite&app=${crossApp.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=fact-bank-card]', { timeout: 15000 });
  await page.click('[data-test=fact-bank-open]');
  await page.waitForSelector('[data-test=fact-bank-modal]', { timeout: 10000 });
  await page.fill('[data-test=fact-bank-title]', '游戏数值拆解项目');
  await page.fill('[data-test=fact-bank-content]', '使用 Excel 搭建过关卡节奏与战斗数值平衡模型，完成 20 个关卡测试');
  await page.click('[data-test=fact-bank-save]');
  await page.waitForFunction(() => document.querySelector('[data-test=fact-bank-list]')?.innerText.includes('游戏数值拆解项目'), null, { timeout: 10000 });
  await page.locator('[data-test=fact-bank-edit]').first().click();
  await page.fill('[data-test=fact-bank-title]', '游戏数值与关卡模型项目');
  await page.click('[data-test=fact-bank-save]');
  await page.waitForFunction(() => document.querySelector('[data-test=fact-bank-list]')?.innerText.includes('游戏数值与关卡模型项目'), null, { timeout: 10000 });
  await page.locator('[data-test=fact-bank-modal] .tn-modal-close').click();
  await page.waitForSelector('[data-test=fact-bank-modal]', { state: 'detached', timeout: 10000 });
  check('个人项目素材库新增与编辑生效', (await page.locator('[data-test=fact-bank-card]').innerText()).includes('已沉淀 1 条素材'));

  await page.click('[data-test=rewrite-flash-start]');
  await page.waitForSelector('[data-test=rewrite-flash-card]', { timeout: 15000 });
  const flashCardText = await page.locator('[data-test=rewrite-flash-card]').innerText();
  check('AI 闪问深改展示 3 道精准闪问与改前覆盖率',
    (await page.locator('[data-test=flash-question-item]').count()) === 3
      && flashCardText.includes('改前关键词覆盖率')
      && (await page.locator('[data-test=flash-save-to-bank]').isChecked()));
  await page.locator('[data-test=flash-answer-input]').first().fill('主导过 15 款校园小游戏原型关卡评审，留存提升 16%');
  await page.click('[data-test=flash-submit]');
  await page.waitForSelector('[data-test=rewrite-block]', { timeout: 25000 });
  await page.waitForSelector('[data-test=rewrite-ats-dashboard]', { timeout: 15000 });
  const atsText = await page.locator('[data-test=rewrite-ats-dashboard]').innerText();
  check('低重合度改写展示 ATS 覆盖率对比与跨领域可迁移桥接',
    atsText.includes('改前') && atsText.includes('→ 改后') && atsText.includes('跨领域可迁移桥接'));
  const matchedChip = page.locator('[data-test=ats-keyword-chip][data-matched="true"]').first();
  if ((await matchedChip.count()) > 0) {
    await matchedChip.click();
    await page.waitForTimeout(150);
  }
  const summaryToggle = page.locator('[data-test=rewrite-summary-toggle]');
  check('低重合度改写生成顶部定向摘要且默认勾选展示', (await summaryToggle.count()) === 1 && (await summaryToggle.isChecked())
    && (await page.locator('.tn-resume-row[data-kind="summary"]').isVisible()));
  await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'PATCH' && /rewrite\/drafts\//.test(res.url())),
    summaryToggle.uncheck()
  ]);
  check('取消勾选定向摘要后立即隐藏并持久化', await page.locator('.tn-resume-row[data-kind="summary"]').isHidden());
  await Promise.all([
    page.waitForResponse((res) => res.request().method() === 'PATCH' && /rewrite\/drafts\//.test(res.url())),
    summaryToggle.check()
  ]);
  check('重新勾选定向摘要后立即恢复显示', await page.locator('.tn-resume-row[data-kind="summary"]').isVisible());
  await page.click('[data-test=rewrite-confirm]');
  await page.waitForSelector('[data-test=rewrite-success]', { timeout: 20000 });
  const flashHref = await page.locator('[data-test=rewrite-success] a[data-test=rewrite-download]').getAttribute('href');
  const flashWord = await fetch(`${server.base}${flashHref}`, { headers: { Cookie: cookie } });
  check('带定向摘要的改写确认导出单页 A4 Word 成功', flashWord.status === 200);

  await page.goto(`${server.base}/?panel=career&section=rewrite&app=${crossApp.id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=fact-bank-card]', { timeout: 15000 });
  check('刷新后闪问补充细节已自动沉淀至素材库', (await page.locator('[data-test=fact-bank-card]').innerText()).includes('已沉淀 2 条素材'));
  await page.click('[data-test=fact-bank-open]');
  await page.waitForSelector('[data-test=fact-bank-item]', { timeout: 10000 });
  const bankModalText = await page.locator('[data-test=fact-bank-modal]').innerText();
  check('素材库区分闪问沉淀与手动录入并支持删除', bankModalText.includes('闪问沉淀') && bankModalText.includes('15 款校园小游戏'));
  await page.locator('[data-test=fact-bank-delete]').last().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-test=fact-bank-item]').length === 1, null, { timeout: 10000 });
  await page.locator('[data-test=fact-bank-modal] .tn-modal-close').click();
  await page.waitForSelector('[data-test=fact-bank-modal]', { state: 'detached', timeout: 10000 });

  await page.goto(`${server.base}/?panel=career&section=match`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=career-profile-card]', { timeout: 15000 });
  check('匹配分析页展示已确认画像卡与编辑入口', (await page.locator('[data-test=career-profile-card]').innerText()).includes('已确认画像')
    && (await page.locator('[data-test=profile-edit]').count()) === 1);
  await page.screenshot({ path: path.join(OUT, 'career-profile-card.png'), fullPage: true });

  await page.click('[data-test=nav-assistant]');
  await page.waitForSelector('[data-test=assistant-drawer]', { timeout: 15000 });
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-input]', { timeout: 15000 });
  check('AI 助手可从任意页面以右侧 Drawer 打开且不切走主页面',
    (await page.textContent('[data-test=page-title]')).trim() === '匹配分析'
      && (await page.locator('[data-test=assistant-drawer] [data-test=assistant-view]').count()) === 1);
  await page.click('[data-test=assistant-drawer-wide]');
  check('AI 助手 Drawer 支持宽屏切换', (await page.locator('[data-test=assistant-drawer].wide').count()) === 1);
  await page.click('[data-test=assistant-drawer-close]');
  check('AI 助手 Drawer 可关闭', (await page.locator('[data-test=assistant-drawer]').isHidden()));
  check('关闭抽屉不销毁已挂载的对话实例', (await page.locator('[data-test=assistant-drawer] [data-test=assistant-view]').count()) === 1);
  await page.click('[data-test=nav-assistant]');
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-input]', { state: 'visible', timeout: 15000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-test') === 'assistant-input', null, { timeout: 5000 }).catch(() => {});
  check('再次点击底部入口恢复同一对话并聚焦输入框',
    (await page.locator('[data-test=assistant-drawer]').isVisible())
      && (await page.evaluate(() => document.activeElement?.getAttribute('data-test'))) === 'assistant-input');
  await page.click('[data-test=assistant-drawer-wide]');
  check('Drawer 加宽按钮可切回半屏', (await page.locator('[data-test=assistant-drawer].wide').count()) === 0
    && (await page.locator('[data-test=assistant-drawer]').innerText()).includes('加宽'));

  const resizer = page.locator('[data-test=assistant-drawer-resizer]');
  const dragResizerTo = async (targetClientX) => {
    const box = await resizer.boundingBox();
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(targetClientX, startY, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(100);
  };
  await dragResizerTo(1440 - 380);
  const narrowBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  const narrowOverflow = await page.evaluate(() => {
    const d = document.querySelector('[data-test=assistant-drawer]');
    const body = document.querySelector('.tn-assistant-drawer-body');
    const thread = document.querySelector('[data-test=assistant-thread]');
    return {
      doc: document.documentElement.scrollWidth > window.innerWidth + 1,
      body: body ? body.scrollWidth > body.clientWidth + 1 : false,
      thread: thread ? thread.scrollWidth > thread.clientWidth + 1 : false,
      drawer: d ? d.scrollWidth > d.clientWidth + 1 : false
    };
  });
  check('左边框拖窄至接近 380px 且无内部横向溢出', narrowBox.width >= 378 && narrowBox.width <= 410
    && !narrowOverflow.doc && !narrowOverflow.body && !narrowOverflow.thread && !narrowOverflow.drawer,
  JSON.stringify({ narrowBox, narrowOverflow }));

  await dragResizerTo(1440 - 920);
  const wideDragBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  const wideOverflow = await page.evaluate(() => {
    const body = document.querySelector('.tn-assistant-drawer-body');
    return body ? body.scrollWidth > body.clientWidth + 1 : false;
  });
  check('左边框拖宽至 > 850px 且布局自适应无溢出', wideDragBox.width > 850 && wideDragBox.width <= 1280 && !wideOverflow,
    JSON.stringify({ wideDragBox, wideOverflow }));

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=nav-assistant]', { timeout: 15000 });
  await page.click('[data-test=nav-assistant]');
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-input]', { state: 'visible', timeout: 15000 });
  const reloadedBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  check('刷新页面后保留拖拽记忆宽度', reloadedBox.width > 850, JSON.stringify(reloadedBox));

  await resizer.dblclick();
  await page.waitForTimeout(100);
  const resetBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  check('双击手柄恢复默认半屏宽', resetBox.width >= 600 && resetBox.width <= 760
    && (await page.locator('[data-test=assistant-drawer].wide').count()) === 0, JSON.stringify(resetBox));

  await dragResizerTo(1440 - 920);
  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.waitForTimeout(150);
  const clampedBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  check('窗口缩小时抽屉宽度自动 clamp', clampedBox.width <= 880, JSON.stringify(clampedBox));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileDrawerBox = await page.locator('[data-test=assistant-drawer]').boundingBox();
  check('移动端 390px 隐藏拖拽手柄并保持满宽', (await resizer.isHidden()) && mobileDrawerBox.width <= 391 && mobileDrawerBox.width >= 388,
    JSON.stringify({ mobileDrawerBox }));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForTimeout(150);
  await resizer.dblclick();
  await page.click('[data-test=assistant-drawer-close]');

  const draftStart = await server.request('/api/v1/resumes/rewrite/drafts', {
    method: 'POST', cookie, body: { resume_id: resumeBody.json.data.id, application_id: app1.id, requirements: '全局任务条测试' }
  });
  check('全局任务测试草稿创建成功', draftStart.status === 201, draftStart.text);
  let taskDraft = draftStart.json.data;
  const taskDeadline = Date.now() + 15000;
  while (Date.now() < taskDeadline) {
    const poll = await server.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(taskDraft.id)}`, { cookie });
    taskDraft = poll.json?.data || taskDraft;
    if (Number(taskDraft.progress_percent) >= 100) break;
    await page.waitForTimeout(150);
  }
  const db = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  try {
    db.prepare("UPDATE resume_rewrite_drafts SET progress_percent=40, progress_label='测试恢复中', updated_at=? WHERE id=?").run(new Date().toISOString(), taskDraft.id);
  } finally { db.close(); }
  await page.waitForSelector('[data-test=task-tray]', { timeout: 10000 });
  check('切换页面后全局任务胶囊恢复运行中的改写', (await page.locator('[data-test=task-tray]').innerText()).includes('正在改写简历'));
  await page.click('[data-test=task-tray-minimize]');
  check('任务胶囊可最小化并展开', (await page.locator('[data-test=task-tray-expand]').count()) === 1);
  await page.click('[data-test=task-tray-expand]');
  const db2 = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  try {
    db2.prepare("UPDATE resume_rewrite_drafts SET progress_percent=100, progress_label='生成完成！', updated_at=? WHERE id=?").run(new Date().toISOString(), taskDraft.id);
  } finally { db2.close(); }
  await page.waitForSelector('[data-test=task-toast]', { timeout: 12000 });
  check('后台任务完成后弹出可点击的全局通知', (await page.locator('[data-test=task-toast]').innerText()).includes('简历改写已完成'));

  await page.goto(`${server.base}/?panel=assistant&onboarding=profile`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-test=assistant-drawer] [data-test=assistant-input]', { timeout: 15000 });
  const profileDeepLink = await page.locator('[data-test=assistant-drawer]').innerText();
  check('onboarding=profile 深链同样只开单一半屏抽屉且无卡死加载文案',
    (await page.locator('[data-test=assistant-view]').count()) === 1
      && (await page.textContent('[data-test=page-title]')).trim() === '投递台账'
      && !profileDeepLink.includes('正在打开 AI 助手')
      && (await page.locator('[data-test=assistant-input]').isVisible())
      && !(await page.url()).includes('panel=assistant'));

  console.log(JSON.stringify({ passed: checks.length, failed: 0, report: path.join(OUT, 'agent-e2e-report.json') }));
  fs.writeFileSync(path.join(OUT, 'agent-e2e-report.json'), JSON.stringify({ checks, app1: app1.id, app2: app2.id, viewed: viewed.id, resume: resumeBody.json.data.id, generated_at: new Date().toISOString() }, null, 2));
} catch (error) {
  console.error(error?.stack || error);
  fs.writeFileSync(path.join(OUT, 'agent-e2e-failure.json'), JSON.stringify({ checks, error: String(error?.stack || error) }, null, 2));
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await server?.stop().catch(() => {});
}
