/**
 * 上传需求分析报告应派给用例生成，而不是接口测试执行（生产 f9cefd35，2026-12-10）
 *
 * 现场：用户上传《算力大作战活动V1.0.0需求分析报告》，期望生成测试用例，
 * 实际 agent_id = api-executor（接口测试执行）。
 *
 * 根因：detectUpstreamArtifacts 认出「这是需求分析报告」并排除了需求分析智能体，
 * 但**没说下一步该做什么**，于是报告正文里的噪声词决定了结果：
 *   · 风险清单「接口测试采用 Mock + 契约校验双轨」→ 命中「接口测试」
 *   · 待确认事项「全部接口字段均需接口文档补充」→ 命中「接口文档」×2
 * 两个 4 字词权重够，把 api-executor 顶到第一，领先次选 1.7 倍 → 判「确信」。
 *
 * 修法：上游产物 → 下游环节用显式映射（UPSTREAM_NEXT_STAGE），
 * 且「用户是否明确指定下游」只从用户自己的话里判断（不能扫全文——
 * 报告正文必然出现「测试方案」「测试用例」这些词）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeTaskIntent, UPSTREAM_NEXT_STAGE, detectUpstreamArtifacts } from '../lib/task-intent.js';

// 需求分析报告的形态（含会误导派单的风险清单/待确认事项）
const REQ_REPORT = [
  '【用户上传的文档内容】',
  '=== 附件: 中国移动云盘“算力大作战”活动V1.0.0需求分析报告 (1).docx (docx, 约 21125 token) ===',
  '## 需求分析报告',
  '### 项目信息',
  '- 项目名称：中国移动云盘“算力大作战”活动',
  '',
  '### 功能需求清单',
  '| 需求编号 | 需求名称 | 验收标准 |',
  '| --- | --- | --- |',
  '| FR-001 | 活动首页 | 页面可加载 |',
  '',
  '### 非功能需求',
  '| NFR-001 | 性能 | 响应时间 |',
  '',
  '### 风险识别',
  '| 全部业务接口无正式接口定义 | 推动补充接口文档/契约测试样例；接口测试采用 Mock + 契约校验双轨 |',
].join('\n');

test('命中上游产物：需求分析报告 → 排除需求分析智能体', () => {
  assert.ok(detectUpstreamArtifacts(REQ_REPORT).has('test-requirement-analyzer'));
});

test('链路映射存在且需求分析的下游是用例生成', () => {
  assert.deepEqual(UPSTREAM_NEXT_STAGE['test-requirement-analyzer'], ['test-case-generator', 'test-scheme-generator']);
});

test('纯附件：派给用例生成，不是接口测试执行（生产 f9cefd35 的根因）', () => {
  const r = analyzeTaskIntent(REQ_REPORT, { taskType: 'general' });
  assert.equal(r.agentId, 'test-case-generator',
    `派错智能体：${r.agentId}（reason: ${r.reason}）`);
  assert.equal(r.confident, true, '上游产物是确定信号，应可直接派单');
  assert.match(r.reason, /上下游链路|上游产出物/, `reason 没说清依据：${r.reason}`);
});

test('报告正文里的「接口测试/接口文档」不应把 api-executor 顶上来', () => {
  // 确认这些词确实在夹具里（否则测试是空的）
  assert.match(REQ_REPORT, /接口测试/);
  assert.match(REQ_REPORT, /接口文档/);
  // 但结论仍是用例生成
  assert.equal(analyzeTaskIntent(REQ_REPORT, {}).agentId, 'test-case-generator');
});

// ---------------- 用户明确指定下游时，按用户说的走 ----------------

const withInstruction = (line) => `${line}\n${REQ_REPORT}`;

test('用户说「制定测试方案」→ 方案生成', () => {
  const r = analyzeTaskIntent(withInstruction('基于这份报告制定测试方案'), {});
  assert.equal(r.agentId, 'test-scheme-generator', `实际 ${r.agentId}`);
});

test('用户说「生成测试用例」→ 用例生成', () => {
  const r = analyzeTaskIntent(withInstruction('基于这份报告生成测试用例'), {});
  assert.equal(r.agentId, 'test-case-generator', `实际 ${r.agentId}`);
});

test('用户说「执行接口测试」→ 接口测试执行', () => {
  const r = analyzeTaskIntent(withInstruction('按这份报告执行接口测试'), {});
  assert.equal(r.agentId, 'api-executor', `实际 ${r.agentId}`);
});

test('用户说「做测试报告」→ 报告生成', () => {
  const r = analyzeTaskIntent(withInstruction('基于这份做测试报告'), {});
  assert.equal(r.agentId, 'test-reporter', `实际 ${r.agentId}`);
});

test('用户指令只从用户自己的话里取（不扫报告正文）', () => {
  // 报告正文含「测试方案」「测试用例」字样，但只要用户没在自己的话里说，
  // 就应走链路默认（用例生成），而不是被正文带偏
  const reportMentionsScheme = `${REQ_REPORT}\n| FR-020 | 测试方案 | 需要输出测试方案与测试计划 |`;
  const r = analyzeTaskIntent(reportMentionsScheme, {});
  assert.equal(r.agentId, 'test-case-generator', `被正文带偏到 ${r.agentId}`);
});

// ---------------- 回归：原始需求（非报告）仍走需求分析 ----------------

test('原始需求文档仍派给需求分析（不能因为加了链路映射而退化）', () => {
  const rawReq = [
    '【用户上传的文档内容】',
    '=== 附件: 活动开发需求文档.docx (docx, 约 11503 token) ===',
    '### 需求背景',
    '需要增加省份配置能力，支持灵活管控体验版开通页。',
    '| 版本号 | 内容 |',
    '| --- | --- |',
    '| 1.0.0 | 全新活动需求 |',
    '本活动的测试需求分析需拆解验收标准。',
  ].join('\n');
  assert.equal(detectUpstreamArtifacts(rawReq).size, 0, '原始需求被误判成上游产物');
  const r = analyzeTaskIntent(rawReq, {});
  assert.equal(r.agentId, 'test-requirement-analyzer', `实际 ${r.agentId}`);
});
