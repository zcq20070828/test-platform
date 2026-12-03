/**
 * 审核通过阈值按最近 N 次任务得分自适应（2026-12-03）
 *
 * 用户要求：「实在不行就降低阈值吧，根据最近20次任务的审核得分调整阈值」。
 *
 * 背景：80 分是设计时拍定的，从未校准。实测最近 20 次任务的审核中位数是 69
 * （最低 57、最高 86），只有 3 次能过 80。而同期确定性门禁已把占位/格式/编造/
 * 虚构接口这些硬缺陷全部拦住 —— 「客观能用的东西，主观分永远够不到 80」，
 * 阈值变成纯阻塞器。
 *
 * 口径刻意保守：
 *   · 用**中位数**而不是均值（均值会被个别 90+ 拉高）
 *   · clamp 到 [65, 当前阈值] —— 只降不升，且不低于 65
 *   · 样本 < 8 或差异 < 2 分不动
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const { computeAutoReviewThreshold } = await import(
  path.resolve(ROOT, 'backend', 'lib', 'review-threshold-auto.js')
);

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

const REAL20 = [74, 61, 71, 57, 76, 74, 78, 59, 67, 68, 69, 69, 64, 62, 86, 85, 86, 79, 59, 63]
  .map((x) => ({ reviewMedian: x }));

console.log('=== 审核阈值自适应 单元测试 ===');

t('用最近 20 次的**中位数**定阈值（真实数据 69）', () => {
  const r = computeAutoReviewThreshold(REAL20, { currentThreshold: 80 });
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.median, 69, `中位数算错：${r.median}`);
  assert.strictEqual(r.recommended, 69);
  assert.strictEqual(r.applied, true);
  // 通过数应从 3/20 提到 11/20
  assert.strictEqual(r.currentPassCount, 3);
  assert.strictEqual(r.newPassCount, 11);
});

t('中位数不被个别高分拉高（用中位数而非均值）', () => {
  // 18 个 60 分 + 2 个 100 分：均值 64，中位数 60
  const samples = [...Array.from({ length: 18 }, () => ({ reviewMedian: 60 })), { reviewMedian: 100 }, { reviewMedian: 100 }];
  const r = computeAutoReviewThreshold(samples, { currentThreshold: 80 });
  assert.strictEqual(r.median, 60, `应取中位数 60，实际 ${r.median}`);
});

t('只降不升：得分普遍很高时不提高阈值', () => {
  const samples = Array.from({ length: 20 }, () => ({ reviewMedian: 92 }));
  const r = computeAutoReviewThreshold(samples, { currentThreshold: 80 });
  assert.strictEqual(r.recommended, 80, `不应升到 ${r.recommended}`);
});

t('不低于 floor：得分极低也不无限降', () => {
  const samples = Array.from({ length: 20 }, () => ({ reviewMedian: 40 }));
  const r = computeAutoReviewThreshold(samples, { currentThreshold: 80, floor: 65 });
  assert.strictEqual(r.recommended, 65, `应停在 65，实际 ${r.recommended}`);
});

t('样本不足不动（< 8 次）', () => {
  const r = computeAutoReviewThreshold(REAL20.slice(0, 5), { currentThreshold: 80 });
  assert.strictEqual(r.status, 'insufficient');
  assert.strictEqual(r.applied, false);
});

t('差异不足 2 分不动（避免每次微调）', () => {
  const samples = Array.from({ length: 20 }, () => ({ reviewMedian: 79 }));
  const r = computeAutoReviewThreshold(samples, { currentThreshold: 80 });
  assert.strictEqual(r.applied, false, '差 1 分不应调整');
});

t('接入启动与定时任务，且阈值可从 DB 恢复', () => {
  assert.ok(/await applyAutoReviewThreshold\('startup'\)/.test(SERVER), '启动时没调用');
  assert.ok(/await applyAutoReviewThreshold\('cron'\)/.test(SERVER), '定时任务没调用');
  // 重启后必须能恢复上次保存的阈值，否则又回到 80
  assert.ok(/review_pass_threshold/.test(SERVER), '没有持久化配置键');
  assert.ok(/恢复上次保存的审核分阈值/.test(SERVER), '启动时没有恢复逻辑');
});

t('阈值声明在使用它的函数之前（TDZ 防线）', () => {
  const idxDecl = SERVER.indexOf('let REVIEW_PASS_THRESHOLD =');
  const idxFn = SERVER.indexOf('async function applyAutoReviewThreshold');
  assert.ok(idxDecl > 0 && idxFn > 0, '找不到声明或函数');
  assert.ok(idxDecl < idxFn, 'let 声明在函数之后，属于时序陷阱');
});

t('不能把审核分阈值写进门禁可用率配置键（两套口径）', () => {
  // case_quality_min_rate 是 0~1 的可用率阈值；审核分是 0~100。
  // 写错会把门禁阈值覆盖成 69（>1 会被 saveGateThreshold 校验拒绝）。
  const idx = SERVER.indexOf('async function applyAutoReviewThreshold');
  const block = SERVER.slice(idx, idx + 2600);
  assert.ok(!/saveGateThreshold\(REVIEW_PASS_THRESHOLD/.test(block),
    '把审核分阈值写进了门禁可用率配置');
  assert.ok(/review_pass_threshold/.test(block), '应写独立配置键');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
