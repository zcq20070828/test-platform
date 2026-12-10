/**
 * 审核不通过的重试 = 外科式定点修复，不是重新生成（2026-12-10 重写）
 *
 * ## 背景演变
 *
 * 2026-11-25 的第一版：审核不通过分两条路
 *   A. 门禁已达标 → 局部改写（带【现有交付物】）
 *   B. 门禁未达标 → executeTaskAsync 重新跑智能体
 * 当时只修了 B「不带上一版」，让它带上旧版并加「不要推倒重写」约束。
 *
 * 2026-12-10 用户明确要求：
 *   「修复不要重新生成，修复就是要在有问题的交付物基础上按审核意见修复
 *     审核有问题的部分，这样就不会越修越差了」
 *
 * 于是 B 分支（全量重生成）**整条删除**，两条路合并成一条：
 *   → applyReviewIssueSurgicalRepair：只改被审核点名的行，本地按编号拼回，
 *     其余内容一个字节都不动。
 *
 * 实测代价（374bc1eb）：把已经 98.5% 可用的交付物扔掉重生成，门禁跌回 66.4%，
 * 再花 28 分钟修回同一水平 —— 这就是「越修越差」。
 *
 * 本文件守住新语义 + 两条不可回退的保护。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildReviewIssueRepairPrompt,
  shouldAcceptSurgicalRepair,
} from '../lib/surgical-repair.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ❌ ${name} :: ${e.message}`);
  }
}

console.log('=== 审核重试＝外科式修复（不重新生成）===');

/** 审核重试循环体：从「重试」日志到「串行调用3个审核智能体」之间 */
function retryBlock() {
  const anchor = SERVER.indexOf('// ========== 将审核反馈注入到原始输入');
  assert.ok(anchor > 0, '找不到重试分支起点');
  const end = SERVER.indexOf('// 串行调用3个审核智能体', anchor);
  assert.ok(end > anchor, '找不到重试分支终点');
  return SERVER.slice(anchor, end);
}

t('审核重试里没有全量重新生成的调用', () => {
  const block = retryBlock();
  assert.ok(!/await executeTaskAsync\(task\)/.test(block),
    '重试分支仍在调用 executeTaskAsync（= 全量重新生成，会越修越差）');
  assert.ok(!/退回全量重生成/.test(block), '仍保留了「退回全量重生成」的回退路径');
});

t('审核重试走外科式定点修复', () => {
  const block = retryBlock();
  assert.ok(/applyReviewIssueSurgicalRepair\(task, allFeedbackIssues/.test(block),
    '没有调用外科式修复');
  assert.ok(/repairOutcome\.ok/.test(block), '没有根据修复结果分支');
});

t('修复未生效时保留原版，而不是换一条更差的路', () => {
  const block = retryBlock();
  assert.ok(/保留原版继续审核/.test(block), '修复失败时没有明确的「保留原版」语义');
  // 失败分支里不能出现任何执行调用
  const failBranch = block.slice(block.indexOf('} else {', block.indexOf('repairOutcome.ok')));
  assert.ok(!/executeTaskAsync/.test(failBranch), '失败分支仍在重执行任务');
});

t('修复后重新计算门禁并落库（让下一轮审核看到新内容）', () => {
  const block = retryBlock();
  assert.ok(/task\.result = repairOutcome\.text/.test(block), '没把修复结果写回 task.result');
  assert.ok(/await persistTask\(task\.id\)/.test(block), '修复结果没落库');
  assert.ok(/const afterGate = checkCaseQuality/.test(block), '修复后没重算门禁');
});

t('originalInput 不被累积污染', () => {
  // originalInput 只在任务创建时赋值一次
  const assigns = SERVER.match(/task\.originalInput\s*=\s*(?!task\.originalInput)/g) || [];
  assert.strictEqual(assigns.length, 0, 'originalInput 被重新赋值，多轮重试会累积污染');
});

// ---------------- 外科式修复的组件行为 ----------------

const TABLE = [
  '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  '| TC-001 | 模块 | 名称1 | ② 数据 / 等价类划分法 | 正常 | p | a=1 | 1. 调用 | 返回 200 | 高 | |',
  '| DC-072 | 模块 | 名称2 | ② 数据 / 等价类划分法 | 正常 | p | a=2 | 1. 调用 | 返回 4xx | 高 | |',
  '| DC-073 | 模块 | 名称3 | ② 数据 / 等价类划分法 | 正常 | p | a=3 | 1. 调用 | 返回 4xx | 高 | |',
].join('\n');

t('区间写法（DC-072~DC-073）能展开成具体编号', () => {
  const r = buildReviewIssueRepairPrompt(TABLE, [
    { severity: 'major', category: 'logic', caseId: 'DC-072~DC-073', description: '成功码用错' },
  ]);
  assert.deepEqual(r.targetIds.sort(), ['DC-072', 'DC-073']);
});

t('「全部DC用例」能落到该前缀下所有行', () => {
  const r = buildReviewIssueRepairPrompt(TABLE, [
    { severity: 'major', category: 'traceability', caseId: '全部DC用例', description: '未映射' },
  ]);
  assert.deepEqual(r.targetIds.sort(), ['DC-072', 'DC-073']);
});

t('落不到具体行的意见被分到全局问题，不硬塞给某一行', () => {
  const r = buildReviewIssueRepairPrompt(TABLE, [
    { severity: 'major', category: 'format', description: '统计口径 323 与实际不符' },
    { severity: 'minor', category: 'format', caseId: 'TC-001', description: '优先级列填错' },
  ]);
  assert.deepEqual(r.targetIds, ['TC-001']);
  assert.equal(r.globalIssues.length, 1);
  assert.match(r.globalIssues[0].description, /统计口径/);
});

t('补丁表只包含被点名的行（不把整份文档喂回去）', () => {
  const r = buildReviewIssueRepairPrompt(TABLE, [
    { severity: 'major', caseId: 'DC-072', description: 'x' },
  ]);
  const dataRows = r.prompt.split('\n').filter((l) => /^\|\s*DC-|\s*\|\s*TC-/.test(l) && l.split('|').length > 5);
  assert.equal(dataRows.length, 1, `补丁表里有多余行：${dataRows.length}`);
});

t('没有任何可定位行时不产出提示词（调用方据此跳过，不去重生成）', () => {
  const r = buildReviewIssueRepairPrompt(TABLE, [
    { severity: 'major', description: '整体结构混乱' },
  ]);
  assert.equal(r.prompt, '');
  assert.equal(r.targetIds.length, 0);
});

// ---------------- 接受闸门：修完不能更差 ----------------

const gateOf = (rate, total) => ({ applicable: true, usabilityRate: rate, total });

t('接受闸门：可用率下降 → 拒绝（这是「越修越差」的最后一道防线）', () => {
  const v = shouldAcceptSurgicalRepair(gateOf(0.985, 120), gateOf(0.664, 120), { replaced: 5 });
  assert.equal(v.accept, false);
  assert.match(v.reason, /可用率下降/);
});

t('接受闸门：用例条数缩水 10% 以上 → 拒绝', () => {
  const v = shouldAcceptSurgicalRepair(gateOf(0.9, 120), gateOf(0.95, 90), { replaced: 5 });
  assert.equal(v.accept, false);
  assert.match(v.reason, /缩水/);
});

t('接受闸门：补丁一条都没匹配上 → 拒绝', () => {
  const v = shouldAcceptSurgicalRepair(gateOf(0.9, 120), gateOf(0.9, 120), { replaced: 0 });
  assert.equal(v.accept, false);
});

t('接受闸门：可用率持平或提升 → 接受', () => {
  assert.equal(shouldAcceptSurgicalRepair(gateOf(0.9, 120), gateOf(0.95, 120), { replaced: 3 }).accept, true);
  assert.equal(shouldAcceptSurgicalRepair(gateOf(0.9, 120), gateOf(0.9, 120), { replaced: 3 }).accept, true);
});

t('接受闸门：修复结果不可解析 → 拒绝', () => {
  const v = shouldAcceptSurgicalRepair(gateOf(0.9, 120), { applicable: false }, { replaced: 3 });
  assert.equal(v.accept, false);
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
