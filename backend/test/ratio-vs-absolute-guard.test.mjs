/**
 * 比值型判定的绝对值兜底（2026-12-01）
 *
 * 起因：任务 0abfae03 里，全文重写把 319 条砍到 148 条，
 * 可用率从 93.4% 升到 100%，于是「丢内容」被判成「改善」。
 * 这是**所有比值型指标的通病**：分母消失后比值自然变高。
 *
 * 本文件把全链路所有比值型判定列成清单，逐项固定「什么情况下
 * 必须配绝对值兜底、什么情况下不能配」——后者同样重要，
 * 因为方向搞反会误杀小样本的真实缺陷。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const GATE = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
const VERDICT = require(path.join(ROOT, 'backend', 'lib', 'review-verdict.js'));
const GATE_SRC = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'), 'utf8');
const SERVER_SRC = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 比值型判定兜底 单元测试 ===');

console.log('\n-- ① 交付物规模腰斩：必须在「前后对比」处拦 --');

t('全文重写缩水 >10% 被拒（不是靠固定条数）', () => {
  const start = SERVER_SRC.indexOf('const fabAfter = recheck.fabrication || {}');
  const block = SERVER_SRC.slice(start, start + 2400);
  assert.ok(/afterTotal < beforeTotal \* 0\.9/.test(block), '缺少缩水判定');
  assert.ok(/&& !shrankBadly/.test(block), '缩水未纳入采纳条件');
});

t('不在门禁里用「最少条数」一刀切（会误杀小需求）', () => {
  // 曾加过 minAbsoluteCases=20 的兜底，导致 1~2 条用例的合理交付物被判死，
  // 已有测试用例（case-quality-gate.test.mjs 的「全合格交付物通过门禁」）直接红。
  // 正确做法：规模合理性由调用方按场景判断，门禁保持纯比例。
  assert.ok(!/minAbsoluteCases/.test(GATE_SRC), '门禁里又出现了固定最少条数判定');
});

console.log('\n-- ② 断言歧义：小样本改绝对条数 --');

t('小样本（<40 条）用绝对条数：1 条歧义放行、2 条拦下', () => {
  assert.ok(/results\.length < 40/.test(GATE_SRC), '未区分小样本');
  assert.ok(/smallSampleAmbiguous[\s\S]{0,120}ambiguous\.length <= 1/.test(GATE_SRC),
    '小样本阈值不是「<=1 条」');
});

t('大样本仍按 5% 比例', () => {
  assert.ok(/ambiguousRate <= maxAmbiguousRate/.test(GATE_SRC), '大样本比例判定丢失');
});

console.log('\n-- ③ 追溯率：加未追溯条数兜底 --');

t('未追溯条数 > 3 即判超限（不只看比例）', () => {
  const mk = (total, traced) => Array.from({ length: total }, (_, i) => ({
    id: `C${i}`, trace: i < traced ? 'FR-001' : '规则名',
  }));
  const src = 'FR-001 a\nFR-002 b\nFR-003 c';
  // 60% 追溯但未追溯 4 条 → 判超限（纯比例下 60% > 50% 会放行）
  const r = GATE.checkTraceability(mk(10, 6), { originalInput: src });
  assert.strictEqual(r.overLimit, true, `未追溯 ${r.untraced} 条却没判`);
  assert.strictEqual(r.untraced, 4);
  // 全部追溯 → 放行
  const ok = GATE.checkTraceability(mk(10, 10), { originalInput: src });
  assert.strictEqual(ok.overLimit, false, '全部追溯却判超限');
});

console.log('\n-- ④ 审核 major 密度：分母为 0 时按绝对值 --');

t('非用例类交付物（分母 0）不再一律判 100% 密度', () => {
  const mkIssues = (n) => Array.from({ length: n }, (_, i) => ({ severity: 'major', category: 'fact', description: `x${i}` }));
  const few = VERDICT.decideReviewVerdictByDensity([{ score: 85, issues: mkIssues(1) }], {
    gatePassed: true, totalCases: 0, threshold: 80,
  });
  assert.strictEqual(few.majorDensity, null, `分母 0 时 density 应为 null，实际 ${few.majorDensity}`);
  assert.strictEqual(few.verdict, 'passed', '1 条 major 被当成密度超限');
  const many = VERDICT.decideReviewVerdictByDensity([{ score: 70, issues: mkIssues(12) }], {
    gatePassed: true, totalCases: 0, threshold: 80,
  });
  assert.strictEqual(many.verdict, 'failed', '12 条 major 仍放行');
});

t('有用例分母时仍按密度百分比判（不回归）', () => {
  const mkIssues = (n) => Array.from({ length: n }, (_, i) => ({ severity: 'major', category: 'fact', description: `x${i}` }));
  const r = VERDICT.decideReviewVerdictByDensity([{ score: 85, issues: mkIssues(2) }], {
    gatePassed: true, totalCases: 100, threshold: 80,
  });
  assert.strictEqual(r.majorDensity, 0.02, `密度算错：${r.majorDensity}`);
  assert.strictEqual(r.verdict, 'passed', '2% 密度应放行');
});

console.log('\n-- ⑤ 约束无依据比：方向相反，不能配绝对值兜底 --');

t('小样本约束仍按比例判（小交付物更该严）', () => {
  // 曾加「无依据 >= 3 才判」的兜底，直接让
  // 「原文没提长度、用例用 255」这个真实故障漏判（default-value-prohibition 测试红）
  assert.ok(!/unsupported >= Math\.max\(3/.test(GATE_SRC), '又出现了放行型兜底');
  const SRC = '需求文档：接口 /api/v1/auth/token 用于校验，成功码 103000。'
    + 'timestamp 格式为 yyyyMMddHHmmssSSS 共 17 位。clientId 必填。sign 为 MD5 签名。'.repeat(3);
  const bad = '| 用例编号 | 输入数据 |\n|---|---|\n| TC-001 | clientId 长度 255 |\n| TC-002 | clientId 0<=len<=255 |';
  const r = GATE.checkUnsupportedConstraints(bad, SRC);
  assert.strictEqual(r.overLimit, true, '小样本约束无依据没判出来');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
