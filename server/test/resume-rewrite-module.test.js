import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestServer } from './helpers.js';
import {
  buildRewriteBlocks, computeAtsCoverage, evaluateBodyRewriteQuality,
  extractHardFabricatedMetrics, filterAllowedSummary, isShallowReorder,
  normalizeResumeBlocks, origCoverageRatio, resolveJdFitProfile,
  resolveMatchTier, sanitizeFabricatedKpis, scoreStarStructure
} from '../src/modules/career-ai/rewrite-workbench.js';
import { generateResumeDocx, verifySingleA4Docx } from '../src/modules/career-ai/docx-exporter.js';
import { extractResumeText, isCollapsedPdfText, needsVisionOcr, scoreResumeTextStructure } from '../src/modules/career-ai/resume-parser.js';
import { canonicalToTemplateBlocks, structureResumeWithLlm } from '../src/modules/career-ai/resume-structurer.js';
import { hasResumeDescriptionChange } from '../../web/assets/js/views/resume-diff.js';

describe('v1.1.1 resume library rewrite workbench', () => {
  let server;
  let cookie;
  let peerCookie;
  let resume;
  let app;
  before(async () => {
    server = await startTestServer({ name: 'resume-rewrite', env: { AGENT_FAKE_MODE: 'true', AGENT_API_URL: '', AGENT_API_KEY: '', AI_API_URL: '', AI_API_KEY: '' } });
    cookie = (await server.login('demo@tounar.local')).cookie;
    peerCookie = (await server.login('peer@tounar.local')).cookie;
    resume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        text: '张三\n教育背景\n本科 计算机科学\n项目经历\n使用 Python 做数据分析，完成用户增长项目，指标提升 20%\n技能\nSQL 数据分析',
        filename: '原简历.pdf'
      }
    })).json.data;
    app = (await server.request('/api/v1/applications/manual', {
      method: 'POST', cookie, headers: { 'Idempotency-Key': 'rewrite-module-app' }, body: {
        company_name: '字节跳动', job_title: '数据分析师', has_applied: true, status: 'applied',
        applied_at: '2026-11-01T04:00:00Z', applied_at_precision: 'date',
        jd_summary: '负责数据分析和用户增长，要求 Python SQL 与业务分析能力',
        job_url: 'https://jobs.example.com/rewrite-module'
      }
    })).json.data;
  });
  after(async () => { await server.stop(); });

  async function waitDraft(id) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const response = await server.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`, { cookie });
      if (response.status !== 200) throw new Error(response.text);
      if (response.json.data.status === 'failed') throw new Error(response.json.data.error_message || 'rewrite failed');
      if (Number(response.json.data.progress_percent) >= 100 && response.json.data.blocks.length) return response.json.data;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('draft timeout');
  }

  it('PDF 软换行合并为完整句子，不产生半句残块', () => {
    const blocks = normalizeResumeBlocks('项目经历\n· 归因数\n据异动，总结“发\n情”\n· 第二个项目\n负责 SQL', { format: 'pdf' });
    assert.equal(blocks.some((block) => block.original_text.includes('归因数据异动，总结“发情”')), true);
    assert.equal(blocks.some((block) => /\n/.test(block.original_text)), false);
  });

  it('生成 9 步结构化草稿，标注待补事实，默认名称保留原简历与岗位', async () => {
    const response = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, requirements: '突出数据分析' }
    });
    assert.equal(response.status, 201, response.text);
    let draft = response.json.data;
    assert.ok(draft.id);
    draft = await waitDraft(draft.id);
    assert.ok(draft.blocks.length >= 4);
    assert.ok(draft.report.needs_user_fact_count >= 1);
    assert.equal(draft.progress_percent, 100);
    assert.equal(draft.progress_label, '未生成有效改写');
    assert.ok(Array.isArray(draft.jd_analysis.hard_requirements));
    assert.ok(Array.isArray(draft.jd_analysis.core_competencies));
    assert.ok(Array.isArray(draft.jd_analysis.plus_items));
    assert.ok(Array.isArray(draft.jd_analysis.other_requirements));
    assert.match(draft.proposed_name, /^原简历_数据分析师$/);
    assert.ok(draft.jd_analysis.core_keywords.length >= 1);
    assert.ok(draft.jd_analysis.target_persona.length > 0);
    const active = await server.request('/api/v1/career-ai/rewrite-drafts/active', { cookie });
    assert.equal(active.status, 200, active.text);
    assert.ok(active.json.data.some((item) => item.id === draft.id && item.progress_percent === 100));
    const patched = await server.request(`/api/v1/resumes/rewrite/drafts/${draft.id}`, {
      method: 'PATCH', cookie, body: { blocks: draft.blocks.map((block) => block.block_id === 'b1' ? { ...block, rewritten_text: '张三（可编辑）' } : block) }
    });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.data.blocks.find((block) => block.block_id === 'b1').rewritten_text, '张三');
    draft.id = patched.json.data.id;
    // keep the draft for confirm in the same flow
    server.__draft = patched.json.data;
  });

  it('锁定章节和经历标题不会接受模型改动，待核实保留原文', () => {
    const built = buildRewriteBlocks('张三\n教育背景\n本科 计算机科学\n项目经历\n示例项目 03/2026\n· 原有项目描述\n荣誉&技能\nSQL', [
      ...['b1', 'b2', 'b3', 'b5', 'b8'].map((block_id) => ({ block_id, alignment_type: 'supported_optimize', rewritten_text: '不允许的修改' })),
      { block_id: 'b6', alignment_type: 'needs_user_fact', rewritten_text: '编造的指标' }
    ], {});
    assert.deepEqual(built.blocks.map((block) => block.editable), [false, false, false, false, false, true, false, false]);
    assert.ok(built.blocks.every((block) => block.rewritten_text === block.original_text));
    assert.equal(built.needs_user_fact.length, 1);
  });

  it('只改实习和项目的描述，保留原有标题、标签、日期和其他段落', () => {
    const lines = ['张三', '联系方式：example@example.test', '教育背景', '第一所学校   09/2026 - 06/2027-28', '信息管理',
      '第二所学校   09/2022 - 06/2026', '会计学', '总GPA:3.7/4.0', '实习经历', '示例公司 05/2025 - 08/2025',
      '产品实习生 | 上海', '【用户分析】', '用户分析：还原完整实习描述。', '项目经历', 'ScholarReview：AI 学术助手',
      '• 核心功能：整理文献、展示引用。', 'SkinLoop AI   07/2026', '核心功能：根据用户输入生成报告。',
      '荣誉&技能', '证书技能：Python', '语言能力：IELTS'];
    const built = buildRewriteBlocks(lines.join('\n'), lines.map((_, i) => ({
      block_id: `b${i + 1}`, alignment_type: 'supported_optimize', rewritten_text: '项目新表述'
    })), {}, { format: 'docx' });
    assert.deepEqual(built.blocks.map((b) => b.original_text), lines.map((line) => line.replace(/ +/g, ' ')));
    assert.deepEqual(built.blocks.filter((b) => b.editable).map((b) => b.block_id), ['b13', 'b16', 'b18']);
    assert.equal(built.blocks[12].rewritten_text, '用户分析：项目新表述');
    assert.equal(built.blocks[15].rewritten_text, '• 核心功能：项目新表述');
    assert.deepEqual(built.blocks.slice(14, 18).map((b) => b.kind), ['entry', 'bullet', 'entry', 'paragraph']);
    assert.ok(built.blocks.filter((b) => !b.editable).every((b) => b.rewritten_text === b.original_text));
  });

  it('替换和删减都算正文有变化，标点和空白不算', () => {
    assert.equal(hasResumeDescriptionChange('整理文献，展示引用。', '整理文献、\n展示引用'), false);
    assert.equal(hasResumeDescriptionChange('使用 Python 完成分析', '使用 SQL 完成分析'), true);
    assert.equal(hasResumeDescriptionChange('完成日报与月报', '完成日报'), true);
  });

  it('确认保存新版本并下载合法 OOXML Word；原简历不变且跨用户不可下载', async () => {
    const draft = server.__draft;
    const editable = draft.blocks.find((block) => block.editable);
    const address = `/api/v1/resumes/rewrite/drafts/${draft.id}`;
    const saved = await server.request(address, { method: 'PATCH', cookie,
      body: { blocks: [{ block_id: editable.block_id, rewritten_text: '很长的项目描述。'.repeat(600) }] } });
    assert.equal(saved.status, 200, saved.text);
    const overflow = await server.request(address + '/confirm', { method: 'POST', cookie,
      headers: { 'Idempotency-Key': 'rewrite-module-overflow' }, body: {} });
    assert.equal(overflow.status, 422, overflow.text);
    assert.match(overflow.text, /RESUME_EXCEEDS_A4_PAGE/);
    const restored = await server.request(address, { method: 'PATCH', cookie,
      body: { blocks: [{ block_id: editable.block_id, rewritten_text: editable.original_text }] } });
    assert.equal(restored.status, 200, restored.text);
    const confirm = await server.request(`/api/v1/resumes/rewrite/drafts/${draft.id}/confirm`, {
      method: 'POST', cookie, headers: { 'Idempotency-Key': 'rewrite-module-confirm' },
      body: { name: '字节数据分析_新版', set_current: false }
    });
    assert.equal(confirm.status, 200, confirm.text);
    const created = confirm.json.data.resume;
    assert.equal(created.parent_resume_id, resume.id);
    assert.equal(created.target_application_id, app.id);
    assert.equal(created.is_current, false);
    assert.ok(created.export_docx_path);
    const original = (await server.request(`/api/v1/resumes/${resume.id}`, { cookie })).json.data;
    assert.ok(original.text.includes('使用 Python'));
    const download = await fetch(`${server.base}/api/v1/resumes/${created.id}/export.docx`, { headers: { Cookie: cookie } });
    const body = Buffer.from(await download.arrayBuffer());
    assert.equal(download.status, 200);
    assert.equal(body.subarray(0, 2).toString('latin1'), 'PK');
    assert.ok(body.includes(Buffer.from('word/document.xml')));
    const peer = await fetch(`${server.base}/api/v1/resumes/${created.id}/export.docx`, { headers: { Cookie: peerCookie } });
    assert.equal(peer.status, 404);
  });

  it('单行 1,635 字与 3 行 1,874 字粘连简历可恢复拆行、完成改写并导出单页 A4 Word', async () => {
    const bulletUnit = '负责跨部门需求调研与数据指标体系搭建，输出周报并推动产品转化率持续提升二十个百分点，';
    const oneLine = `李四 男 13800138000 lisi@example.com 教育背景 北京大学 2022.09 - 2026.06 计算机科学 本科 校园经历 学生会技术部 2023年9月-2024年6月 技术部长 • ${bulletUnit.repeat(12)} • 主导迎新系统重构，使用 Python 与 SQL 完成数据报表自动化，接口耗时降低 40% • ${bulletUnit.repeat(18)} 荣誉&技能 国家奖学金 熟练使用 Python SQL`;
    assert.ok(oneLine.length >= 1400 && oneLine.length <= 1800 && !oneLine.includes('\n'), `len=${oneLine.length}`);
    const threeLine = [
      `王五 女 wangwu@example.com 教育背景 清华大学 2021年9月 - 2025年6月 数据科学`,
      `工作经历 字节跳动 2024.06 - 2025.03 数据分析专员 • ${bulletUnit.repeat(38)} • 使用 SQL 构建用户留存看板，协助业务团队完成精细化运营`,
      `专业技能 Python SQL Tableau 英语 CET-6`
    ].join('\n');
    assert.ok(threeLine.length >= 1600 && threeLine.split('\n').length === 3, `len=${threeLine.length}`);

    for (const [label, content] of [['one-line', oneLine], ['three-line', threeLine]]) {
      const created = await server.request('/api/v1/resumes/text', {
        method: 'POST', cookie, body: { text: content, filename: `${label}.pdf` }
      });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.data.layout_meta?.format, 'text');

      const started = await server.request('/api/v1/resumes/rewrite/drafts', {
        method: 'POST', cookie, body: { resume_id: created.json.data.id, application_id: app.id }
      });
      assert.equal(started.status, 201, started.text);
      const draft = await waitDraft(started.json.data.id);
      assert.ok(draft.blocks.some((b) => b.kind === 'entry'), `${label} should detect entry`);
      assert.ok(draft.blocks.some((b) => b.editable), `${label} should have editable blocks`);

      if (label === 'one-line') {
        const confirm = await server.request(`/api/v1/resumes/rewrite/drafts/${draft.id}/confirm`, {
          method: 'POST', cookie, headers: { 'Idempotency-Key': `confirm-${label}` },
          body: { name: '单行恢复_新版', set_current: false }
        });
        assert.equal(confirm.status, 200, confirm.text);
        const dl = await fetch(`${server.base}${confirm.json.data.download_url}`, { headers: { Cookie: cookie } });
        const buf = Buffer.from(await dl.arrayBuffer());
        assert.equal(dl.status, 200);
        assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
        assert.ok(buf.includes(Buffer.from('Times New Roman')));
      }
    }
  });

  it('兼容双语章节、行首日期、紧贴日期与中文年月并保持 Word 模板结构', () => {
    const sample = [
      '赵六',
      '01 教育背景 / Education',
      '复旦大学 2022年9月 - 2026年6月',
      '经济学',
      '实习经历 Internship',
      '2024.06 - 2024.09  腾讯  运营实习生',
      '• 负责活动策划，提升转化率 18%',
      '项目经历 (Projects)',
      '校园助手2025.03-2025.06',
      '• 使用 Python 分析日志数据',
      '实践经历',
      '公益项目 2024年3月至今',
      '• 统筹线上招募与宣传物料落地'
    ].join('\n');
    const built = buildRewriteBlocks(sample, [], {});
    const headings = built.blocks.filter((b) => b.kind === 'heading').map((b) => b.section);
    assert.deepEqual(headings, ['教育背景', '实习经历', '项目经历', '实践经历']);
    const entries = built.blocks.filter((b) => b.kind === 'entry').map((b) => b.original_text);
    assert.deepEqual(entries, [
      '复旦大学 2022年9月 - 2026年6月',
      '2024.06 - 2024.09 腾讯 运营实习生',
      '校园助手2025.03-2025.06',
      '公益项目 2024年3月至今'
    ]);
    assert.equal(built.blocks.filter((b) => b.editable).length, 3);
    const docx = generateResumeDocx(sample, { title: '模板测试', blocks: built.blocks });
    assert.equal(docx.subarray(0, 2).toString('latin1'), 'PK');
    const docXml = execFileSync('python3', ['-c', 'import io,sys,zipfile;print(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read("word/document.xml").decode())'], { input: docx, encoding: 'utf8' });
    assert.ok(docXml.includes('2022年9月 - 2026年6月'));
    assert.ok(docXml.includes('2024年3月至今'));
    assert.ok(docXml.includes('<w:tab/>'));
  });

  it('resume-parser 对粘连 PDF 文本识别与结构评分择优；真正无边界文本给出准确提示', async () => {
    const collapsed = '张三 '.repeat(75) + '教育背景 清华大学 实习经历 某公司 项目经历 示例项目';
    assert.equal(isCollapsedPdfText(collapsed), true);
    const structured = '张三\n教育背景\n清华大学 2022.09 - 2026.06\n实习经历\n示例公司 05/2025 - 08/2025\n• 负责数据分析\n项目经历\n增长项目 03/2026\n• 完成迭代';
    assert.equal(isCollapsedPdfText(structured), false);
    assert.ok(scoreResumeTextStructure(structured) > scoreResumeTextStructure(collapsed));

    const brokenText = '教育背景'.padEnd(260, '甲');
    const brokenResume = await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: { text: brokenText, filename: 'broken.pdf' }
    });
    assert.equal(brokenResume.status, 201, brokenResume.text);
    const failed = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: brokenResume.json.data.id, application_id: app.id }
    });
    assert.equal(failed.status, 422, failed.text);
    assert.equal(failed.json.error.code, 'RESUME_LAYOUT_UNAVAILABLE');
    assert.match(failed.json.error.message, /未能从这份简历中识别出清晰的段落与经历边界/);
    assert.match(failed.json.error.message, /修正文本/);

    const txtParsed = await extractResumeText({ filename: 'test.txt', buffer: Buffer.from(structured, 'utf8') });
    assert.equal(txtParsed.format, 'text');
    assert.ok(txtParsed.text.includes('教育背景'));

    // Verify DOCX table cell multi-paragraph extraction keeps separate lines
    const tableDocx = execFileSync('python3', ['-c', `
import io, sys, zipfile
buf = io.BytesIO()
doc = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:tbl><w:tr><w:tc>
<w:p><w:r><w:t>教育背景</w:t></w:r></w:p>
<w:p><w:r><w:t>北京大学</w:t><w:tab/><w:t>2022.09 - 2026.06</w:t></w:r></w:p>
</w:tc></w:tr></w:tbl>
<w:p><w:r><w:t>实习经历</w:t><w:br/><w:t>示例公司 05/2025 - 08/2025</w:t></w:r></w:p>
</w:body></w:document>'''
with zipfile.ZipFile(buf, 'w') as z:
    z.writestr('word/document.xml', doc)
sys.stdout.buffer.write(buf.getvalue())
`]);
    const docxParsed = await extractResumeText({ filename: 'table.docx', buffer: tableDocx });
    assert.equal(docxParsed.format, 'docx');
    assert.deepEqual(docxParsed.text.split('\n'), ['教育背景', '北京大学\t2022.09 - 2026.06', '实习经历', '示例公司 05/2025 - 08/2025']);

    // Verify PDF fallback chooses multi-line pdftotext output when pypdf returns collapsed 1-line text
    const collapsedPdf = Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj
4 0 obj << /Length 295 >> stream
BT /F1 10 Tf 36 780 Td (${'Summary '.repeat(26)}Education Tsinghua 2022.09-2026.06) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000241 00000 n 
0000000588 00000 n 
trailer << /Size 6 /Root 1 0 R >>
startxref
656
%%EOF`, 'latin1');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tounar-pdftotext-test-'));
    const prevBin = process.env.RESUME_PDFTOTEXT_BIN;
    try {
      const fakeBin = path.join(tmpDir, 'pdftotext');
      fs.writeFileSync(fakeBin, `#!/bin/sh
cat >/dev/null
printf '张三\\n教育背景\\n清华大学 2022.09 - 2026.06\\n实习经历\\n示例公司 05/2025 - 08/2025\\n• 负责数据分析与用户增长指标体系搭建，输出日报与周报\\n项目经历\\n增长项目 03/2026\\n• 使用 Python 完成数据清洗与自动化报表开发，效率提升 35%%\\n'
`, { mode: 0o755 });
      process.env.RESUME_PDFTOTEXT_BIN = fakeBin;
      const pdfParsed = await extractResumeText({ filename: 'collapsed.pdf', buffer: collapsedPdf });
      assert.equal(pdfParsed.format, 'pdf');
      assert.ok(pdfParsed.text.split('\n').length >= 8);
      assert.ok(pdfParsed.text.includes('• 负责数据分析与用户增长指标体系搭建'));
    } finally {
      if (prevBin === undefined) delete process.env.RESUME_PDFTOTEXT_BIN;
      else process.env.RESUME_PDFTOTEXT_BIN = prevBin;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('乱序双栏简历经语义结构化与槽位映射归位，带照片导出无边框双列表格通过单页 A4 校验', async () => {
    const disordered = [
      '2026.09-2027.08',
      '教育背景',
      '北京大学 硕士 计算机科学 2022.09 - 2026.06',
      'GPA: 3.9/4.0',
      '个人技能',
      'Python / SQL / PyTorch',
      '工作经历',
      '字节跳动',
      '算法工程师 | 北京',
      '• 跨国运营和卡点对齐：使用 PyTorch 优化多语言推荐链路并对齐上线卡点',
      '• 指标监控：搭建日常数据看板与实验复盘流程',
      '2025.01-2025.08',
      '腾讯科技',
      '• 模型调研：完成召回模型离线评测',
      '基本信息',
      '王小明',
      '电话：13800138000 | 邮箱：xiaoming@example.com',
      '求职意向：算法工程师'
    ].join('\n');

    assert.equal(needsVisionOcr(disordered), true);
    assert.equal(needsVisionOcr('王小明\n电话：13800138000 | 邮箱：xiaoming@example.com\n教育背景\n北京大学 2022.09 - 2026.06\n工作经历\n字节跳动 2024.06 - 2025.03\n• 负责模型优化与指标分析'), false);

    const prevFake = process.env.AGENT_FAKE_MODE;
    process.env.AGENT_FAKE_MODE = 'true';
    let canonical;
    try {
      canonical = await structureResumeWithLlm(disordered, { format: 'pdf', links: [] });
    } finally {
      if (prevFake === undefined) delete process.env.AGENT_FAKE_MODE;
      else process.env.AGENT_FAKE_MODE = prevFake;
    }
    assert.ok(canonical);
    assert.equal(canonical.basics.name, '王小明');
    assert.equal(canonical.basics.phone, '13800138000');
    assert.equal(canonical.basics.email, 'xiaoming@example.com');
    assert.equal(canonical.education.length, 1);
    assert.equal(canonical.education[0].school, '北京大学');
    assert.equal(canonical.experience_sections[0].entries.length, 2);
    assert.equal(canonical.experience_sections[0].entries[0].organization, '字节跳动');
    assert.equal(canonical.experience_sections[0].entries[0].period, '2026.09-2027.08');
    assert.equal(canonical.experience_sections[0].entries[1].organization, '腾讯科技');
    assert.equal(canonical.experience_sections[0].entries[1].period, '2025.01-2025.08');

    const blocks = canonicalToTemplateBlocks(canonical);
    assert.equal(blocks[0].kind, 'name');
    assert.equal(blocks[0].original_text, '王小明');
    assert.equal(blocks.some((b) => b.kind === 'entry' && /^(?:2026\.09-2027\.08|2025\.01-2025\.08)$/.test(b.original_text)), false);

    // 1x1 valid PNG photo
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const docx = generateResumeDocx(disordered, {
      title: '乱序双栏与照片防压字',
      blocks,
      photo: { mime: 'image/png', base64: pngBase64 }
    });
    const docXml = execFileSync('python3', ['-c', 'import io,sys,zipfile;print(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read("word/document.xml").decode())'], { input: docx, encoding: 'utf8' });
    assert.ok(docXml.includes('<w:tbl>'), 'photo header should use borderless 2-col table');
    assert.ok(docXml.includes('<wp:inline'), 'photo inside table cell should use wp:inline');
    assert.ok(docXml.includes('w:w="1400"'), 'right photo column width 1400 dxa');
    verifySingleA4Docx(docx);

    // Image resume OCR: mocked visionFetch succeeds; missing OCR config returns 422 RESUME_OCR_UNAVAILABLE
    const pngBuffer = Buffer.from(pngBase64, 'base64');
    const prevVisionUrl = process.env.JD_VISION_API_URL;
    const prevVisionKey = process.env.JD_VISION_API_KEY;
    try {
      process.env.JD_VISION_API_URL = 'https://openrouter.ai/api/v1';
      process.env.JD_VISION_API_KEY = 'vision-test-key';
      const imgParsed = await extractResumeText({
        filename: 'resume-photo.png',
        mime: 'image/png',
        buffer: pngBuffer,
        visionFetch: async () => ({
          ok: true,
          json: async () => ({ choices: [{ message: { content: '王小明\n教育背景\n北京大学 计算机科学\n工作经历\n字节跳动 2025.01 - 2025.08\n• 负责推荐算法优化' } }] })
        })
      });
      assert.equal(imgParsed.format, 'image');
      assert.ok(imgParsed.text.includes('王小明'));

      delete process.env.JD_VISION_API_URL;
      delete process.env.JD_VISION_API_KEY;
      await assert.rejects(
        () => extractResumeText({ filename: 'resume-photo.png', mime: 'image/png', buffer: pngBuffer }),
        (err) => err?.code === 'RESUME_OCR_UNAVAILABLE' && err?.status === 422
      );
    } finally {
      if (prevVisionUrl === undefined) delete process.env.JD_VISION_API_URL;
      else process.env.JD_VISION_API_URL = prevVisionUrl;
      if (prevVisionKey === undefined) delete process.env.JD_VISION_API_KEY;
      else process.env.JD_VISION_API_KEY = prevVisionKey;
    }
  });

  it('反换语序质量门禁识别伪改写；支持小标题优化、STAR 术语重构与人工编辑保留', async () => {
    assert.equal(
      isShallowReorder('负责跨团队沟通并推动项目按时交付完成', '推动项目按时交付完成并负责跨团队沟通', ['数据分析']),
      true
    );
    assert.equal(
      isShallowReorder('负责跨国运营和卡点对齐', '主导跨区域协同与本地化合规落地，搭建业务指标拆解与标准化交付闭环', ['本地化', '合规落地']),
      false
    );

    const built = buildRewriteBlocks([
      '王小明',
      '实习经历',
      '字节跳动 2025.01 - 2025.06',
      '• 跨国运营和卡点对齐：负责多国家业务沟通和推进上线'
    ].join('\n'), [
      {
        block_id: 'b4',
        alignment_type: 'supported_optimize',
        rewritten_label: '跨区域协同与本地化合规落地',
        rewritten_text: '围绕海外业务本地化要求，主导跨区域团队协同拆解上线卡点并建立标准化合规交付闭环。',
        matched_jd_keywords: ['本地化', '合规落地'],
        reason: '使用 STAR 法则并对齐目标岗位术语',
        body_only: true
      }
    ], {});
    const b4 = built.blocks.find((b) => b.block_id === 'b4');
    assert.equal(b4.rewritten_text, '• 跨区域协同与本地化合规落地：围绕海外业务本地化要求，主导跨区域团队协同拆解上线卡点并建立标准化合规交付闭环。');
    assert.equal(b4.rewritten_label, '跨区域协同与本地化合规落地');
    assert.deepEqual(b4.matched_jd_keywords, ['本地化', '合规落地']);

    // Multi-bullet resume end-to-end draft + PATCH editing both label and body + DOCX export
    const richResume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        filename: '丰富简历.pdf',
        text: [
          '王小明',
          '电话：13800138000 | 邮箱：xm@example.com',
          '教育背景',
          '北京大学 计算机科学 2022.09 - 2026.06',
          '实习经历',
          '字节跳动 2025.01 - 2025.06',
          '• 负责报表：使用 SQL 整理日常业务指标并输出周报。',
          '• 需求沟通：跟进产品团队与研发对齐需求排期。',
          '• 增长实验：协助完成 A/B 测试配置与结果整理。',
          '荣誉&技能',
          'Python SQL'
        ].join('\n')
      }
    })).json.data;
    const started = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: richResume.id, application_id: app.id, intensity: 'deep' }
    });
    assert.equal(started.status, 201);
    const draft = await waitDraft(started.json.data.id);
    const firstEditable = draft.blocks.find((b) => b.editable && b.kind !== 'summary');
    assert.ok(firstEditable.rewritten_label.length > 0);
    assert.ok(Array.isArray(firstEditable.matched_jd_keywords) && firstEditable.matched_jd_keywords.length > 0);

    const edited = await server.request(`/api/v1/resumes/rewrite/drafts/${draft.id}`, {
      method: 'PATCH',
      cookie,
      body: {
        blocks: [{
          block_id: firstEditable.block_id,
          rewritten_label: '人工微调小标题',
          description_text: '人工微调后的完整正文表述。'
        }]
      }
    });
    assert.equal(edited.status, 200, edited.text);
    const editedBlock = edited.json.data.blocks.find((b) => b.block_id === firstEditable.block_id);
    assert.equal(editedBlock.rewritten_text, '• 人工微调小标题：人工微调后的完整正文表述。');

    const confirmed = await server.request(`/api/v1/resumes/rewrite/drafts/${draft.id}/confirm`, {
      method: 'POST',
      cookie,
      headers: { 'Idempotency-Key': 'rewrite-label-confirm' },
      body: { name: '字节_人工微调版', set_current: false }
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    const dl = await fetch(`${server.base}${confirmed.json.data.download_url}`, { headers: { Cookie: cookie } });
    const docxBuf = Buffer.from(await dl.arrayBuffer());
    const xmlStr = execFileSync('python3', ['-c', 'import io,sys,zipfile;print(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read("word/document.xml").decode())'], { input: docxBuf, encoding: 'utf8' });
    assert.ok(xmlStr.includes('人工微调小标题'));
    assert.ok(xmlStr.includes('人工微调后的完整正文表述'));
  });

  it('改写历史全量分页/删除、简历列表联表字段及简历重命名与修正原文清缓存', async () => {
    const historyAll = await server.request('/api/v1/resumes/rewrite/drafts?limit=10&status=all', { cookie });
    assert.equal(historyAll.status, 200, historyAll.text);
    assert.ok(Array.isArray(historyAll.json.data) && historyAll.json.data.length >= 2);
    const confirmedItem = historyAll.json.data.find((d) => d.status === 'confirmed');
    assert.ok(confirmedItem?.application?.company_name);
    assert.ok(confirmedItem?.source_resume?.filename);
    assert.ok(confirmedItem?.download_url?.includes('/export.docx'));

    // Create a disposable draft, then delete it via DELETE
    const disposable = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id }
    });
    assert.equal(disposable.status, 201);
    const dispDraft = await waitDraft(disposable.json.data.id);
    const peerDel = await server.request(`/api/v1/resumes/rewrite/drafts/${dispDraft.id}`, { method: 'DELETE', cookie: peerCookie });
    assert.equal(peerDel.status, 404);
    const delRes = await server.request(`/api/v1/resumes/rewrite/drafts/${dispDraft.id}`, { method: 'DELETE', cookie });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.data.deleted, true);

    // List resumes enriches target_application, parent_resume_filename, rewrite_draft_id
    const resumesList = await server.request('/api/v1/resumes?limit=20', { cookie });
    assert.equal(resumesList.status, 200, resumesList.text);
    const rewrittenItem = resumesList.json.data.find((r) => r.id === confirmedItem.result_resume_id);
    assert.ok(rewrittenItem);
    assert.equal(rewrittenItem.target_application?.company_name, '字节跳动');
    assert.equal(rewrittenItem.target_application?.job_title, '数据分析师');
    assert.ok(rewrittenItem.parent_resume_filename);
    assert.equal(rewrittenItem.rewrite_draft_id, confirmedItem.id);

    // PATCH /api/v1/resumes/:id rename + validation + cross-user isolation
    const renamed = await server.request(`/api/v1/resumes/${rewrittenItem.id}`, {
      method: 'PATCH', cookie, body: { filename: '字节数据分析_终稿重命名' }
    });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.data.filename, '字节数据分析_终稿重命名');
    assert.equal(renamed.json.data.target_application?.company_name, '字节跳动');

    const emptyRename = await server.request(`/api/v1/resumes/${rewrittenItem.id}`, {
      method: 'PATCH', cookie, body: { filename: '   ' }
    });
    assert.equal(emptyRename.status, 400);
    const peerRename = await server.request(`/api/v1/resumes/${rewrittenItem.id}`, {
      method: 'PATCH', cookie: peerCookie, body: { filename: '越权修改' }
    });
    assert.equal(peerRename.status, 404);

    // Correcting text clears structured_json cache
    const updatedText = await server.request(`/api/v1/resumes/${resume.id}/text`, {
      method: 'PUT', cookie, body: { text: '张三\n教育背景\n本科 计算机科学\n项目经历\n使用 Python 做数据分析并完成复盘，指标提升 25%' }
    });
    assert.equal(updatedText.status, 200);
    assert.equal(updatedText.json.data.structured_resume, null);
  });

  it('computeAtsCoverage / resolveMatchTier 与低重合度跨领域桥接 + 定向摘要 + 技能重排', async () => {
    assert.equal(resolveMatchTier(70), 'high');
    assert.equal(resolveMatchTier(50), 'medium');
    assert.equal(resolveMatchTier(20), 'low');

    const cov = computeAtsCoverage([
      { block_id: 'b1', kind: 'bullet', rewritten_text: '使用 Python 与 SQL 完成数据分析' },
      { block_id: 'b2', kind: 'bullet', rewritten_text: '负责跨团队沟通' }
    ], ['Python', 'SQL', '本地化运营', 'A/B测试']);
    assert.equal(cov.total, 4);
    assert.equal(cov.percent, 50);
    assert.deepEqual(cov.matched, ['Python', 'SQL']);
    assert.deepEqual(cov.missing, ['本地化运营', 'A/B测试']);
    assert.deepEqual(cov.placements.Python, ['b1']);

    // Low-overlap resume (accounting) vs game/localization JD (< 35%)
    const crossResume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        filename: '财务跨界简历.txt',
        text: [
          '林七',
          '电话：13900139000 | 邮箱：linqi@example.com',
          '教育背景',
          '上海财经大学 会计学 本科 2022.09 - 2026.06',
          '实习经历',
          '华信会计师事务所 2025.01 - 2025.06',
          '• 凭证核对：整理财务报表凭证并完成月度对账。',
          '• 流程协同：协助项目组与客户沟通单据核验进度。',
          '荣誉&技能',
          '初级会计职称',
          '熟悉 Excel 与内容审核沟通'
        ].join('\n')
      }
    })).json.data;

    const crossAppRes = await server.request('/api/v1/applications/manual', {
      method: 'POST', cookie, headers: { 'Idempotency-Key': 'cross-domain-app' }, body: {
        company_name: '米哈游', job_title: '海外本地化运营专员', has_applied: true, status: 'applied',
        applied_at: '2026-11-05T04:00:00Z', applied_at_precision: 'date',
        jd_summary: '负责海外本地化运营、海外推广活动策划、社区运营与内容审核，具备跨团队沟通与项目推进能力。',
        jd_text: '岗位职责：负责海外本地化运营、海外推广活动策划、社区运营与内容审核，具备跨团队沟通与项目推进能力。',
        job_url: 'https://jobs.example.com/cross-domain'
      }
    });
    assert.equal(crossAppRes.status, 201, crossAppRes.text);
    const crossApp = crossAppRes.json.data;

    const started = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: crossResume.id, application_id: crossApp.id, intensity: 'deep' }
    });
    assert.equal(started.status, 201, started.text);
    const draft = await waitDraft(started.json.data.id);
    assert.equal(draft.report.match_tier, 'low');
    assert.ok(draft.report.ats_before.percent < 35);
    assert.ok(draft.report.ats_after.percent > draft.report.ats_before.percent);
    assert.ok(Array.isArray(draft.report.transfer_bridges) && draft.report.transfer_bridges.length >= 1);
    assert.ok(draft.report.summary_text && draft.report.summary_text.length >= 20);

    // Summary block inserted after header and before 教育背景
    const summaryIdx = draft.blocks.findIndex((b) => b.kind === 'summary');
    const eduHeadingIdx = draft.blocks.findIndex((b) => b.kind === 'heading' && b.section === '教育背景');
    assert.ok(summaryIdx > 0 && summaryIdx < eduHeadingIdx);
    assert.equal(draft.blocks[summaryIdx].section, '核心优势');
    assert.equal(draft.blocks[summaryIdx].slot, 'targeted_summary');
    assert.equal(draft.blocks[summaryIdx].editable, true);

    // Skills reordered so matching item ('熟悉 Excel 与内容审核沟通') comes before '初级会计职称'
    const skillBlocks = draft.blocks.filter((b) => b.section === '荣誉&技能' && b.kind !== 'heading');
    assert.ok(skillBlocks[0].original_text.includes('内容审核'));

    // Low-overlap experience bullets are substantively rewritten
    assert.ok(draft.report.optimized_count >= 2);
  });

  it('evaluateBodyRewriteQuality 精准拦截只改小标题、换语序、AI套话与编造数字，放行原简历真实数字', () => {
    // 1. Only label changed, body unchanged
    const labelOnly = evaluateBodyRewriteQuality({
      originalBody: '负责日常运营沟通和表格整理',
      rewrittenBody: '负责日常运营沟通和表格整理',
      assignedKeywords: ['本地化运营'],
      jdKeywords: ['本地化运营']
    });
    assert.equal(labelOnly.ok, false);

    // 2. Slight rephrase (Jaccard >= 0.65) without landing assigned keyword in body
    const missingKw = evaluateBodyRewriteQuality({
      originalBody: '负责多国家业务沟通和推进上线工作，整理周报与会议纪要。',
      rewrittenBody: '推进多国家业务沟通与上线工作负责，整理周报和会议纪要。',
      assignedKeywords: ['本地化运营', '合规落地'],
      jdKeywords: ['本地化运营', '合规落地']
    });
    assert.equal(missingKw.ok, false);

    // 3. AI Slop (>= 2 slop phrases)
    const slop = evaluateBodyRewriteQuality({
      originalBody: '负责活动执行和结果复盘',
      rewrittenBody: '通过本地化运营深度赋能核心场景，打造抓手并形成完整闭环，推动活动顺利落地。',
      assignedKeywords: ['本地化运营'],
      jdKeywords: ['本地化运营']
    });
    assert.equal(slop.ok, false);
    assert.ok(slop.slopHits.length >= 2);

    // 4. Fabricated metric rejected
    const fabricated = evaluateBodyRewriteQuality({
      originalBody: '负责活动策划与用户调研',
      rewrittenBody: '主导本地化运营活动策划，推动海外用户增长 68%，服务 300家 合作伙伴。',
      assignedKeywords: ['本地化运营'],
      jdKeywords: ['本地化运营'],
      allowedFactText: '原简历只有基础活动策划描述'
    });
    assert.equal(fabricated.ok, false);
    assert.ok(fabricated.fabricatedMetrics.includes('68%'));
    assert.ok(fabricated.fabricatedMetrics.includes('300家'));

    // 5. Real metric from original resume allowed!
    const validWithSource = evaluateBodyRewriteQuality({
      originalBody: '负责活动策划与用户调研',
      rewrittenBody: '围绕本地化运营目标拆解活动策略，累计触达 5万 用户并推动转化提升 18%。',
      assignedKeywords: ['本地化运营'],
      jdKeywords: ['本地化运营'],
      allowedFactText: '原简历真实经历：校园活动触达 5万 名用户，转化率提升 18%。'
    });
    assert.equal(validWithSource.ok, true, JSON.stringify(validWithSource.reasons));
  });

  it('summary_enabled 切换、定向摘要编辑与单页 A4 Word 导出', async () => {
    const summaryResume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        filename: '定向摘要测试简历.txt',
        text: [
          '周八',
          '电话：13700137000 | 邮箱：zhouba@example.com',
          '教育背景',
          '复旦大学 新闻学 本科 2022.09 - 2026.06',
          '实习经历',
          '新媒体工作室 2025.03 - 2025.08',
          '• 内容运营：负责公众号推文撰写与日常选题策划，单篇活动复盘阅读量达 8万。',
          '• 读者互动：收集评论区反馈并整理活动名单。'
        ].join('\n')
      }
    })).json.data;

    const draft1Start = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: {
        resume_id: summaryResume.id,
        application_id: app.id,
        include_summary: true
      }
    });
    assert.equal(draft1Start.status, 201, draft1Start.text);
    const draft1 = await waitDraft(draft1Start.json.data.id);
    assert.ok(draft1.report.summary_text && draft1.report.summary_text.length >= 20);

    // Toggle summary_enabled false -> true -> confirm DOCX export
    const toggledOff = await server.request(`/api/v1/resumes/rewrite/drafts/${draft1.id}`, {
      method: 'PATCH', cookie, body: { summary_enabled: false }
    });
    assert.equal(toggledOff.status, 200);
    assert.equal(toggledOff.json.data.summary_enabled, false);

    const toggledOn = await server.request(`/api/v1/resumes/rewrite/drafts/${draft1.id}`, {
      method: 'PATCH', cookie, body: { summary_enabled: true, summary_text: '复合背景候选人，擅长数据分析与内容增长落地，具备 8万 量级项目复盘经验。' }
    });
    assert.equal(toggledOn.status, 200);
    assert.equal(toggledOn.json.data.summary_enabled, true);
    assert.ok(toggledOn.json.data.blocks.find((b) => b.kind === 'summary').rewritten_text.includes('8万'));

    const confirmed = await server.request(`/api/v1/resumes/rewrite/drafts/${draft1.id}/confirm`, {
      method: 'POST', cookie, headers: { 'Idempotency-Key': 'confirm-with-summary' },
      body: { name: '带摘要单页A4版', set_current: false }
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    const dl = await fetch(`${server.base}${confirmed.json.data.download_url}`, { headers: { Cookie: cookie } });
    const docxBuf = Buffer.from(await dl.arrayBuffer());
    const xmlStr = execFileSync('python3', ['-c', 'import io,sys,zipfile;print(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read("word/document.xml").decode())'], { input: docxBuf, encoding: 'utf8' });
    assert.ok(xmlStr.includes('核心优势'));
    assert.ok(xmlStr.includes('复合背景候选人'));
    verifySingleA4Docx(docxBuf);
  });

  it('resolveJdFitProfile 四档路由、双指标防空改门禁、同义单位/流程计数放行与硬KPI定点剥离', () => {
    // 1. Profile routing & legacy intensity compatibility
    assert.equal(resolveJdFitProfile(undefined, 'deep').level, 70);
    assert.equal(resolveJdFitProfile(undefined, 'deep').id, 'deep_star');
    assert.equal(resolveJdFitProfile(undefined, 'light').level, 30);
    assert.equal(resolveJdFitProfile(undefined, 'light').id, 'polish');
    assert.equal(resolveJdFitProfile(10).level, 20);
    assert.equal(resolveJdFitProfile(39).id, 'polish');
    assert.equal(resolveJdFitProfile(40).id, 'balanced');
    assert.equal(resolveJdFitProfile(59).id, 'balanced');
    assert.equal(resolveJdFitProfile(70).id, 'deep_star');
    assert.equal(resolveJdFitProfile(85).id, 'aggressive_jd');
    assert.equal(resolveJdFitProfile(99).level, 90);

    // 2. Pseudo-rewrite stuffing 1 JD keyword while retaining ~97% original surface text is rejected at 70%
    const orig = '负责跨国业务日常沟通与项目排期跟进，定期整理运营报表并同步给内部各业务方团队。';
    const stuffed = '负责跨国业务日常沟通与数据分析排期跟进，定期整理运营报表并同步给内部各业务方团队。';
    assert.equal(isShallowReorder(orig, stuffed, ['数据分析']), true);
    const stuffedEval = evaluateBodyRewriteQuality({
      originalBody: orig,
      rewrittenBody: stuffed,
      assignedKeywords: ['数据分析'],
      jdKeywords: ['数据分析', '用户增长'],
      jdFitLevel: 70
    });
    assert.equal(stuffedEval.ok, false);
    assert.ok(stuffedEval.origRetention > 0.5);

    // 3. Original copy + appended tail sentence is caught by origRetention
    const appended = `${orig}围绕数据分析需求搭建指标体系并推动项目复盘落地沉淀可复用SOP。`;
    assert.ok(origCoverageRatio(orig, appended) > 0.8);
    const appendedEval = evaluateBodyRewriteQuality({
      originalBody: orig,
      rewrittenBody: appended,
      assignedKeywords: ['数据分析', '指标体系'],
      jdKeywords: ['数据分析', '指标体系', '项目复盘'],
      jdFitLevel: 70
    });
    assert.equal(appendedEval.ok, false);
    assert.ok(appendedEval.reasons.some((r) => r.includes('原文表层保留率')));

    // 4. Synonym units & harmless process counts are allowed
    const synonymOrig = '组织5名同学每双周复盘活动推进情况，对接内部需求方完成交付。';
    const synonymNext = '围绕本地化运营与合规落地目标，统筹5人小组每2周开展3个环节复盘并沉淀1套SOP，实现2端协同按期交付。';
    const synonymMetrics = extractHardFabricatedMetrics(synonymNext, synonymOrig);
    assert.deepEqual(synonymMetrics, []);
    const synonymEval = evaluateBodyRewriteQuality({
      originalBody: synonymOrig,
      rewrittenBody: synonymNext,
      assignedKeywords: ['本地化运营', '合规落地'],
      jdKeywords: ['本地化运营', '合规落地'],
      allowedFactText: synonymOrig,
      jdFitLevel: 70
    });
    assert.equal(synonymEval.ok, true, JSON.stringify(synonymEval.reasons));
    assert.equal(scoreStarStructure(synonymNext).score, 3);

    // 5. Hard KPI fabrication detected & sanitized cleanly without rolling back or inserting placeholders
    const withFakeKpi = '面向跨境业务上线卡点，重构本地化运营流程并建立合规核验节点，推动准时率提升45%、海外用户增长20%，拉新10万并服务300家合作伙伴。';
    const fakeDetected = extractHardFabricatedMetrics(withFakeKpi, '原简历：负责跨境业务上线跟进。');
    assert.ok(fakeDetected.includes('45%'));
    assert.ok(fakeDetected.includes('20%'));
    assert.ok(fakeDetected.includes('10万'));
    assert.ok(fakeDetected.includes('300家'));
    const sanitized = sanitizeFabricatedKpis(withFakeKpi, fakeDetected);
    assert.deepEqual(extractHardFabricatedMetrics(sanitized, '原简历：负责跨境业务上线跟进。'), []);
    assert.equal(/\[待补|【待补/.test(sanitized), false);
    assert.ok(sanitized.includes('本地化运营流程'));
    assert.ok(sanitized.includes('准时率明显改善'));

    // 6. filterAllowedSummary keeps harmless counts like "2 段跨国实习经验"
    const summaryKeep = filterAllowedSummary('具备 2 段跨国实习经验，擅长用户增长与数据分析落地。', '简历包含两家公司实习经历');
    assert.equal(summaryKeep, '具备 2 段跨国实习经验，擅长用户增长与数据分析落地。');
  });

  it('不同 jd_fit_level (30/70/85) 全链路生成区分度草稿，且 rewritten_skills 持久化不丢失', async () => {
    const richResume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        filename: '多档位测试简历.txt',
        text: [
          '陈九',
          '电话：13600136000 | 邮箱：chenjiu@example.com',
          '教育背景',
          '浙江大学 计算机科学 本科 2022.09 - 2026.06',
          '实习经历',
          '字节跳动 2025.01 - 2025.06',
          '• 指标梳理：使用 SQL 梳理业务指标并输出日常报表。',
          '• 活动复盘：协助团队开展用户增长实验与效果总结。',
          '荣誉&技能',
          'Python / SQL 数据处理与分析'
        ].join('\n')
      }
    })).json.data;

    const drafts = {};
    for (const level of [30, 70, 85]) {
      const started = await server.request('/api/v1/resumes/rewrite/drafts', {
        method: 'POST', cookie, body: { resume_id: richResume.id, application_id: app.id, jd_fit_level: level }
      });
      assert.equal(started.status, 201, started.text);
      drafts[level] = await waitDraft(started.json.data.id);
      assert.equal(drafts[level].report.jd_fit_level, level);
    }

    assert.equal(drafts[30].report.jd_fit_tier.id, 'polish');
    assert.equal(drafts[70].report.jd_fit_tier.id, 'deep_star');
    assert.equal(drafts[85].report.jd_fit_tier.id, 'aggressive_jd');

    const body30 = drafts[30].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    const body70 = drafts[70].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    const body85 = drafts[85].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    assert.notEqual(body30, body70);
    assert.notEqual(body70, body85);

    // deep_star (70) & aggressive_jd (85) persist rewritten_skills across GET and PATCH
    const skill70 = drafts[70].blocks.find((b) => b.section === '荣誉&技能' && b.kind !== 'heading');
    assert.ok(skill70 && skill70.rewritten_text !== skill70.original_text);
    const reloaded70 = (await server.request(`/api/v1/resumes/rewrite/drafts/${drafts[70].id}`, { cookie })).json.data;
    const reloadedSkill70 = reloaded70.blocks.find((b) => b.block_id === skill70.block_id);
    assert.equal(reloadedSkill70.rewritten_text, skill70.rewritten_text);

    const patched70 = (await server.request(`/api/v1/resumes/rewrite/drafts/${drafts[70].id}`, {
      method: 'PATCH', cookie, body: { proposed_name: '陈九_70档测试' }
    })).json.data;
    assert.equal(patched70.blocks.find((b) => b.block_id === skill70.block_id).rewritten_text, skill70.rewritten_text);
  });
});
