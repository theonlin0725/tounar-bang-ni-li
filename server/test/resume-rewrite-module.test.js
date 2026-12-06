import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startTestServer } from './helpers.js';
import {
  buildRewriteBlocks, chunkArray, clearJdAnalysisCache, computeAtsCoverage, evaluateBodyRewriteQuality,
  extractHardFabricatedMetrics, filterAllowedSummary, isShallowReorder,
  normalizeFactCard, normalizeResumeBlocks, normalizeValidLabel, origCoverageRatio, resolveJdFitProfile,
  resolveMatchTier, sanitizeFabricatedKpis, scoreStarStructure, stripSpecificMetricTokens,
  FIRST_PERSON_ESSAY_RE, SECTION_LABEL_DENY_RE, TRAILING_KEYWORD_DUMP_RE
} from '../src/modules/career-ai/rewrite-workbench.js';
import { config } from '../src/config.js';
import { buildReasoningPayload, chatAgent } from '../src/modules/agent/llm.js';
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

  it('normalizeFactCard 自动精简照抄原句/超长事实卡，保留真实数字并剔除未证实数字与工具', () => {
    const original = '负责海外产品商业化活动运营，通过用户调研与数据分析定位营收下滑30%的核心原因，推动策略调整并补救20%营收，使用SQL与Excel完成复盘。';
    const copied = normalizeFactCard({
      scenario_abstract: original,
      action_skeleton: original,
      verified_numbers: ['营收下滑30%', '补救20%营收', '增长88%'],
      verified_tools: ['SQL', 'Tableau']
    }, original, resolveJdFitProfile(90));
    assert.ok(copied.scenario_abstract.length <= 22, copied.scenario_abstract);
    assert.ok(copied.action_skeleton.length <= 35, copied.action_skeleton);
    assert.ok(origCoverageRatio(original, `${copied.scenario_abstract}${copied.action_skeleton}`) <= 0.58,
      JSON.stringify(copied));
    assert.ok(copied.verified_numbers.some((item) => item.includes('30%')), JSON.stringify(copied.verified_numbers));
    assert.ok(copied.verified_numbers.some((item) => item.includes('20%')), JSON.stringify(copied.verified_numbers));
    assert.equal(copied.verified_numbers.some((item) => item.includes('88%')), false);
    assert.deepEqual(copied.verified_tools, ['SQL']);

    const clean = normalizeFactCard({
      scenario_abstract: '海外商业化策略异常波动',
      action_skeleton: '调研消费阻力、推进策略调整与触达优化、核对活动结果',
      verified_numbers: ['营收下滑30%'],
      verified_tools: ['SQL']
    }, original, resolveJdFitProfile(70));
    assert.equal(clean.scenario_abstract, '海外商业化策略异常波动');
    assert.equal(clean.action_skeleton, '调研消费阻力、推进策略调整与触达优化、核对活动结果');
    assert.ok(clean.verified_numbers.includes('营收下滑30%'));
  });

  it('终审兜底只精准剔除伪造指标 token，保留同一句中的合法真实数字', () => {
    const original = '活动配置准确率保持在 98%';
    const rewritten = '活动配置准确率保持在 98%，伪造增长 115%，并服务 300家 客户';
    const fabricated = extractHardFabricatedMetrics(rewritten, original);
    assert.deepEqual(fabricated.sort(), ['115%', '300家'].sort());
    const stripped = stripSpecificMetricTokens(rewritten, fabricated);
    assert.ok(stripped.includes('98%'), stripped);
    assert.equal(stripped.includes('115%'), false);
    assert.equal(stripped.includes('300家'), false);
    assert.equal(/\[待补|【待补/.test(stripped), false);
  });

  it('normalizeValidLabel 拦截板块名、剥离「实习经历｜业务短语」；质量门禁拦截第一人称作文腔', () => {
    assert.equal(normalizeValidLabel('实习经历'), '');
    assert.equal(normalizeValidLabel('项目经历'), '');
    assert.equal(normalizeValidLabel('工作经历'), '');
    assert.equal(SECTION_LABEL_DENY_RE.test('实习经历'), true);
    assert.equal(SECTION_LABEL_DENY_RE.test('多区域活动配置质检'), false);
    assert.equal(normalizeValidLabel('实习经历｜用户反馈归纳'), '用户反馈归纳');
    assert.equal(normalizeValidLabel('项目经历/数据分析与复盘'), '数据分析与复盘');
    assert.equal(normalizeValidLabel('用户反馈归纳与转化优化'), '用户反馈归纳与转化优化');

    const essay = evaluateBodyRewriteQuality({
      originalBody: '负责梳理用户反馈并推动知识库迭代，付费转化率提升12%。',
      rewrittenBody: '因此我的目标是提升用户体验，我负责梳理用户反馈，行动上推动知识库迭代，结果上实现付费转化率提升12%。',
      assignedKeywords: ['用户反馈归纳', '付费转化率'],
      jdKeywords: ['用户反馈归纳', '付费转化率'],
      allowedFactText: '负责梳理用户反馈并推动知识库迭代，付费转化率提升12%。',
      jdFitLevel: 70
    });
    assert.equal(essay.ok, false);
    assert.ok(essay.reasons.some((reason) => reason.includes('第一人称')), JSON.stringify(essay.reasons));
    assert.equal(FIRST_PERSON_ESSAY_RE.test('因此我的目标是提升用户体验'), true);
  });

  it('normalizeFactCard 在 deep_star/aggressive_jd 按 0.34/0.22 收紧拷贝与长度上限', () => {
    const original = '负责东南亚与欧美渠道的付费活动配置与上线核对，跟踪充值、礼包、折扣和限时活动数据，按周检查价格与展示位，单月活动配置准确率保持在 98% 以上，付费转化率提升 12%。';
    const raw = {
      scenario_abstract: original,
      action_skeleton: original,
      verified_numbers: ['配置准确率98%以上', '付费转化率提升12%', '营收下滑30%'],
      verified_tools: ['SQL', 'Tableau']
    };
    const deep = normalizeFactCard(raw, original, resolveJdFitProfile(70));
    assert.ok(deep.scenario_abstract.length <= 18, JSON.stringify(deep));
    assert.ok(deep.action_skeleton.length <= 28, JSON.stringify(deep));
    assert.ok(origCoverageRatio(original, `${deep.scenario_abstract}${deep.action_skeleton}`) <= 0.34, JSON.stringify(deep));
    assert.ok(deep.verified_numbers.some((item) => item.includes('98%')), JSON.stringify(deep.verified_numbers));
    assert.ok(deep.verified_numbers.includes('付费转化率提升12%'), JSON.stringify(deep.verified_numbers));

    const shortenCard = normalizeFactCard({
      scenario_abstract: '多团队协同上线排期',
      action_skeleton: '建立排期检查与风险同步机制',
      verified_numbers: ['耗时缩短3天', '配置准确率保持在98%以上'],
      verified_tools: []
    }, '建立排期检查机制，耗时缩短3天，配置准确率保持在98%以上。', resolveJdFitProfile(70));
    assert.ok(shortenCard.verified_numbers.includes('耗时缩短3天'), JSON.stringify(shortenCard.verified_numbers));
    assert.ok(shortenCard.verified_numbers.includes('配置准确率98%以上'), JSON.stringify(shortenCard.verified_numbers));

    const clauseTrimCard = normalizeFactCard({
      scenario_abstract: '活动配置上线核验与巡检',
      action_skeleton: '建立配置核验清单，执行周期巡检复盘，推动跨团队闭环',
      verified_numbers: [],
      verified_tools: []
    }, '活动配置上线核验，建立配置核验清单、执行周期巡检复盘并推动跨团队闭环。', resolveJdFitProfile(70));
    assert.equal(clauseTrimCard.action_skeleton.endsWith('线前'), false, JSON.stringify(clauseTrimCard));

    const aggressive = normalizeFactCard(raw, original, resolveJdFitProfile(90));
    assert.ok(aggressive.scenario_abstract.length <= 16, JSON.stringify(aggressive));
    assert.ok(aggressive.action_skeleton.length <= 24, JSON.stringify(aggressive));
    assert.ok(origCoverageRatio(original, `${aggressive.scenario_abstract}${aggressive.action_skeleton}`) <= 0.22, JSON.stringify(aggressive));
    assert.ok(aggressive.verified_numbers.length <= 2, JSON.stringify(aggressive.verified_numbers));
    assert.ok(aggressive.verified_numbers.some((item) => item.includes('98%')), JSON.stringify(aggressive.verified_numbers));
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
    assert.equal(resolveJdFitProfile(30).blindMode, false);
    assert.equal(resolveJdFitProfile(50).blindMode, false);
    assert.equal(resolveJdFitProfile(70).blindMode, true);
    assert.equal(resolveJdFitProfile(90).blindMode, true);
    assert.equal(resolveJdFitProfile(70).maxOrigRetention, 0.40);
    assert.equal(resolveJdFitProfile(90).maxOrigRetention, 0.30);
    assert.equal(resolveJdFitProfile(70).maxJaccard, 0.35);
    assert.equal(resolveJdFitProfile(90).maxJaccard, 0.24);
    assert.equal(resolveJdFitProfile(70).temperature, 0.65);
    assert.equal(resolveJdFitProfile(90).temperature, 0.78);
    assert.equal(resolveJdFitProfile(30).maxTokensStage3, 8192);
    assert.equal(resolveJdFitProfile(50).maxTokensStage2, 12288);
    assert.equal(resolveJdFitProfile(90).maxTokensRetry, 8192);
    for (const lvl of [30, 50, 70, 90]) {
      const p = resolveJdFitProfile(lvl);
      assert.equal(p.reasoningEffort, 'none');
      assert.equal(p.stage2Reasoning, 'none');
      assert.equal(p.stage3Reasoning, 'none');
      assert.equal(p.retryReasoning, 'none');
    }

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

  it('evaluateBodyRewriteQuality 区分硬伤 hardReasons 与软擦边 softReasons', () => {
    // 1. Soft-only: 1/2 keywords hit and STAR 2/3 at 70% (missing R only, low retention)
    const softOnly = evaluateBodyRewriteQuality({
      originalBody: '负责东南亚与欧美渠道的付费活动配置与上线核对工作，定期输出价格检查表。',
      rewrittenBody: '面向多区域版本上线痛点，通过数据分析方法推进策略核对与巡检流程。',
      assignedKeywords: ['数据分析', '用户增长'],
      jdKeywords: ['数据分析', '用户增长'],
      jdFitLevel: 70,
      rewrittenLabel: '多区域策略核对'
    });
    assert.equal(softOnly.ok, false);
    assert.equal(softOnly.hardReasons.length, 0, JSON.stringify(softOnly));
    assert.ok(softOnly.softReasons.length >= 1, JSON.stringify(softOnly));
    assert.deepEqual(softOnly.reasons, [...softOnly.hardReasons, ...softOnly.softReasons]);

    // 2. Hard reason: 0 keywords hit or invalid section-name label or severe over-retention
    const hardZeroKw = evaluateBodyRewriteQuality({
      originalBody: '负责东南亚与欧美渠道的付费活动配置与上线核对工作，定期输出价格检查表。',
      rewrittenBody: '面向多区域版本上线痛点，通过标准化方法推进策略核对与巡检流程并沉淀规范。',
      assignedKeywords: ['数据分析', '用户增长'],
      jdKeywords: ['数据分析', '用户增长'],
      jdFitLevel: 70,
      rewrittenLabel: '实习经历'
    });
    assert.equal(hardZeroKw.ok, false);
    assert.ok(hardZeroKw.hardReasons.some((r) => r.includes('0 个目标 JD 关键词')), JSON.stringify(hardZeroKw.hardReasons));
    assert.ok(hardZeroKw.hardReasons.some((r) => r.includes('盲写小标题')), JSON.stringify(hardZeroKw.hardReasons));

    // 3. Hard reason: trailing keyword dump ("，涉及xxx、yyy。")
    const trailingDumpText = '面向多区域活动配置痛点，建立上线巡检规范并形成闭环机制，涉及用户反馈归纳、数据分析与跨团队推进。';
    assert.equal(TRAILING_KEYWORD_DUMP_RE.test(trailingDumpText), true);
    const trailingDump = evaluateBodyRewriteQuality({
      originalBody: '负责东南亚与欧美渠道的付费活动配置与上线核对工作，定期输出价格检查表。',
      rewrittenBody: trailingDumpText,
      assignedKeywords: ['数据分析', '用户反馈归纳'],
      jdKeywords: ['数据分析', '用户反馈归纳'],
      jdFitLevel: 70,
      rewrittenLabel: '活动配置巡检'
    });
    assert.equal(trailingDump.ok, false);
    assert.ok(trailingDump.hardReasons.some((r) => r.includes('生硬罗列关键词')), JSON.stringify(trailingDump.hardReasons));
  });

  it('不同 jd_fit_level (30/50/70/90) 全链路梯度单调递减、rewrite_metrics 落库且 rewritten_skills 不丢失', async () => {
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
    for (const level of [30, 50, 70, 90]) {
      const started = await server.request('/api/v1/resumes/rewrite/drafts', {
        method: 'POST', cookie, body: { resume_id: richResume.id, application_id: app.id, jd_fit_level: level }
      });
      assert.equal(started.status, 201, started.text);
      drafts[level] = await waitDraft(started.json.data.id);
      assert.equal(drafts[level].report.jd_fit_level, level);
      assert.ok(drafts[level].report.rewrite_metrics, `rewrite_metrics missing at ${level}`);
      assert.ok(Array.isArray(drafts[level].report.rewrite_metrics.per_block));
      assert.equal(drafts[level].report.rewrite_metrics.retry_failed_batches, 0);
    }

    assert.equal(drafts[30].report.jd_fit_tier.id, 'polish');
    assert.equal(drafts[50].report.jd_fit_tier.id, 'balanced');
    assert.equal(drafts[70].report.jd_fit_tier.id, 'deep_star');
    assert.equal(drafts[90].report.jd_fit_tier.id, 'aggressive_jd');
    assert.equal(drafts[30].report.rewrite_metrics.blind_mode, false);
    assert.equal(drafts[50].report.rewrite_metrics.blind_mode, false);
    assert.equal(drafts[70].report.rewrite_metrics.blind_mode, true);
    assert.equal(drafts[90].report.rewrite_metrics.blind_mode, true);

    const retention = [30, 50, 70, 90].map((level) => drafts[level].report.rewrite_metrics.avg_orig_retention);
    assert.ok(retention[0] > retention[1], JSON.stringify(retention));
    assert.ok(retention[1] > retention[2], JSON.stringify(retention));
    assert.ok(retention[2] > retention[3], JSON.stringify(retention));
    assert.ok(retention[0] >= 0.55, JSON.stringify(retention));
    assert.ok(retention[3] <= 0.35, JSON.stringify(retention));

    const body30 = drafts[30].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    const body70 = drafts[70].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    const body90 = drafts[90].blocks.find((b) => b.editable && b.kind !== 'summary').rewritten_text;
    assert.notEqual(body30, body70);
    assert.notEqual(body70, body90);

    // deep_star (70) & aggressive_jd (90) persist rewritten_skills across GET and PATCH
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

describe('v1.2 agent gateway token budget and OpenRouter attribution', () => {
  let mock;
  let originals;
  let mode = 'success';
  const calls = [];
  before(async () => {
    originals = {
      agentApiUrl: config.agentApiUrl,
      agentProvider: config.agentProvider,
      agentApiKey: config.agentApiKey,
      agentModel: config.agentModel,
      agentFallbackModel: config.agentFallbackModel,
      openrouterReasoningEffort: config.openrouterReasoningEffort
    };
    mock = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      calls.push({ headers: req.headers, body });
      res.setHeader('Content-Type', 'application/json');
      if ((mode === 'http400_reasoning' || mode === 'http400_plain_reasoning') && calls.length === 1) {
        res.statusCode = 400;
        if (mode === 'http400_reasoning') {
          res.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning', code: 'invalid_request_error' } }));
        } else {
          res.end(JSON.stringify({ message: 'unknown field reasoning' }));
        }
        return;
      }
      if ((mode === 'truncate' || mode === 'truncate_none') && calls.length <= 2) {
        res.end(JSON.stringify({ choices: [{ message: { content: '', reasoning: 'thinking budget exhausted' }, finish_reason: 'length' }] }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    config.agentApiUrl = `http://127.0.0.1:${mock.address().port}/openrouter/v1/chat/completions`;
    config.agentProvider = 'agent_custom';
    config.agentApiKey = 'test-key';
    config.agentModel = 'test-model';
    config.agentFallbackModel = '';
    config.openrouterReasoningEffort = '';
  });
  after(async () => {
    Object.assign(config, originals);
    await new Promise((resolve) => mock.close(resolve));
  });

  it('AGENT_API_URL fallback 自 openrouter 时自动附加 HTTP-Referer 与 X-Title', async () => {
    calls.length = 0;
    mode = 'success';
    const result = await chatAgent({ messages: [{ role: 'user', content: 'hello' }], maxTokens: 8192 });
    assert.equal(result.content, 'ok');
    assert.equal(calls[0].headers['http-referer'], config.appBaseUrl || 'https://bangnili.app.workbuddy.host');
    assert.equal(calls[0].headers['x-title'], 'Tounar BangNiLi');
  });

  it('思考截断先翻倍 token 至 16384，第 2 次截断才降级 reasoningEffort=low；none 不降级', async () => {
    calls.length = 0;
    mode = 'truncate';
    const result = await chatAgent({
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 3000,
      reasoningEffort: 'medium'
    });
    assert.equal(result.content, 'ok');
    assert.equal(calls.length, 3);
    assert.equal(calls[0].body.max_tokens, 3000);
    assert.equal(calls[1].body.max_tokens, 8192);
    assert.equal(calls[1].body.reasoning.effort, 'medium');
    assert.equal(calls[2].body.max_tokens, 16384);
    assert.equal(calls[2].body.reasoning.effort, 'low');

    calls.length = 0;
    mode = 'truncate_none';
    const noneResult = await chatAgent({
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 3000,
      reasoningEffort: 'none'
    });
    assert.equal(noneResult.content, 'ok');
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].body.reasoning, { enabled: false });
    assert.deepEqual(calls[2].body.reasoning, { enabled: false });
  });

  it('reasoningEffort=none/off 发送 reasoning.enabled=false，遇 HTTP 400 自动剥离并重试成功', async () => {
    assert.deepEqual(buildReasoningPayload('none'), { reasoning: { enabled: false } });
    assert.deepEqual(buildReasoningPayload('off'), { reasoning: { enabled: false } });
    assert.deepEqual(buildReasoningPayload('low'), { reasoning: { effort: 'low' } });
    assert.deepEqual(buildReasoningPayload(''), {});

    calls.length = 0;
    mode = 'http400_reasoning';
    const res1 = await chatAgent({
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 4096,
      responseFormat: { type: 'json_object' },
      reasoningEffort: 'none'
    });
    assert.equal(res1.content, 'ok');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.reasoning, { enabled: false });
    assert.equal(calls[1].body.reasoning, undefined);

    calls.length = 0;
    mode = 'http400_plain_reasoning';
    const res2 = await chatAgent({
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 4096,
      reasoningEffort: 'low'
    });
    assert.equal(res2.content, 'ok');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.reasoning, { effort: 'low' });
    assert.equal(calls[1].body.reasoning, undefined);
  });
});

describe('v1.2 blind Stage-3 isolation and Stage-4 chunked retry', () => {
  let mock;
  let server;
  let cookie;
  let resume;
  let app;
  let fakeKpiBlockId = '';
  const captures = [];
  const originalBodies = new Map();

  let structurerEnabled = false;
  let stage3Mode = 'copy';
  let stage4Mode = 'round1_pass';
  let stageDelayGate = null;
  const stage4FailedOnceKeys = new Set();

  function captureKind(systemText) {
    if (systemText.includes('简历语义结构化解析引擎')) return 'structurer';
    if (systemText.includes('一次性完成「JD 深度解构」与「全篇改写施工图」')) return 'merged_stage12';
    if (systemText.includes('JD 深度结构化分析助手')) return 'stage1';
    if (systemText.includes('简历总设计师')) return 'stage2';
    if (systemText.includes('资深中文简历精修专家')) return 'stage3';
    if (systemText.includes('简历正文修复专家')) return 'stage4';
    return 'other';
  }

  function mockAnswer(body, payload) {
    const systemText = (payload.messages || []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const kind = captureKind(systemText);
    const userMessage = [...(payload.messages || [])].reverse().find((m) => m.role === 'user');
    let user = {};
    try { user = JSON.parse(userMessage?.content || '{}'); } catch { user = {}; }
    captures.push({ kind, system: systemText, payload: user, temperature: body.temperature, maxTokens: body.max_tokens });
    if (kind === 'structurer') {
      if (!structurerEnabled) return {};
      return {
        schema_version: 1,
        basics: { name: '王五', phone: '13500135000', email: 'wangwu@example.com', birth_or_age: '', location: '', target_role: '', availability: '', extra: [] },
        education: [{ school: '浙江大学', major: '计算机科学', degree: '本科', period: '2022.09 - 2026.06', highlights: [] }],
        experience_sections: [{
          title: '实习经历',
          entries: [{
            organization: '字节跳动',
            role: '产品运营实习生',
            location: '',
            period: '2025.01 - 2025.06',
            bullets: [
              { label: '负责报表', text: '使用 SQL 整理日常业务指标并输出周报，数据准确率保持在 98%。' },
              { label: '需求沟通', text: '跟进产品团队与研发对齐需求排期。' },
              { label: '增长实验', text: '协助完成 A/B 测试配置与结果整理。' },
              { label: '项目复盘', text: '整理活动数据并沉淀复盘结论。' }
            ]
          }]
        }],
        skills_and_honors: { title: '荣誉&技能', items: [] },
        other_sections: []
      };
    }
    if (kind === 'stage1') {
      return {
        jd_analysis: {
          hard_requirements: ['本科及以上学历'],
          core_competencies: ['数据分析', '用户增长'],
          plus_items: ['项目复盘'],
          other_requirements: ['跨团队沟通'],
          keywords: ['数据分析', '用户增长', '项目复盘', 'A/B测试', 'SQL'],
          core_keywords: ['数据分析', '用户增长', '项目复盘', 'A/B测试'],
          hard_skills: ['SQL'],
          tools: ['SQL'],
          role_terminology: ['数据分析', '用户增长', '项目复盘', '漏斗转化'],
          jd_action_pillars: ['策略配置与核对验收', '用户反馈归纳与反馈闭环', '数据整理与效果复盘'],
          transfer_angles: ['将既有运营经历转译为目标岗位的数据分析语言'],
          target_persona: '具备数据分析与用户增长落地能力的产品运营候选人',
          gaps: []
        }
      };
    }
    if (kind === 'stage2' || kind === 'merged_stage12') {
      const editable = Array.isArray(user.editable_blocks) ? user.editable_blocks : [];
      const kws = ['数据分析', '用户增长', '项目复盘', 'A/B测试'];
      const bulletPlans = editable.map((block, index) => {
        originalBodies.set(block.block_id, block.text);
        if (!fakeKpiBlockId) fakeKpiBlockId = block.block_id;
        return {
          block_id: block.block_id,
          assigned_keywords: [...new Set([kws[index % kws.length], kws[(index + 1) % kws.length]])],
          rewrite_angle: '按目标 JD 动作支柱盲写 STAR',
          jd_relevance: 'high',
          // Intentionally over-long + copied from the original sentence to prove
          // normalizeFactCard purifies it before it reaches Stage 3.
          fact_card: {
            scenario_abstract: block.text,
            action_skeleton: block.text,
            verified_numbers: (block.text.match(/\d+(?:\.\d+)?\s*(?:%|天|周|人|次|万)/g) || []),
            verified_tools: block.text.includes('SQL') ? ['SQL', 'Tableau'] : []
          }
        };
      });
      return {
        ...(kind === 'merged_stage12' ? {
          jd_analysis: {
            hard_requirements: ['本科及以上学历'],
            core_competencies: ['数据分析', '用户增长'],
            plus_items: ['项目复盘'],
            other_requirements: ['跨团队沟通'],
            keywords: ['数据分析', '用户增长', '项目复盘', 'A/B测试', 'SQL'],
            core_keywords: ['数据分析', '用户增长', '项目复盘', 'A/B测试'],
            hard_skills: ['SQL'],
            tools: ['SQL'],
            role_terminology: ['数据分析', '用户增长', '项目复盘', '漏斗转化'],
            jd_action_pillars: ['策略配置与核对验收', '用户反馈归纳与反馈闭环', '数据整理与效果复盘'],
            transfer_angles: ['将既有运营经历转译为目标岗位的数据分析语言'],
            target_persona: '具备数据分析与用户增长落地能力的产品运营候选人',
            gaps: []
          }
        } : {}),
        transfer_bridges: [],
        bullet_plans: bulletPlans,
        summary_text: '具备数据分析与用户增长项目经验，擅长跨团队推进与复盘。',
        reordered_skill_block_ids: [],
        rewritten_skills: []
      };
    }
    if (kind === 'stage3') {
      const blocks = Array.isArray(user.blocks) ? user.blocks : [];
      return {
        alignments: blocks.map((block, index) => {
          const kws = Array.isArray(block.assigned_keywords) ? block.assigned_keywords : [];
          if (stage3Mode === 'soft_bypass') {
            // Make all bullets clean STAR 3/3 with low retention, except the first one
            // has only 1 keyword hit (soft reason only, no hard reason).
            const kwText = index === 0 ? (kws[0] || '数据分析') : (kws.join('与') || '数据分析与用户增长');
            const textVal = index === 0
              ? `面向业务协同痛点，围绕${kwText}搭建标准化推进机制，保障版本按期交付。`
              : `面向业务协同痛点，围绕${kwText}拆解关键执行路径，通过跨团队协同推进并沉淀标准复盘规范。`;
            return {
              block_id: block.block_id,
              ...(user.blind_mode === true ? {} : { alignment_type: 'supported_optimize' }),
              rewritten_label: '跨团队协同机制',
              rewritten_text: textVal,
              matched_jd_keywords: index === 0 ? kws.slice(0, 1) : kws,
              reason: '首轮达标输出',
              needs_user_fact: false
            };
          }
          return {
            block_id: block.block_id,
            ...(user.blind_mode === true ? {} : { alignment_type: 'supported_optimize' }),
            rewritten_label: '业务复盘与策略优化',
            // Simulate a copy-biased first pass: echo the original body.
            rewritten_text: originalBodies.get(block.block_id) || block.text || '',
            matched_jd_keywords: block.assigned_keywords || [],
            reason: '首轮输出',
            jd_evidence: '',
            needs_user_fact: false
          };
        }),
        gaps: [],
        risks: []
      };
    }
    if (kind === 'stage4') {
      const blocks = Array.isArray(user.failed_blocks) ? user.failed_blocks : [];
      const round = Number(user.retry_round) || 1;
      if (stage4Mode === 'fail_once_then_items') {
        const batchKey = `${round}:${blocks.map((b) => b.block_id).join(',')}`;
        if (!stage4FailedOnceKeys.has(batchKey)) {
          stage4FailedOnceKeys.add(batchKey);
          return { unexpected_empty: [] };
        }
        return {
          items: blocks.map((block) => {
            const kws = (block.assigned_keywords || []).slice(0, 3);
            const kwText = kws.join('与') || '目标岗位';
            return {
              block_id: block.block_id,
              rewritten_label: '跨团队交付机制',
              rewritten_text: `围绕${kwText}核心目标，拆解关键执行链路并对齐验收口径，联动相关方推进方案按期上线并沉淀标准化交付规范。`,
              matched_jd_keywords: kws,
              reason: '补试成功',
              needs_user_fact: false
            };
          })
        };
      }
      if (stage4Mode === 'round2_selective_and_single_obj') {
        if (round >= 2 && blocks.length === 1) {
          const single = blocks[0];
          const kws = (single.assigned_keywords || []).slice(0, 3);
          const kwText = kws.join('与') || '目标岗位';
          // Deliberately return a single bare object without block_id to test compatibility & backfill.
          return {
            rewritten_label: '跨团队交付机制',
            rewritten_text: `围绕${kwText}核心目标，拆解关键执行链路并对齐验收口径，联动相关方推进方案按期上线并沉淀标准化交付规范。`,
            matched_jd_keywords: kws,
            reason: '第2轮精准压线',
            needs_user_fact: false
          };
        }
        return {
          alignments: blocks.map((block) => {
            const kws = (block.assigned_keywords || []).slice(0, 3);
            const kwText = kws.join('与') || '目标岗位';
            if (round === 1 && block.block_id === fakeKpiBlockId) {
              // Keep 1 residual bullet echoing the original text so Round 2 triggers ONLY for this bullet.
              return {
                block_id: block.block_id,
                rewritten_label: '业务复盘与策略优化',
                rewritten_text: originalBodies.get(block.block_id) || '',
                matched_jd_keywords: kws,
                reason: '仍需二轮压缩',
                needs_user_fact: false
              };
            }
            return {
              block_id: block.block_id,
              ...(user.blind_mode === true ? {} : { alignment_type: 'supported_optimize' }),
              rewritten_label: '跨团队交付机制',
              rewritten_text: `围绕${kwText}核心目标，拆解关键执行链路并对齐验收口径，联动相关方推进方案按期上线并沉淀标准化交付规范。`,
              matched_jd_keywords: kws,
              reason: '首轮达标',
              needs_user_fact: false
            };
          })
        };
      }
      return {
        alignments: blocks.map((block) => {
          const kws = (block.assigned_keywords || []).slice(0, 3);
          const kwText = kws.join('与') || '目标岗位';
          const finalText = `围绕${kwText}核心目标，拆解关键执行链路并对齐验收口径，联动相关方推进方案按期上线，形成可复用的标准化交付机制。`;
          let label = '跨团队交付机制';
          let text = finalText;
          if (block.block_id === fakeKpiBlockId) {
            // Deliberately leave first-person essay tone + a section-name label
            // for the final safety net to clean up.
            label = '实习经历';
            text = `因此我的目标是把${kwText}做好，我负责梳理用户反馈，行动上搭建评测流程，推动准时率提升45%且数据准确率保持98%。`;
          }
          return {
            block_id: block.block_id,
            ...(user.blind_mode === true ? {} : { alignment_type: 'supported_optimize' }),
            rewritten_label: label,
            rewritten_text: text,
            matched_jd_keywords: kws,
            reason: '盲写精修完成',
            needs_user_fact: false
          };
        })
      };
    }
    return {};
  }

  before(async () => {
    mock = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      if (stageDelayGate) {
        const waitGate = stageDelayGate;
        await waitGate();
      }
      const answer = mockAnswer(body, body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        model: body.model || 'mock-model',
        choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10 }
      }));
    });
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    server = await startTestServer({
      name: 'rewrite-blind-llm',
      env: {
        AGENT_FAKE_MODE: 'false',
        AGENT_API_URL: `http://127.0.0.1:${mock.address().port}/v1/chat/completions`,
        AGENT_API_KEY: 'test-key',
        AGENT_MODEL: 'mock-model',
        AGENT_FALLBACK_MODEL: '',
        AI_API_URL: '',
        AI_API_KEY: ''
      }
    });
    cookie = (await server.login('demo@tounar.local')).cookie;
    resume = (await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie, body: {
        filename: '盲写隔离测试简历.txt',
        text: [
          '王五',
          '电话：13500135000 | 邮箱：wangwu@example.com',
          '教育背景',
          '浙江大学 计算机科学 本科 2022.09 - 2026.06',
          '实习经历',
          '字节跳动 2025.01 - 2025.06',
          '产品运营实习生',
          '• 负责报表：使用 SQL 整理日常业务指标并输出周报，数据准确率保持在 98%。',
          '• 需求沟通：跟进产品团队与研发对齐需求排期。',
          '• 增长实验：协助完成 A/B 测试配置与结果整理。',
          '• 项目复盘：整理活动数据并沉淀复盘结论。'
        ].join('\n')
      }
    })).json.data;
    app = (await server.request('/api/v1/applications/manual', {
      method: 'POST', cookie, headers: { 'Idempotency-Key': 'rewrite-blind-llm-app' }, body: {
        company_name: '某 AI 公司', job_title: 'AI 产品运营实习生', has_applied: true, status: 'applied',
        applied_at: '2026-11-08T04:00:00Z', applied_at_precision: 'date',
        jd_summary: '负责 AI 产品数据分析、用户增长、A/B 测试与项目复盘，要求 SQL 与业务分析能力',
        job_url: 'https://jobs.example.com/rewrite-blind-llm'
      }
    })).json.data;
  });
  after(async () => {
    await server.stop({ keepData: false });
    await new Promise((resolve) => mock.close(resolve));
  });

  async function waitDraft(id) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const response = await server.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(id)}`, { cookie });
      if (response.status !== 200) throw new Error(response.text);
      if (response.json.data.status === 'failed') throw new Error(response.json.data.error_message || 'rewrite failed');
      if (Number(response.json.data.progress_percent) >= 100 && response.json.data.blocks.length) return response.json.data;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('draft timeout');
  }

  it('70/90 盲写 Stage3 不收原句与 sibling_bullets；30/50 仍传原句；Stage4 每批≤2 且残留超标触发第 2 轮精准回炉与耗时指标落库', async () => {
    clearJdAnalysisCache();
    structurerEnabled = false;
    stage3Mode = 'copy';
    const drafts = {};
    const captureByLevel = {};
    for (const level of [30, 50, 70, 90]) {
      const start = captures.length;
      const started = await server.request('/api/v1/resumes/rewrite/drafts', {
        method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: level }
      });
      assert.equal(started.status, 201, started.text);
      drafts[level] = await waitDraft(started.json.data.id);
      captureByLevel[level] = captures.slice(start);
      assert.equal(drafts[level].status, 'ready');
      assert.equal(drafts[level].progress_percent, 100);
    }

    // 30% misses JD cache and runs Stage 1; 50%/70%/90% hit jdAnalysisCache and skip Stage 1
    assert.equal(captureByLevel[30].filter((item) => item.kind === 'stage1').length, 1);
    assert.equal(drafts[30].report.rewrite_metrics.jd_cache_hit, false);
    assert.equal(drafts[30].report.rewrite_metrics.merged_stage1_2, false);
    for (const level of [50, 70, 90]) {
      assert.equal(captureByLevel[level].filter((item) => item.kind === 'stage1').length, 0);
      assert.equal(drafts[level].report.rewrite_metrics.jd_cache_hit, true);
    }

    for (const level of [70, 90]) {
      const stage3 = captureByLevel[level].filter((item) => item.kind === 'stage3');
      assert.ok(stage3.length >= 2, `stage3 groups at ${level}`);
      for (const request of stage3) {
        assert.equal(request.payload.blind_mode, true);
        assert.equal(request.payload.entry_context.sibling_bullets, undefined);
        assert.ok(Array.isArray(request.payload.jd_analysis.jd_action_pillars));
        assert.ok(request.payload.jd_analysis.jd_action_pillars.length >= 3);
        for (const block of request.payload.blocks) {
          assert.ok(block.fact_card, 'blind stage3 block must carry fact_card');
          assert.equal(Object.prototype.hasOwnProperty.call(block, 'text'), false);
          assert.equal(Object.prototype.hasOwnProperty.call(block, 'label'), false);
          assert.ok(block.fact_card.scenario_abstract.length <= 22);
          assert.ok(block.fact_card.action_skeleton.length <= 35);
          const cardText = `${block.fact_card.scenario_abstract}${block.fact_card.action_skeleton}`;
          assert.ok(origCoverageRatio(originalBodies.get(block.block_id), cardText) <= 0.58);
        }
      }
    }

    for (const level of [30, 50]) {
      const stage3 = captureByLevel[level].filter((item) => item.kind === 'stage3');
      assert.ok(stage3.length >= 2, `stage3 groups at ${level}`);
      for (const request of stage3) {
        assert.equal(request.payload.blind_mode, false);
        assert.ok(Array.isArray(request.payload.entry_context.sibling_bullets));
        assert.ok(request.payload.entry_context.sibling_bullets.length >= 1);
        assert.ok(request.payload.blocks.every((block) => typeof block.text === 'string' && block.fact_card === undefined));
      }
    }

    const stage4 = captureByLevel[70].filter((item) => item.kind === 'stage4');
    const round1 = stage4.filter((item) => Number(item.payload.retry_round) === 1);
    const round2 = stage4.filter((item) => Number(item.payload.retry_round) === 2);
    assert.ok(round1.length >= 2, '4 failed bullets must be split into >=2 batches');
    assert.equal(round2.length, 1, 'only the 1 residual hard-failing bullet triggers Round 2');
    for (const request of round1) {
      assert.ok(request.payload.failed_blocks.length <= 2);
      assert.ok(request.payload.failed_blocks.every((block) => block.fact_card && block.original_body === undefined));
      assert.equal(request.temperature, 0.5);
    }
    assert.equal(round2[0].payload.failed_blocks.length, 1);
    assert.equal(round2[0].payload.failed_blocks[0].block_id, fakeKpiBlockId);
    assert.ok(round2[0].system.includes('最后一次精修'));
    assert.equal(round2[0].temperature, 0.53);

    const metrics = drafts[70].report.rewrite_metrics;
    assert.equal(metrics.blind_mode, true);
    assert.equal(metrics.retry_rounds, 2);
    assert.equal(metrics.retry_triggered_count, 4);
    assert.equal(metrics.retry_failed_batches, 0);
    assert.equal(metrics.over_retention_count, 0);
    assert.equal(metrics.per_block.length, 4);
    assert.ok(metrics.stage_timings_ms && typeof metrics.stage_timings_ms.total === 'number');
    assert.ok(metrics.stage_timings_ms.stage1_2 >= 0);
    assert.ok(metrics.stage_timings_ms.stage3 >= 0);
    assert.ok(metrics.stage_timings_ms.stage4 >= 0);
    assert.ok(metrics.avg_orig_retention <= 0.40, JSON.stringify(metrics));
    assert.ok(metrics.avg_star_score >= 2.6, JSON.stringify(metrics));
    const changedBlocks = drafts[70].blocks.filter((block) => block.editable && block.kind !== 'summary');
    assert.ok(changedBlocks.every((block) => block.alignment_type === 'supported_optimize'), JSON.stringify(changedBlocks.map((block) => block.alignment_type)));
    assert.ok(changedBlocks.every((block) => String(block.jd_evidence || '').includes('匹配目标岗位关键词：')));
    assert.ok(drafts[70].report.optimized_count > 0);

    // Final safety net removes the unverified 45% KPI without rolling the whole
    // passage back to the original sentence.
    const fakeBlock = drafts[70].blocks.find((block) => block.block_id === fakeKpiBlockId);
    assert.ok(fakeBlock);
    assert.equal(fakeBlock.rewritten_text.includes('45%'), false);
    assert.ok(fakeBlock.rewritten_text.includes('98%'), fakeBlock.rewritten_text);
    assert.equal(FIRST_PERSON_ESSAY_RE.test(fakeBlock.rewritten_text), false, fakeBlock.rewritten_text);
    assert.ok(normalizeValidLabel(fakeBlock.rewritten_label), fakeBlock.rewritten_label);
    assert.equal(SECTION_LABEL_DENY_RE.test(fakeBlock.rewritten_label), false);
    assert.notEqual(fakeBlock.rewritten_text, fakeBlock.original_text);
    assert.deepEqual(extractHardFabricatedMetrics(fakeBlock.rewritten_text, resume.text), []);
  });

  it('命中 structured_json 且 JD 冷缓存时合并 Stage 1+2；全篇达标时软擦边直接放行不回炉', async () => {
    assert.equal(typeof clearJdAnalysisCache, 'function');
    clearJdAnalysisCache();
    structurerEnabled = true;
    stage3Mode = 'soft_bypass';

    // 1. First draft structures and persists structured_json on the resume (Scenario 1)
    const first = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: 'Scenario 1 结构化冷缓存' }
    });
    assert.equal(first.status, 201, first.text);
    const firstDraft = await waitDraft(first.json.data.id);
    assert.equal(firstDraft.report.rewrite_metrics.jd_cache_hit, false);
    assert.equal(firstDraft.report.rewrite_metrics.merged_stage1_2, false);
    assert.equal(firstDraft.report.rewrite_metrics.retry_rounds, 0);

    // 2. Different requirements -> cold JD cache in server process -> Scenario 2 (structured_json is populated)
    const startMerged = captures.length;
    const second = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: 'Scenario 2 合并阶段冷缓存' }
    });
    assert.equal(second.status, 201, second.text);
    const secondDraft = await waitDraft(second.json.data.id);
    const secondCaptures = captures.slice(startMerged);
    assert.equal(secondCaptures.filter((c) => c.kind === 'merged_stage12').length, 1);
    assert.equal(secondCaptures.filter((c) => c.kind === 'stage1').length, 0);
    assert.equal(secondCaptures.filter((c) => c.kind === 'stage2').length, 0);
    assert.equal(secondDraft.report.rewrite_metrics.merged_stage1_2, true);
    assert.equal(secondDraft.report.rewrite_metrics.jd_cache_hit, false);
    assert.equal(secondDraft.report.rewrite_metrics.retry_rounds, 0);

    // 3. Same requirements -> hits JD cache populated by merged Stage 1+2 (Scenario 3)
    const startCached = captures.length;
    const third = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: 'Scenario 2 合并阶段冷缓存' }
    });
    assert.equal(third.status, 201, third.text);
    const thirdDraft = await waitDraft(third.json.data.id);
    const thirdCaptures = captures.slice(startCached);
    assert.equal(thirdCaptures.filter((c) => c.kind === 'stage1').length, 0);
    assert.equal(thirdCaptures.filter((c) => c.kind === 'merged_stage12').length, 0);
    assert.equal(thirdCaptures.filter((c) => c.kind === 'stage2').length, 1);
    assert.equal(thirdDraft.report.rewrite_metrics.jd_cache_hit, true);
    assert.equal(thirdDraft.report.rewrite_metrics.merged_stage1_2, false);
  });

  it('第 2 轮仅针对残留超标条目触发，并兼容单对象与缺 block_id 兜底', async () => {
    structurerEnabled = true;
    stage3Mode = 'copy';
    stage4Mode = 'round2_selective_and_single_obj';

    const start = captures.length;
    const started = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: 'Round 2 精准回炉测试' }
    });
    assert.equal(started.status, 201, started.text);
    const draft = await waitDraft(started.json.data.id);
    const runCaptures = captures.slice(start);
    const stage4 = runCaptures.filter((c) => c.kind === 'stage4');
    const round1 = stage4.filter((c) => Number(c.payload.retry_round) === 1);
    const round2 = stage4.filter((c) => Number(c.payload.retry_round) === 2);
    assert.ok(round1.length >= 2, 'Round 1 handles all 4 copy-biased bullets');
    assert.equal(round2.length, 1, 'Round 2 only triggers 1 batch for the single residual bullet');
    assert.equal(round2[0].payload.failed_blocks.length, 1);
    const r2Block = round2[0].payload.failed_blocks[0];
    assert.equal(r2Block.block_id, fakeKpiBlockId);
    assert.equal(r2Block.previous_rewritten_text, undefined, 'Round 2 retention retry must omit previous_rewritten_text');
    assert.ok(Array.isArray(r2Block.avoid_phrases) && r2Block.avoid_phrases.length > 0 && r2Block.avoid_phrases.length <= 6, JSON.stringify(r2Block));
    assert.ok(r2Block.avoid_phrases.every((p) => p.length >= 2 && p.length <= 4 && !p.includes('98%')), JSON.stringify(r2Block.avoid_phrases));
    assert.equal(round2[0].temperature, 0.53);
    assert.equal(draft.report.rewrite_metrics.retry_rounds, 2);
    assert.equal(draft.report.rewrite_metrics.retry_failed_batches, 0);
    const repaired = draft.blocks.find((b) => b.block_id === fakeKpiBlockId);
    assert.ok(repaired && repaired.rewritten_text.includes('拆解关键执行链路'), JSON.stringify(repaired));
  });

  it('Stage4 单批首次空返回或异常时自动补试一次，并兼容 items 字段恢复 retry_failed_batches=0', async () => {
    structurerEnabled = true;
    stage3Mode = 'copy';
    stage4Mode = 'fail_once_then_items';
    stage4FailedOnceKeys.clear();

    const start = captures.length;
    const started = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST', cookie, body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: 'Stage4 补试恢复测试' }
    });
    assert.equal(started.status, 201, started.text);
    const draft = await waitDraft(started.json.data.id);
    const runCaptures = captures.slice(start);
    const stage4 = runCaptures.filter((c) => c.kind === 'stage4');
    assert.equal(stage4.length, 4, '2 个回炉批次各首次空返回后均补试 1 次，共 4 次调用');
    assert.equal(draft.status, 'ready');
    assert.equal(draft.report.rewrite_metrics.retry_failed_batches, 0);
    assert.equal(draft.report.rewrite_metrics.retry_rounds, 1);
  });

  it('chunkArray 将回炉目标严格限制为每批 ≤ 2 条', () => {
    const chunks = chunkArray([1, 2, 3, 4, 5], 2);
    assert.deepEqual(chunks, [[1, 2], [3, 4], [5]]);
    assert.ok(chunks.every((chunk) => chunk.length <= 2));
  });

  it('进行中的改写草稿 DELETE 后立即从 active 消失且后台流水线中止不复活、不抛未捕获异常', async () => {
    clearJdAnalysisCache();
    structurerEnabled = true;
    stage3Mode = 'soft_bypass';
    stage4Mode = 'round1_pass';

    let releaseStageCall;
    let enteredFirstLlmCall;
    const firstLlmSeen = new Promise((resolve) => { enteredFirstLlmCall = resolve; });
    stageDelayGate = () => new Promise((resolve) => {
      enteredFirstLlmCall();
      releaseStageCall = resolve;
    });

    const startCaptures = captures.length;
    const started = await server.request('/api/v1/resumes/rewrite/drafts', {
      method: 'POST',
      cookie,
      body: { resume_id: resume.id, application_id: app.id, jd_fit_level: 70, requirements: '取消改写中止测试' }
    });
    assert.equal(started.status, 201, started.text);
    const draftId = started.json.data.id;
    assert.ok(draftId);

    await firstLlmSeen;

    const activeBefore = await server.request('/api/v1/career-ai/rewrite-drafts/active', { cookie });
    assert.equal(activeBefore.status, 200);
    assert.ok(activeBefore.json.data.some((item) => item.id === draftId));

    const deleted = await server.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draftId)}`, {
      method: 'DELETE',
      cookie
    });
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.json.data.deleted, true);

    const activeImmediatelyAfter = await server.request('/api/v1/career-ai/rewrite-drafts/active', { cookie });
    assert.equal(activeImmediatelyAfter.status, 200);
    assert.equal(activeImmediatelyAfter.json.data.some((item) => item.id === draftId), false);

    stageDelayGate = null;
    releaseStageCall?.();
    await new Promise((resolve) => setTimeout(resolve, 250));

    const getAfter = await server.request(`/api/v1/resumes/rewrite/drafts/${encodeURIComponent(draftId)}`, { cookie });
    assert.equal(getAfter.status, 404);
    const activeLater = await server.request('/api/v1/career-ai/rewrite-drafts/active', { cookie });
    assert.equal(activeLater.status, 200);
    assert.equal(activeLater.json.data.some((item) => item.id === draftId), false);

    const runCaptures = captures.slice(startCaptures);
    assert.equal(runCaptures.filter((c) => c.kind === 'stage3').length, 0, 'cancelled draft must not advance to stage3');
    assert.equal(runCaptures.filter((c) => c.kind === 'stage4').length, 0, 'cancelled draft must not advance to stage4');
    assert.doesNotMatch(server.log, /UnhandledPromiseRejection|uncaughtException|SQLITE_ERROR/i);
  });
});
