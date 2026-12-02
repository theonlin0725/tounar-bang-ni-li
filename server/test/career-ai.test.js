import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestServer, strongViewEvent } from './helpers.js';

const RESUME = `张明
数据产品实习生
熟悉 SQL、Python 与用户研究。
2026 年在星河科技担任数据产品实习生，负责指标体系和用户研究，推动留存提升。
优势：跨团队沟通与需求分析。`;

const DEGREE_CASES = [
  { name: '英文缩写', resume: 'M.Sc. in Statistics, awarded 2025', jd: 'Bachelor’s degree or higher required',
    quote: 'M.Sc. in Statistics, awarded 2025', modelResult: '满足', expected: '满足' },
  { name: '提取文本断字', resume: '本\n科毕业，已取得学位', jd: '本科及以上学历',
    quote: '本科毕业，已取得学位', modelResult: '满足', expected: '满足' },
  { name: '在读不能算已获得', resume: '硕士在读，尚未取得硕士学位', jd: '必须已经取得硕士学位',
    quote: '硕士在读，尚未取得硕士学位', modelResult: '不满足', expected: '不满足' },
  { name: 'JD 明确接受在读', resume: 'M.Sc. Candidate, currently enrolled', jd: '硕士在读可申请',
    quote: 'M.Sc. Candidate, currently enrolled', modelResult: '满足', expected: '满足' },
  { name: '只有学校和学制', resume: '某大学（深圳），学制 1–2 年', jd: '本科及以上学历',
    quote: '', modelResult: '信息不足', expected: '信息不足' },
  { name: '缺少引文的通过', resume: '某大学，本科毕业', jd: '本科及以上学历',
    quote: '', modelResult: '满足', expected: '信息不足' },
  { name: '无效引文的阻断', resume: '某大学，已取得硕士学位', jd: '硕士及以上学历',
    quote: '尚未取得硕士学位', modelResult: '不满足', expected: '信息不足' },
  { name: '已确认的补充', resume: '某大学，学制 1–2 年', jd: '本科及以上学历',
    quote: '我已取得 Bachelor of Science 学位', correction: true, modelResult: '满足', expected: '满足' },
  { name: '无效 JD 引文', resume: '某大学，本科毕业', jd: '本科及以上学历', jdQuote: '必须持有本科学位证书',
    quote: '本科毕业', modelResult: '满足', expected: '信息不足' }
];

let fake, fakePort, server, cookie, peerCookie, deviceToken, failAnalyze = false;
let appliedAId = null, appliedBId = null, matchAppId = null, matchReportId = null, matchCorrectionId = null;
const calls = [];
before(async () => {
  fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body || '{}');
    const system = payload.messages?.[0]?.content || '';
    const user = payload.messages?.[1]?.content || '';
    calls.push({ url: req.url, authorization: req.headers.authorization, system });
    res.setHeader('Content-Type', 'application/json');
    if (failAnalyze) { res.statusCode = 500; res.end(JSON.stringify({ error: { message: 'fake failure' } })); return; }
    let answer;
    if (system.includes('简历结构化助手')) {
      answer = {
        summary: '数据产品方向实习生，具备 SQL、用户研究和跨团队沟通经验。',
        skills: [{ name: 'SQL', evidence: '熟悉 SQL' }, { name: '用户研究', evidence: '用户研究' }],
        experiences: [{ organization: '星河科技', role: '数据产品实习生', period: '2026', highlights: ['指标体系', '用户研究'], evidence: '2026 年在星河科技担任数据产品实习生' }],
        industries: [{ name: '数据产品', evidence: '数据产品实习生' }],
        strengths: [{ point: '跨团队沟通', evidence: '跨团队沟通与需求分析' }],
        constraints: []
      };
    } else if (system.includes('岗位比较助手')) {
      const input = JSON.parse(user);
      answer = {
        overview: '两个岗位都偏数据产品，第一个与简历更贴近。',
        jobs: input.jobs.map((j) => ({
          application_id: j.application_id, match_level: 'medium',
          strengths: ['SQL 与用户研究可迁移'], gaps: ['缺少行业深度'],
          evidence: [{ resume_evidence: '熟悉 SQL', jd_evidence: '数据分析' }],
          next_step: '补充行业项目案例'
        })),
        differences: ['岗位职责侧重不同'],
        ranking: input.jobs.map((j, i) => ({ application_id: j.application_id, rank: i + 1, reason: '相对匹配' })),
        limitations: ['仅基于现有 JD']
      };
    } else if (system.includes('单岗位求职匹配分析助手')) {
      const input = JSON.parse(user);
      const degreeCase = DEGREE_CASES.find((item) => input.job?.company_name === `学历验收：${item.name}`);
      if (degreeCase) {
        answer = {
          priority: { conclusion: '优先投' },
          hard_gates: [{
            requirement: degreeCase.jd, jd_evidence: degreeCase.jdQuote || degreeCase.jd,
            resume_evidence: degreeCase.quote, result: degreeCase.modelResult, basis: '对照 JD 条款与简历学历原文判断。'
          }],
          dimensions: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (input.job?.company_name === '学历验收：补充纠错误引简历' || input.job?.company_name === '学历验收：仅校名学制误判满足') {
        answer = {
          priority: { conclusion: '优先投' },
          hard_gates: [{
            requirement: '本科及以上学历', jd_evidence: '本科及以上学历',
            resume_evidence: '某大学（深圳），学制 1–2 年', result: '满足', basis: '对照 JD 条款与简历原文判断。'
          }],
          dimensions: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (['验收冲突公司', '软要求公司', '不同许可公司', '不同经验公司', '全部满足公司'].includes(input.job?.company_name)) {
        answer = {
          ability: { conclusion: '部分匹配', summary: '模型声称能力部分匹配，SQL 有基础。', basis: '简历里提到 SQL。' },
          priority: { conclusion: '优先投', summary: '模型声称应立即优先投递。', basis: '模型没有核验硬门槛。' },
          overall_advice: '立即优先投递。',
          hard_gates: input.job.company_name === '全部满足公司' ? [{
            requirement: '本科及以上学历', jd_evidence: '本科及以上学历', resume_evidence: '本科毕业',
            result: '满足', basis: '简历明确写明本科毕业。'
          }] : [],
          dimensions: [
            { key: 'skills', requirement: 'SQL 分析', user_evidence: '熟悉 SQL', conclusion: '部分匹配', strengths: ['SQL 基础可迁移'], gaps: [], evidence: [{ source: 'resume', quote: '熟悉 SQL' }, { source: 'jd', quote: 'SQL' }], next_step: '补充 SQL 项目细节' }
          ],
          limitations: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (input.job?.company_name === '证据混合公司') {
        answer = {
          ability: { conclusion: '部分匹配', summary: 'Tableau 项目增加营收 100 万。', basis: 'SQL 与 Tableau 均可迁移。' },
          priority: { conclusion: '适合投', summary: 'Tableau 项目经验直接匹配。', basis: '100 万营收。' },
          overall_advice: '结合 Tableau 项目立即投递。',
          hard_gates: [],
          dimensions: [
            { key: 'skills', requirement: 'SQL', user_evidence: '精通 Tableau', conclusion: '部分匹配', strengths: ['Tableau 项目增加营收 100 万'], gaps: ['未发现 Tableau 项目'], evidence: [{ source: 'resume', quote: '熟悉 SQL' }, { source: 'jd', quote: 'SQL' }], next_step: '补充 SQL 项目' }
          ],
          limitations: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (input.job?.company_name === '研究门槛公司') {
        answer = {
          ability: { conclusion: '部分匹配', summary: '有部分可迁移技能。', basis: '简历有 SQL。' },
          priority: { conclusion: '适合投', summary: '能力有部分匹配。', basis: '无明显冲突。' },
          overall_advice: '可以继续了解这个岗位。',
          hard_gates: [{ requirement: '计算机视觉或图形学等相关研究方向', jd_evidence: '计算机视觉或图形学等相关研究方向', user_info: '简历专业为市场营销，未呈现该研究方向', resume_evidence: '市场营销', result: '不满足', basis: '未呈现该方向。' }],
          dimensions: [], limitations: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (input.job?.company_name === '无证据阻断公司') {
        answer = {
          ability: { conclusion: '匹配', summary: '模型声称匹配。', basis: '无。' },
          priority: { conclusion: '暂缓', summary: '模型声称暂缓。', basis: '模型声称没有阻断。' },
          overall_advice: '立即优先投递。',
          hard_gates: [{ requirement: '必须持有中国境内有效工作许可', jd_evidence: '必须持有中国境内有效工作许可', user_info: '无', resume_evidence: '', result: '不满足', basis: '无。' }],
          dimensions: [], limitations: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      if (input.job?.company_name === '证据测试公司') {
        answer = {
          ability: { conclusion: '匹配', summary: '模型声称匹配。', basis: '无。' },
          priority: { conclusion: '优先投', summary: '模型声称优先。', basis: '无。' },
          overall_advice: '模型声称优先投。',
          hard_gates: [{ requirement: '五年经验', jd_evidence: 'JD 中不存在的五年经验', user_info: '未知', result: '满足', basis: '无。' }],
          dimensions: [
            { key: 'skills', requirement: 'SQL 与用户研究', user_evidence: '精通 Tableau', conclusion: '匹配', strengths: ['Tableau 项目增加营收 100 万'], gaps: [], evidence: [{ source: 'jd', quote: '熟悉 SQL' }], next_step: '无' }
          ],
          limitations: []
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
        return;
      }
      answer = {
        ability: { conclusion: '部分匹配', summary: 'SQL 与用户研究可迁移，但缺少正式数据产品任职年限。', basis: '简历有数据产品实习和 SQL 证据，岗位要求 3 年以上。' },
        priority: { conclusion: '适合投', summary: '能力有迁移空间，但硬门槛和地点偏好待确认。', basis: '当前是实习背景，尚未确认上海线下办公。' },
        overall_advice: '先确认工作年限门槛和上海线下办公要求，再决定是否投递。',
        hard_gates: [
          { requirement: '本科及以上学历', jd_evidence: '本科及以上学历', user_info: '简历未写学历', resume_evidence: '', result: '信息不足', basis: '简历没有学历信息，不能推断。', blocking: false },
          { requirement: '3 年以上数据产品经验', jd_evidence: '3 年以上数据产品经验', user_info: '当前是数据产品实习经历', resume_evidence: '数据产品实习生', result: '不满足', basis: '实习经历不等同于 3 年以上正式经验。', blocking: true },
          { requirement: '上海线下办公', jd_evidence: '上海线下办公', user_info: '简历未写地点偏好', resume_evidence: '', result: '需要用户确认', basis: '需要本人确认能否在上海线下办公。', blocking: false }
        ],
        dimensions: [
          { key: 'hard_gate', requirement: '见硬性门槛', user_evidence: '见门槛表', conclusion: '不匹配', strengths: [], gaps: ['年限门槛不满足'], evidence: [{ source: 'jd', quote: '3 年以上数据产品经验' }], next_step: '确认是否接受实习转正或放宽年限' },
          { key: 'skills', requirement: 'SQL、数据分析、用户研究', user_evidence: '熟悉 SQL 与用户研究，做过指标体系', conclusion: '匹配', strengths: ['SQL 和用户研究可直接迁移'], gaps: [], evidence: [{ source: 'resume', quote: '熟悉 SQL' }, { source: 'jd', quote: '数据分析' }], next_step: '在简历中把 SQL 产出写成具体分析项目' },
          { key: 'experience', requirement: '负责数据产品需求与指标体系', user_evidence: '2026 年在星河科技担任数据产品实习生', conclusion: '部分匹配', strengths: ['有数据产品实习经历'], gaps: ['缺少正式岗位年限'], evidence: [{ source: 'resume', quote: '2026 年在星河科技担任数据产品实习生' }], next_step: '补充承担范围和交付物' },
          { key: 'industry', requirement: '数据产品行业经验', user_evidence: '数据产品实习经历', conclusion: '部分匹配', strengths: ['有数据产品场景经验'], gaps: [], evidence: [{ source: 'resume', quote: '数据产品实习生' }, { source: 'jd', quote: '数据产品' }], next_step: '补充行业业务背景' },
          { key: 'preference', requirement: '上海线下办公', user_evidence: '简历未写城市或办公偏好', conclusion: '无法判断', strengths: [], gaps: ['需要本人确认上海线下办公'], evidence: [], next_step: '确认城市和办公方式偏好' },
          { key: 'achievements', requirement: '可量化的业务结果', user_evidence: '推动留存提升', conclusion: '部分匹配', strengths: ['有留存提升结果'], gaps: [], evidence: [{ source: 'resume', quote: '推动留存提升' }, { source: 'jd', quote: '核心指标' }], next_step: '补充指标口径和变化幅度' }
        ],
        limitations: ['简历没有学历信息', '未确认地点偏好']
      };
    } else if (system.includes('面试准备助手')) {
      answer = {
        questions: [
          { question: '你如何用 SQL 和用户研究推动留存提升？', basis: '简历：推动留存提升；JD：数据分析', dimension: 'skills' },
          { question: '你目前只有实习经历，如何弥补 3 年经验门槛？', basis: 'JD：3 年以上数据产品经验', dimension: 'hard_gate' }
        ]
      };
    } else {
      const input = JSON.parse(user);
      answer = {
        summary: '优先准备第一梯队的未投递岗位。',
        recommendations: input.jobs.slice(0, 2).map((j, i) => ({
          application_id: j.application_id, rank: i + 1, match_level: 'high',
          reasons: ['技能有交叉'], strengths: ['数据与用户研究'], gaps: ['行业经验待补'], next_step: '先补行业研究'
        })),
        limitations: ['未连接外部招聘网站']
      };
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  fakePort = fake.address().port;
  server = await startTestServer({
    name: 'career-ai',
    env: {
      AI_API_URL: `http://127.0.0.1:${fakePort}/v1`,
      AI_API_KEY: 'test-key',
      AI_MODEL: 'fake-model',
      AI_PROVIDER: 'openai_compatible',
      AI_LLM_TIMEOUT_MS: '5000',
      CLOUD_LLM_ENABLED: 'false'
    }
  });
  cookie = (await server.login('demo@tounar.local')).cookie;
  peerCookie = (await server.login('peer@tounar.local')).cookie;
  deviceToken = (await server.pairDevice(cookie, 'AI 测试设备')).device_token;
});
after(async () => {
  await server?.stop();
  await new Promise((resolve) => fake?.close(resolve));
});

const post = (path, body, opts = {}) => server.request(path, { method: 'POST', cookie, body, ...opts });
const get = (path) => server.request(path, { cookie });
async function uploadResume() {
  const res = await post('/api/v1/resumes/text', { text: RESUME, filename: '测试简历.txt' });
  assert.equal(res.status, 201, res.text);
  return res.json.data;
}
async function uploadAndAnalyze(text, filename = '测试简历.txt') {
  const res = await post('/api/v1/resumes/text', { text, filename });
  assert.equal(res.status, 201, res.text);
  const analyzed = await post(`/api/v1/resumes/${res.json.data.id}/analyze`, {});
  assert.equal(analyzed.status, 200, analyzed.text);
  return analyzed.json.data;
}
async function createApp(body, key) {
  return server.request('/api/v1/applications/manual', {
    method: 'POST', cookie, headers: { 'Idempotency-Key': key }, body
  });
}

it('模型配置可用；文本简历上传、结构化分析后画像有原文证据', async () => {
  const status = await get('/api/v1/ai/status');
  assert.equal(status.json.data.available, true);
  assert.equal(status.json.data.provider, 'openai_compatible');
  const resume = await uploadResume();
  assert.equal(resume.status, 'parsed');
  assert.ok(resume.text.includes('星河科技'));
  const analyzed = await post(`/api/v1/resumes/${resume.id}/analyze`, {});
  assert.equal(analyzed.status, 200, analyzed.text);
  assert.equal(analyzed.json.data.status, 'ready');
  assert.equal(analyzed.json.data.profile.skills[0].name, 'SQL');
  assert.equal(analyzed.json.data.profile.experiences[0].organization, '星河科技');
  assert.ok(calls.some((c) => c.system.includes('简历结构化助手')));
  const current = await get('/api/v1/resumes/current');
  assert.equal(current.json.data.id, resume.id);
  assert.equal(current.json.data.profile.grounded, true);
});

it('多岗位对比创建入口已退役，原岗位仍可用于单岗匹配与推荐', async () => {
  const resume = (await get('/api/v1/resumes/current')).json.data;
  assert.equal(resume.status, 'ready');
  const a = await createApp({
    company_name: '星河科技', job_title: '数据产品实习生', has_applied: true, status: 'applied',
    applied_date: '2026-10-01', jd_summary: '数据分析、用户研究', job_url: 'https://jobs.example.com/a'
  }, 'career-a');
  const b = await createApp({
    company_name: '云杉数据', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-10-02', jd_summary: '指标体系、SQL 数据分析', job_url: 'https://jobs.example.com/b'
  }, 'career-b');
  assert.equal(a.status, 201, a.text); assert.equal(b.status, 201, b.text);
  appliedAId = a.json.data.id; appliedBId = b.json.data.id;
  const callsBefore = calls.length;
  const compared = await post('/api/v1/ai/compare', { application_ids: [a.json.data.id, b.json.data.id] });
  assert.equal(compared.status, 410, compared.text);
  assert.equal(compared.json.error.code, 'AI_COMPARE_RETIRED');
  assert.equal(calls.length, callsBefore);
  const matches = await get(`/api/v1/ai/match-reports?application_id=${a.json.data.id}`);
  assert.equal(matches.status, 200, matches.text);
  assert.equal(matches.json.data.length, 0);
});

const MATCH_JD = `岗位职责
负责数据产品需求分析、指标体系建设与用户研究，推动核心指标提升。
任职要求
本科及以上学历；3 年以上数据产品经验；上海线下办公。`;

it('单岗位匹配生成五段报告，门槛材料不足时优先级待确认，且不改岗位状态', async () => {
  const created = await createApp({
    company_name: '远山数据', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-10-03', jd_summary: MATCH_JD,
    job_url: 'https://jobs.example.com/career/match-a', location: '上海'
  }, 'career-match-a');
  assert.equal(created.status, 201, created.text);
  matchAppId = created.json.data.id;
  const res = await post('/api/v1/ai/match', { application_id: matchAppId });
  assert.equal(res.status, 200, res.text);
  const report = res.json.data;
  matchReportId = report.id;
  assert.equal(report.kind, 'match');
  assert.equal(report.status, 'ready');
  assert.equal(report.report_version, 'match-v2');
  assert.equal(report.result.dimensions.length, 6);
  assert.deepEqual(report.result.dimensions.map((d) => d.key),
    ['hard_gate', 'skills', 'experience', 'industry', 'preference', 'achievements']);
  assert.ok(report.result.hard_gates.some((g) => g.result === '信息不足'));
  assert.equal(report.result.priority.conclusion, '待确认');
  assert.ok(report.result.overall_advice);
  assert.ok(report.result.strengths.length >= 1);
  assert.ok(report.result.gaps.every((g) => ['优势', '明确差距', '待补证'].includes(g.status_group)));
  assert.ok(report.result.gaps.every((g) => g.evidence_scope === 'dimension' && g.topic));
  assert.ok(report.result.strengths.some((s) => s.topic === 'tool' && /SQL/.test(s.text)));
  assert.ok(report.result.gaps.some((g) => /缺少正式岗位年限/.test(g.text) && g.status_group === '明确差距'));
  assert.ok(report.result.gaps.some((g) => /上海线下办公/.test(g.text) && g.status_group === '待补证'));
  assert.ok(report.context.resume.id);
  assert.match(report.context.application.jd_summary, /上海线下办公/);
  assert.ok(calls.some((c) => c.system.includes('单岗位求职匹配分析助手')));
  const detail = await get(`/api/v1/applications/${matchAppId}`);
  assert.equal(detail.json.data.status, 'applied');
  assert.equal(detail.json.data.has_applied, 1);
  const reports = await get(`/api/v1/ai/match-reports?application_id=${matchAppId}`);
  assert.equal(reports.status, 200, reports.text);
  assert.equal(reports.json.data[0].id, matchReportId);
  const noJdBatch = await server.eventBatch(deviceToken, [strongViewEvent({
    event_type: 'job_discovered',
    payload: {
      company_name: '无 JD 公司', job_title: '无 JD 岗位', site_job_id: 'career-match-no-jd',
      job_url: 'https://jobs.example.com/career/match-no-jd', jd_status: 'missing'
    }
  })]);
  const noJdId = noJdBatch.json.results[0].application_id;
  assert.ok(noJdId, noJdBatch.text);
  const noJdMatch = await post('/api/v1/ai/match', { application_id: noJdId });
  assert.equal(noJdMatch.status, 409);
  assert.equal(noJdMatch.json.error.code, 'JD_REQUIRED');
});

it('失实引文和不存在的 JD 门槛被拒绝，肯定结论降为无法判断', async () => {
  const created = await createApp({
    company_name: '证据测试公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-10-05', jd_summary: '岗位职责\n负责数据产品需求分析与指标体系建设，推动核心指标提升。\n任职要求\n本科及以上学历，熟悉 SQL 与用户研究。',
    job_url: 'https://jobs.example.com/career/match-evidence'
  }, 'career-match-evidence');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.data.result.ability.conclusion, '无法判断');
  assert.equal(res.json.data.result.priority.conclusion, '待确认');
  assert.ok(!res.json.data.result.hard_gates.some((g) => g.requirement.includes('五年经验')));
  assert.ok(res.json.data.result.dimensions.every((d) => d.conclusion === '无法判断'));
  assert.ok(res.json.data.result.strengths.every((s) => !/Tableau|100\s*万|营收/.test(s.text)));
  assert.ok(!JSON.stringify(res.json.data.result.ability).includes('Tableau'));
  assert.ok(!JSON.stringify(res.json.data.result.ability).includes('100 万'));
  assert.ok(res.json.data.result.limitations.some((x) => x.includes('没有找到可逐字核验')));
});

it('匹配纠错只追加用户确认证据，可重跑并保留旧报告；跨账号拒绝', async () => {
  assert.ok(matchReportId);
  const path = `/api/v1/ai/reports/${matchReportId}/corrections`;
  const body = {
    dimension: 'skills',
    original_judgment: '未发现 Tableau 的实际使用案例',
    user_text: '我使用 Tableau 完成过一个商业分析 Dashboard',
    proposed_field: 'skill',
    scope: 'application'
  };
  const saved = await server.request(path, {
    method: 'POST', cookie, body,
    headers: { 'Idempotency-Key': 'match-correction-a' }
  });
  assert.equal(saved.status, 201, saved.text);
  assert.equal(saved.json.data.already_saved, false);
  matchCorrectionId = saved.json.data.correction.id;
  const replay = await server.request(path, {
    method: 'POST', cookie, body,
    headers: { 'Idempotency-Key': 'match-correction-a' }
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.json.data.correction.id, matchCorrectionId);
  const duplicate = await server.request(path, {
    method: 'POST', cookie, body,
    headers: { 'Idempotency-Key': 'match-correction-b' }
  });
  assert.equal(duplicate.status, 201);
  assert.equal(duplicate.json.data.already_saved, true);
  const corrections = await get(path);
  assert.equal(corrections.json.data.length, 1);
  assert.equal(corrections.json.data[0].user_text, body.user_text);

  const rerun = await post('/api/v1/ai/match', { application_id: matchAppId, parent_report_id: matchReportId });
  assert.equal(rerun.status, 200, rerun.text);
  const newer = rerun.json.data;
  assert.notEqual(newer.id, matchReportId);
  assert.equal(newer.parent_report_id, matchReportId);
  assert.equal(newer.result.corrections_used.length, 1);
  assert.equal(newer.result.corrections_used[0].user_text, body.user_text);
  const old = await get(`/api/v1/ai/reports/${matchReportId}`);
  assert.equal(old.json.data.result.priority.conclusion, '待确认');
  assert.equal(old.json.data.result.corrections_used.length, 0);
  assert.equal(old.json.data.corrections.length, 1);
  const history = await get(`/api/v1/ai/match-reports?application_id=${matchAppId}`);
  assert.equal(history.json.data.length, 2);
  const afterCorrection = await get(`/api/v1/applications/${matchAppId}`);
  assert.equal(afterCorrection.json.data.status, 'applied');
  assert.equal(afterCorrection.json.data.applied_at_precision, 'date');

  const questions = await post(`/api/v1/ai/reports/${newer.id}/interview-questions`, {});
  assert.equal(questions.status, 200, questions.text);
  assert.ok(questions.json.data.questions.length >= 1);
  assert.ok(questions.json.data.questions[0].basis);

  const peerRead = await server.request(`/api/v1/ai/reports/${matchReportId}`, { cookie: peerCookie });
  assert.equal(peerRead.status, 404);
  const peerFix = await server.request(path, {
    method: 'POST', cookie: peerCookie, body,
    headers: { 'Idempotency-Key': 'match-correction-peer' }
  });
  assert.equal(peerFix.status, 404);
  const peerMatch = await server.request('/api/v1/ai/match', {
    method: 'POST', cookie: peerCookie, body: { application_id: matchAppId }
  });
  assert.equal(peerMatch.status, 404);
});

it('自动推荐只读取未投递岗位，JD 不足单独列出，不改变岗位状态', async () => {
  const pendingBatch = await server.eventBatch(deviceToken, [strongViewEvent({
    event_type: 'job_viewed',
    payload: {
      company_name: '青禾网络', job_title: '用户研究实习生', site_job_id: 'ai-pending-1',
      job_url: 'https://jobs.example.com/pending-1', location: '上海',
      jd_text: '岗位职责\n负责用户访谈、问卷设计、数据分析与研究报告撰写，推动产品体验优化；与产品、设计和研发团队协作，持续跟踪核心指标并输出洞察。\n任职要求\n熟悉 SQL、Python 与用户研究方法，具备跨团队沟通能力，能够独立完成从问题定义到研究结论的闭环。',
      jd_summary: '用户访谈、问卷设计、数据分析与研究报告'
    }
  })]);
  const pendingId = pendingBatch.json.results[0].application_id;
  assert.ok(pendingId, JSON.stringify(pendingBatch.json));
  const noJdBatch = await server.eventBatch(deviceToken, [strongViewEvent({
    event_type: 'job_discovered',
    payload: {
      company_name: '列表公司', job_title: '列表采到的岗位', site_job_id: 'ai-no-jd-1',
      job_url: 'https://jobs.example.com/no-jd', jd_status: 'missing', jd_summary: null
    }
  })]);
  const noJdId = noJdBatch.json.results[0].application_id;
  assert.ok(noJdId, JSON.stringify(noJdBatch.json));
  const res = await post('/api/v1/ai/recommend', {});
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  assert.ok(result.recommendations.length >= 1);
  assert.ok(result.recommendations.every((r) => r.application_id !== undefined));
  assert.ok(result.insufficient.some((x) => x.application_id === noJdId));
  assert.ok(!result.recommendations.some((r) => [appliedAId, appliedBId].includes(r.application_id)));
  for (const id of [pendingId, noJdId]) {
    const detail = await get(`/api/v1/applications/${id}`);
    assert.equal(detail.json.data.status, 'pending');
    assert.equal(detail.json.data.has_applied, 0);
  }
});

const PDF_B64 = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSA1IDAgUiA+PiA+PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA2OCA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDcyIDcyMCBUZCAoSGVsbG8gUmVzdW1lIFNRTCBQeXRob24gVXNlciBSZXNlYXJjaCkgVGogRVQKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzNTkgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0MjkKJSVFT0YK';
const DOCX_B64 = 'UEsDBBQAAAAIAHEBYV2Rzx8FvQAAACkBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH2QvQ7CMAyEXyXKiqgLAwNqywCswMALWKlbIpofJebv7XEBMTAw2t/d+eRqdXeDulLKNvhaz4pSr5rq+IiUlRCfa31ijkuAbE7kMBchkhfSheSQZUw9RDRn7AnmZbkAEzyT5ymPGbqpNtThZWC1vcv6fUXsWq3fuvFUrTHGwRpkwTBSaKq9lEq2JXXAxDt0ooJbSC20wVycOIv/MVff/nSdhq6zhr7+MS2mYChn63s3FF/i0PrJpwe8ntE8AVBLAwQUAAAACABxAWFdXzOVUpUAAAAHAQAACwAAAF9yZWxzLy5yZWxzjc87DsIwDAbgq0Q+QJ0yMKCmXVi6Ii4QJW5T0TzkhNftycBAEQOjf//6LHfDw6/iRpyXGBS0jYSh70606lKD7JaURW2ErMCVkg6I2TjyOjcxUaibKbLXpY48Y9LmomfCnZR75E8DtqYYrQIebQvi/Ez0jx2naTF0jObqKZQfJ74aVdY8U1Fwj2zRvuOmsoB9h5sX+xdQSwMEFAAAAAgAcQFhXcMse9edAAAAywAAABEAAAB3b3JkL2RvY3VtZW50LnhtbEWOOw7CMBBEr7LyAeJAQRHlI0RKJH4NrUlMYinetbyGkNtjh4LmjVYzmp2y+dgJ3tqzIazEJstFU5dz0VP3shoDRBu5mCsxhuAKKbkbtVWckdMYvSd5q0I8/SBn8r3z1Glmg4Od5DbPd9IqgyJVPqhfkroEnxDq9nS4w1Vz/AW3yxHOSxgJoVVBwR7VtLDhUqZkol/pVv7a5H9p/QVQSwECFAMUAAAACABxAWFdkc8fBb0AAAApAQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAIAHEBYV1fM5VSlQAAAAcBAAALAAAAAAAAAAAAAACAAe4AAABfcmVscy8ucmVsc1BLAQIUAxQAAAAIAHEBYV3DLHvXnQAAAMsAAAARAAAAAAAAAAAAAACAAawBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAAB4AgAAAAA=';

it('PDF、DOCX 文件可解析为文本，不支持格式明确拒绝', async () => {
  const pdf = await post('/api/v1/resumes', { filename: 'resume.pdf', mime: 'application/pdf', data_base64: PDF_B64 });
  assert.equal(pdf.status, 201, pdf.text);
  assert.ok(pdf.json.data.text.includes('Hello Resume SQL'));
  const docx = await post('/api/v1/resumes', { filename: 'resume.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data_base64: DOCX_B64 });
  assert.equal(docx.status, 201, docx.text);
  assert.ok(docx.json.data.text.includes('DOCX Resume SQL'));
  const unsupported = await post('/api/v1/resumes', { filename: 'resume.doc', mime: 'application/msword', data_base64: Buffer.from('old doc').toString('base64') });
  assert.equal(unsupported.status, 415);
  assert.equal(unsupported.json.error.code, 'RESUME_UNSUPPORTED');
});

it('数据隔离：不能读取他人简历，退役对比不泄露岗位', async () => {
  const demoResume = (await get('/api/v1/resumes/current')).json.data;
  const crossResume = await server.request(`/api/v1/resumes/${demoResume.id}`, { cookie: peerCookie });
  assert.equal(crossResume.status, 404);
  const peerUpload = await server.request('/api/v1/resumes/text', {
    method: 'POST', cookie: peerCookie, body: { text: REsuMEFallback() }
  });
  assert.equal(peerUpload.status, 201, peerUpload.text);
  const peerAnalyzed = await server.request(`/api/v1/resumes/${peerUpload.json.data.id}/analyze`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(peerAnalyzed.status, 200, peerAnalyzed.text);
  const crossCompare = await server.request('/api/v1/ai/compare', {
    method: 'POST', cookie: peerCookie, body: { application_ids: [appliedAId, appliedBId] }
  });
  assert.equal(crossCompare.status, 410, crossCompare.text);
  const peerStatus = await server.request('/api/v1/ai/status', { cookie: peerCookie });
  assert.equal(peerStatus.json.data.resume_ready, true);
});

it('AI 失败会保留失败状态，重试成功后可用；无候选时返回真实空状态', async () => {
  const peerResume = await server.request('/api/v1/resumes/text', {
    method: 'POST', cookie: peerCookie, body: { text: REsuMEFallback() }
  });
  assert.equal(peerResume.status, 201, peerResume.text);
  failAnalyze = true;
  const failed = await server.request(`/api/v1/resumes/${peerResume.json.data.id}/analyze`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(failed.status, 503, failed.text);
  const failedCurrent = await server.request('/api/v1/resumes/current', { cookie: peerCookie });
  assert.equal(failedCurrent.json.data.status, 'failed');
  assert.equal(failedCurrent.json.data.error_code, 'AI_UNAVAILABLE');
  failAnalyze = false;
  const retried = await server.request(`/api/v1/resumes/${peerResume.json.data.id}/analyze`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(retried.status, 200, retried.text);
  assert.equal(retried.json.data.status, 'ready');
  const empty = await server.request('/api/v1/ai/recommend', { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.data.result.recommendations.length, 0);
  assert.equal(empty.json.data.result.insufficient.length, 0);
});

function REsuMEFallback() {
  return `李雷\n数据分析实习生\n熟悉 SQL 与数据可视化。\n2026 年在青禾网络担任数据分析实习生，负责报表和用户研究。`;
}

const REMOTE_RESUME = `林舟
现居上海，仅接受远程办公。
尚未取得中国境内工作许可。
熟悉 SQL 基础语法，曾用 SQL 清洗课程调查数据，向组员解释数据口径。
完成过用户访谈和漏斗复盘，产出一份分析报告。`;

it('P0 硬门槛兜底：远程冲突与无工作许可会阻断优先投递', async () => {
  await uploadAndAnalyze(REMOTE_RESUME, '林舟-远程.txt');
  const created = await createApp({
    company_name: '验收冲突公司', job_title: '数据分析专员', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '必须在上海线下办公，必须持有中国境内有效工作许可。负责用 SQL 分析会员转化漏斗，要求独立制作 Tableau 仪表盘并汇报业务结果。零售行业相关经历者优先。',
    job_url: 'https://example.com/jobs/tounar-audit-conflict'
  }, 'career-policy-conflict');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  const location = result.hard_gates.find((g) => g.category === 'location');
  const permit = result.hard_gates.find((g) => g.category === 'work_auth');
  assert.ok(location, JSON.stringify(result.hard_gates));
  assert.ok(permit, JSON.stringify(result.hard_gates));
  assert.equal(location.result, '不满足', JSON.stringify(location));
  assert.equal(permit.result, '不满足', JSON.stringify(permit));
  assert.equal(location.blocking, true);
  assert.equal(permit.blocking, true);
  assert.equal(result.priority.conclusion, '暂缓');
  assert.match(result.priority.basis, /线下办公|工作许可/);
  assert.match(result.overall_advice, /先处理硬性门槛/);
  assert.doesNotMatch(result.overall_advice, /立即|建议优先/);
  assert.match(result.overall_advice, /暂不要按优先投递推进/);
  const gateDim = result.dimensions.find((d) => d.key === 'hard_gate');
  assert.equal(gateDim.conclusion, '不匹配');
  assert.ok(gateDim.gaps.some((g) => g.includes('工作许可')));
  assert.ok(gateDim.gaps.some((g) => g.includes('线下')));
});

it('P0 硬门槛兜底：软要求、境外许可和不同领域年限不能被误判为满足', async () => {
  const soft = await createApp({
    company_name: '软要求公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '具备相关证书优先，零售行业相关经历者优先，3 年以上经验优先。工作地点上海。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/tounar-audit-soft'
  }, 'career-policy-soft');
  assert.equal(soft.status, 201, soft.text);
  const softMatch = await post('/api/v1/ai/match', { application_id: soft.json.data.id });
  assert.equal(softMatch.status, 200, softMatch.text);
  assert.equal(softMatch.json.data.result.hard_gates.length, 0);
  assert.ok(!softMatch.json.data.result.hard_gates.some((g) => g.category === 'location'));

  const foreignResume = await uploadAndAnalyze(`林舟。现居上海。持有美国工作许可。熟悉 SQL。`, '林舟-美国许可.txt');
  assert.ok(foreignResume.profile);
  const permitApp = await createApp({
    company_name: '不同许可公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '必须持有中国境内有效工作许可。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/tounar-audit-foreign-permit'
  }, 'career-policy-foreign-permit');
  assert.equal(permitApp.status, 201, permitApp.text);
  const permitMatch = await post('/api/v1/ai/match', { application_id: permitApp.json.data.id });
  assert.equal(permitMatch.status, 200, permitMatch.text);
  const permitGate = permitMatch.json.data.result.hard_gates.find((g) => g.category === 'work_auth');
  assert.ok(['信息不足', '需要用户确认'].includes(permitGate.result), JSON.stringify(permitGate));
  assert.notEqual(permitGate.result, '满足');
  assert.notEqual(permitMatch.json.data.result.priority.conclusion, '优先投');

  await uploadAndAnalyze(`林舟。5 年销售经验，熟悉 SQL，做过销售报表。`, '林舟-销售.txt');
  const differentYears = await createApp({
    company_name: '不同经验公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '3 年以上数据产品经验。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/tounar-audit-different-years'
  }, 'career-policy-different-years');
  assert.equal(differentYears.status, 201, differentYears.text);
  const yearsMatch = await post('/api/v1/ai/match', { application_id: differentYears.json.data.id });
  assert.equal(yearsMatch.status, 200, yearsMatch.text);
  const yearsGate = yearsMatch.json.data.result.hard_gates.find((g) => g.category === 'years');
  assert.ok(['信息不足', '需要用户确认'].includes(yearsGate.result), JSON.stringify(yearsGate));
  assert.notEqual(yearsGate.result, '满足');
});

it('P0 硬门槛全部满足时，顶部结论与六维门槛保持同一份结果', async () => {
  await uploadAndAnalyze(`林舟。本科毕业。5 年数据产品经验。现居上海，可接受线下办公。持有中国境内有效工作许可。熟悉 SQL 和 Tableau。`, '林舟-满足.txt');
  const created = await createApp({
    company_name: '全部满足公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '必须持有中国境内有效工作许可。必须在上海线下办公。3 年以上数据产品经验。本科及以上学历。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/tounar-audit-all-match'
  }, 'career-policy-all-match');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  assert.ok(result.hard_gates.length >= 4);
  assert.ok(result.hard_gates.every((g) => g.result === '满足'), JSON.stringify(result.hard_gates));
  assert.equal(result.dimensions.find((d) => d.key === 'hard_gate').conclusion, '匹配');
  assert.ok(!/不满足|暂缓|先处理硬性门槛/.test(result.overall_advice), result.overall_advice);
});

it('学历沿用模型判断，但仅接受能在原文中核验的证据', async () => {
  for (const [index, item] of DEGREE_CASES.entries()) {
    await uploadAndAnalyze(`林舟。熟悉 SQL，曾做用户研究和指标分析。\n${item.resume}`, `学历验收-${index}.txt`);
    const job = await createApp({
      company_name: `学历验收：${item.name}`, job_title: '数据分析实习', has_applied: true, status: 'applied',
      applied_date: '2026-11-20', jd_summary: `${item.jd}。负责 SQL 分析。`,
      job_url: `https://example.com/jobs/education-check-${index}`
    }, `career-gate-education-${index}`);
    assert.equal(job.status, 201, job.text);
    let response = await post('/api/v1/ai/match', { application_id: job.json.data.id });
    assert.equal(response.status, 200, response.text);
    if (item.correction) {
      assert.equal(response.json.data.result.hard_gates[0].result, '信息不足');
      const reportId = response.json.data.id;
      const saved = await post(`/api/v1/ai/reports/${reportId}/corrections`, {
        dimension: 'hard_gate', original_judgment: '未找到学历证据', user_text: item.quote, scope: 'application'
      }, { headers: { 'Idempotency-Key': `career-degree-correction-${index}` } });
      assert.equal(saved.status, 201, saved.text);
      response = await post('/api/v1/ai/match', { application_id: job.json.data.id, parent_report_id: reportId });
      assert.equal(response.status, 200, response.text);
    }
    const result = response.json.data.result;
    const gate = result.hard_gates.find((g) => g.category === 'degree');
    assert.ok(gate, item.name);
    assert.equal(gate.result, item.expected, item.name);
    assert.equal(gate.blocking, item.expected === '不满足', item.name);
    assert.equal(gate.resume_evidence, item.expected === '信息不足' ? '' : item.quote, item.name);
    if (item.correction) {
      assert.ok(result.dimensions.find((d) => d.key === 'hard_gate').evidence
        .some((entry) => entry.source === 'user_confirmed' && entry.quote === item.quote));
    }
    if (item.expected === '不满足') assert.equal(result.priority.conclusion, '暂缓', item.name);
    if (item.expected === '信息不足') assert.equal(result.priority.conclusion, '待确认', item.name);
  }
});

it('学历有用户确认补充但模型误填校名学制时，后端自动归因到 user_confirmed 原文', async () => {
  await uploadAndAnalyze(`林舟。熟悉 SQL，曾做用户研究和指标分析。\n某大学（深圳），学制 1–2 年`, '学历验收-补充误引.txt');
  const job = await createApp({
    company_name: '学历验收：补充纠错误引简历', job_title: '数据分析实习', has_applied: true, status: 'applied',
    applied_date: '2026-11-20', jd_summary: '本科及以上学历。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/education-check-misattributed'
  }, 'career-gate-education-misattributed');
  assert.equal(job.status, 201, job.text);
  const first = await post('/api/v1/ai/match', { application_id: job.json.data.id });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.data.result.hard_gates.find((g) => g.category === 'degree')?.result, '信息不足');
  const reportId = first.json.data.id;
  const saved = await post(`/api/v1/ai/reports/${reportId}/corrections`, {
    dimension: 'hard_gate', original_judgment: '未找到学历证据',
    user_text: '我已取得 Bachelor of Science 学位', scope: 'application'
  }, { headers: { 'Idempotency-Key': 'career-degree-correction-misattributed' } });
  assert.equal(saved.status, 201, saved.text);
  const rerun = await post('/api/v1/ai/match', { application_id: job.json.data.id, parent_report_id: reportId });
  assert.equal(rerun.status, 200, rerun.text);
  const result = rerun.json.data.result;
  const gate = result.hard_gates.find((g) => g.category === 'degree');
  assert.equal(gate?.result, '满足');
  assert.equal(gate?.blocking, false);
  assert.equal(gate?.resume_evidence, '我已取得 Bachelor of Science 学位');
  assert.ok(gate?.user_info?.startsWith('用户确认补充：'), gate?.user_info);
  const hardGateDim = result.dimensions.find((d) => d.key === 'hard_gate');
  assert.ok(hardGateDim?.evidence?.some((entry) => entry.source === 'user_confirmed' && entry.quote === '我已取得 Bachelor of Science 学位'));
});

it('无用户确认补充时，模型仅引用校名学制并声称满足会被后端拦截降级为信息不足', async () => {
  await uploadAndAnalyze(`林舟。熟悉 SQL，曾做用户研究和指标分析。\n某大学（深圳），学制 1–2 年`, '学历验收-仅校名学制拦截.txt');
  const job = await createApp({
    company_name: '学历验收：仅校名学制误判满足', job_title: '数据分析实习', has_applied: true, status: 'applied',
    applied_date: '2026-11-20', jd_summary: '本科及以上学历。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/education-check-school-only'
  }, 'career-gate-education-school-only');
  assert.equal(job.status, 201, job.text);
  const res = await post('/api/v1/ai/match', { application_id: job.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  const gate = result.hard_gates.find((g) => g.category === 'degree');
  assert.equal(gate?.result, '信息不足');
  assert.equal(gate?.blocking, false);
  assert.equal(gate?.resume_evidence, '');
  assert.equal(result.priority.conclusion, '待确认');
});

it('P0 模型无用户证据的“不满足”不能进入阻断建议', async () => {
  await uploadAndAnalyze(`林舟。熟悉 SQL，做过用户访谈和漏斗分析，曾向组员解释数据口径。`, '林舟-无许可.txt');
  const created = await createApp({
    company_name: '无证据阻断公司', job_title: '数据产品经理', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '必须持有中国境内有效工作许可。负责 SQL 分析。',
    job_url: 'https://example.com/jobs/tounar-audit-no-evidence-block'
  }, 'career-policy-no-evidence-block');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  const gate = result.hard_gates.find((g) => g.category === 'work_auth');
  assert.ok(gate, JSON.stringify(result.hard_gates));
  assert.equal(gate.result, '信息不足');
  assert.equal(gate.blocking, false);
  assert.notEqual(result.priority.conclusion, '优先投');
  assert.doesNotMatch(result.priority.basis, /没有阻断/);
  assert.doesNotMatch(result.overall_advice, /立即/);
  assert.match(result.overall_advice, /不要按优先投递推进/);
});

it('P0 优势与顶部依据必须由用户侧证据支持，虚构收益被移出事实结论', async () => {
  await uploadAndAnalyze(`林舟。熟悉 SQL，曾用 SQL 清洗课程调查数据。完成过用户访谈。`, '林舟-SQL.txt');
  const created = await createApp({
    company_name: '证据混合公司', job_title: '数据分析专员', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '负责用 SQL 分析业务数据。',
    job_url: 'https://example.com/jobs/tounar-audit-mixed-evidence'
  }, 'career-policy-mixed-evidence');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  assert.doesNotMatch(JSON.stringify(result.strengths), /Tableau|100\s*万|营收/);
  assert.doesNotMatch(JSON.stringify(result.gaps), /100\s*万|营收/);
  assert.doesNotMatch(JSON.stringify(result.ability), /Tableau|100\s*万|营收/);
  assert.doesNotMatch(JSON.stringify(result.priority), /100\s*万|营收/);
  const skills = result.dimensions.find((d) => d.key === 'skills');
  assert.notEqual(skills.user_evidence, '精通 Tableau');
  assert.ok(skills.evidence.some((e) => e.source === 'resume' && e.quote.includes('SQL')));
});

it('P1 研究方向/岗位技能不是硬门槛：未呈现不能触发红色阻断', async () => {
  await uploadAndAnalyze(`林舟。市场营销专业。熟悉 SQL，做过用户访谈和数据分析。`, '林舟-市场.txt');
  const created = await createApp({
    company_name: '研究门槛公司', job_title: '图形开发工程师', has_applied: true, status: 'applied',
    applied_date: '2026-11-20',
    jd_summary: '岗位要求：计算机视觉或图形学等相关研究方向；熟悉 SQL。',
    job_url: 'https://example.com/jobs/tounar-audit-research-gate'
  }, 'career-policy-research-gate');
  assert.equal(created.status, 201, created.text);
  const res = await post('/api/v1/ai/match', { application_id: created.json.data.id });
  assert.equal(res.status, 200, res.text);
  const result = res.json.data.result;
  assert.ok(!result.hard_gates.some((g) => /计算机视觉|图形学/.test(g.requirement)), JSON.stringify(result.hard_gates));
  assert.notEqual(result.priority.conclusion, '暂缓');
  assert.doesNotMatch(result.overall_advice, /硬性门槛阻断|先处理硬性门槛/);
  const dim = result.dimensions.find((d) => d.key === 'skills');
  assert.notEqual(dim?.conclusion, '不匹配');
});


it('匹配历史先按岗位筛选再分页，其他岗位近期报告不会挤掉本岗', async () => {
  assert.ok(matchReportId && matchAppId && appliedAId);
  const db = new DatabaseSync(path.join(server.dir, 'tounar.sqlite'));
  const base = db.prepare('SELECT owner_id, resume_id FROM ai_reports WHERE id = ?').get(matchReportId);
  for (let i = 0; i < 25; i += 1) {
    db.prepare(`INSERT INTO ai_reports
      (id, owner_id, kind, resume_id, application_ids_json, report_version, status, result_json, created_at, completed_at)
      VALUES (?, ?, 'match', ?, ?, 'match-v2', 'ready', '{}', ?, ?)`)
      .run(`other-report-${i}`, base.owner_id, base.resume_id, JSON.stringify([appliedAId]),
        `2026-11-21T00:${String(i).padStart(2, '0')}:00.000Z`, `2026-11-21T00:${String(i).padStart(2, '0')}:01.000Z`);
  }
  db.close();
  const res = await get(`/api/v1/ai/match-reports?application_id=${matchAppId}&limit=12`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.data.every((r) => r.application_ids.includes(matchAppId)), true);
  assert.ok(res.json.data.some((r) => r.id === matchReportId));
  assert.equal(res.json.data.some((r) => r.id.startsWith('other-report-')), false);
});

it('简历版本可分页找回、预览不改变当前、设为当前幂等且不改内容时间', async () => {
  const original = (await server.request('/api/v1/resumes/current', { cookie: peerCookie })).json.data;
  assert.ok(original?.id);
  const created = [];
  for (let i = 0; i < 22; i += 1) {
    const text = `版本 ${i}\n` + '数据分析与用户研究经历。'.repeat(100) + ` version-${i}`;
    const res = await server.request('/api/v1/resumes/text', {
      method: 'POST', cookie: peerCookie, body: { text, filename: `同名简历.txt` }
    });
    assert.equal(res.status, 201, res.text);
    created.push(res.json.data);
  }
  const ids = new Set(created.map((r) => r.id));
  assert.equal(ids.size, 22);
  const first = await server.request('/api/v1/resumes?limit=20', { cookie: peerCookie });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.data.length, 20);
  assert.equal(first.json.page.has_more, true);
  assert.ok(first.json.page.next_cursor);
  const second = await server.request(`/api/v1/resumes?limit=20&cursor=${encodeURIComponent(first.json.page.next_cursor)}`, { cookie: peerCookie });
  assert.equal(second.status, 200, second.text);
  assert.ok(second.json.data.length >= 2);
  assert.equal(second.json.data.some((r) => r.id === created[0].id), true);
  const target = created[0];
  const full = await server.request(`/api/v1/resumes/${target.id}`, { cookie: peerCookie });
  assert.equal(full.status, 200, full.text);
  assert.ok(full.json.data.text.length > 800);
  assert.ok(full.json.data.text.includes('version-0'));
  const beforeSwitch = (await server.request('/api/v1/resumes/current', { cookie: peerCookie })).json.data;
  assert.notEqual(beforeSwitch.id, target.id);
  const switched = await server.request(`/api/v1/resumes/${target.id}/current`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(switched.status, 200, switched.text);
  assert.equal(switched.json.data.id, target.id);
  assert.equal(switched.json.data.updated_at, target.updated_at);
  const secondSwitch = await server.request(`/api/v1/resumes/${target.id}/current`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(secondSwitch.status, 200);
  assert.equal(secondSwitch.json.data.id, target.id);
  const now = (await server.request('/api/v1/resumes/current', { cookie: peerCookie })).json.data;
  assert.equal(now.id, target.id);
  const cross = await server.request(`/api/v1/resumes/${target.id}/current`, { method: 'POST', cookie, body: {} });
  assert.equal(cross.status, 404);
  const restore = await server.request(`/api/v1/resumes/${original.id}/current`, { method: 'POST', cookie: peerCookie, body: {} });
  assert.equal(restore.status, 200);
  assert.equal(restore.json.data.id, original.id);
});
