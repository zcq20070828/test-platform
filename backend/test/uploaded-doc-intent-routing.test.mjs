/**
 * 上传的需求文档被误判成「改上文」，错派给用例生成（生产任务 73ea6e00，2026-12-10）
 *
 * 现场：生产环境刚部署完，用户上传《中国移动云盘"算力大作战"活动开发需求文档》，
 * 期望走需求分析，结果任务 agent_id 是 test-case-generator（用例生成）。
 *
 * 排查链（本地可复现）：
 *   1) analyzeTaskIntent(输入) → test-requirement-analyzer，confident=true ← 意图识别是对的
 *   2) 但 assessSelfContained(输入) 返回 false，理由「评价已有产物的结果并要求修改，指向上文」
 *   3) → 命中 executeTask 的「沿用最近任务智能体」分支（continueHint）
 *      → 用户上一个任务是用例生成，于是派给了 test-case-generator
 *
 * 误判来源：文档正文里这句业务规则
 *   「若风控**未通过**，则 toast 提示『暂时无法邀请好友助力，请稍后再试~』」
 * RESULT_EVAL_RE 命中「未通过」，再配上 ACTION_RE 里的「修改」等词，
 * 整份 10938 字的需求被判成「在吐槽上一版交付物」。
 *
 * 修法：上传的文档一律视为独立任务（按**文档形态**判断，不用长度——
 * 用户此前明确要求「不看长度按内容语义判断」，有测试守着这条）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { assessSelfContained } from '../lib/instruction-semantics.js';
import { analyzeTaskIntent } from '../lib/task-intent.js';

// 生产输入的形态（附件声明 + Markdown 标题 + 表格 + 业务分支描述）
const UPLOADED_DOC = [
  '【用户上传的文档内容】',
  '=== 附件: 中国移动云盘“算力大作战”活动开发需求文档_V1.0.0.docx (docx, 约 11503 token) ===',
  '**中国移动云盘“算力大作战”活动开发需求文档_V1.0.0**',
  '',
  '### 需求背景：',
  '当前0元1G体验版开通页面全量开放给所有省份用户，但受各省运营商政策限制。',
  '',
  '| 版本号 | 内容 | 编写日期 |',
  '| --- | --- | --- |',
  '| 1.0.0 | 全新活动需求 | 2026.06.01 |',
  '',
  '- 若风控未通过，则toast提示“暂时无法邀请好友助力，请稍后再试~”；',
  '- 若风控校验通过，拉起分享面板；',
  '- 文案不够清晰的地方需运营补充说明并修改配置。',
].join('\n');

test('上传的需求文档不算「改上文」（生产 73ea6e00 的根因）', () => {
  const r = assessSelfContained(UPLOADED_DOC);
  assert.equal(r.selfContained, true, `上传文档被判为改上文：${r.reason}`);
});

test('正文里的「未通过/不够/修改」是业务描述，不是对交付物的评价', () => {
  // 逐项确认这些词确实出现在文档里（否则测试就是空的）
  assert.match(UPLOADED_DOC, /未通过/);
  assert.match(UPLOADED_DOC, /不够/);
  assert.match(UPLOADED_DOC, /修改/);
  // 但整体仍判为独立任务
  assert.equal(assessSelfContained(UPLOADED_DOC).selfContained, true);
});

test('完整链路：文档形态不会把它判成「改上文」而抢走派单', () => {
  // 这条夹具只保留文档形态（附件声明+表格+业务分支词），没有「测试需求」等关键词，
  // 所以意图识别本身可能是「不确信」——那是正常的（会弹候选让用户选）。
  // 关键是不能「因为被判成改上文而沿用上一个任务的智能体」，那才是本次的故障模式。
  const intent = analyzeTaskIntent(UPLOADED_DOC, { taskType: 'general' });
  assert.doesNotMatch(intent.reason || '', /改上文|评价已有产物/,
    `被误判成改上文：${intent.reason}`);
  assert.equal(assessSelfContained(UPLOADED_DOC).selfContained, true,
    '文档被判成改上文，会走 continueHint 沿用上个智能体');
});

test('完整链路（强关键词版）：上传需求文档 → 需求分析', () => {
  const docWithKeywords = `${UPLOADED_DOC}\n\n### 测试需求分析\n需要对本活动做测试需求分析与需求梳理，拆解验收标准。`;
  const intent = analyzeTaskIntent(docWithKeywords, { taskType: 'general' });
  assert.equal(intent.confident, true, `意图不确信：${intent.reason}`);
  assert.equal(intent.agentId, 'test-requirement-analyzer', `派错智能体：${intent.agentId}`);
  // 且不会被 continueHint 抢走（这是本次修复的关键）
  assert.equal(assessSelfContained(docWithKeywords).selfContained, true);
});

// ---------------- 回归：口头指令的既有行为不能被改坏 ----------------

test('口头指令「经过3轮还没达标，针对性修改」仍是改上文', () => {
  const r = assessSelfContained('经过3轮都还没达到审核通过标准，那就针对性修改吧');
  assert.equal(r.selfContained, false, '短指令判定被改坏');
});

test('纯续做指令仍是改上文', () => {
  for (const s of ['继续', '继续优化一下', '没通过，改改', '再来一次']) {
    assert.equal(assessSelfContained(s).selfContained, false, `「${s}」应指向上文`);
  }
});

test('带业务对象的指令仍是独立任务', () => {
  for (const s of [
    '继续优化登录模块的用例',
    '基于上一步的需求分析结果生成测试用例',
    '请帮我分析这份需求，梳理验收标准',
  ]) {
    assert.equal(assessSelfContained(s).selfContained, true, `「${s}」应独立成立`);
  }
});

test('文档判定不依赖长度（用户明确要求按内容语义）', () => {
  // 同样是「未通过 + 修改」，带文档结构就是独立任务，不带就是改上文
  const short = '未通过，修改一下';
  const asDoc = `${UPLOADED_DOC}\n未通过，修改一下`;
  assert.equal(assessSelfContained(short).selfContained, false);
  assert.equal(assessSelfContained(asDoc).selfContained, true);
});
