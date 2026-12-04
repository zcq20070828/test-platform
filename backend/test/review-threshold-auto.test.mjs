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
const __verdictModRaw = await import(
  path.resolve(ROOT, 'backend', 'lib', 'review-verdict.js')
);
globalThis.__verdictMod = __verdictModRaw;
const { computeAutoReviewThreshold, computeAutoDensityLimit } = await import(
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

// ---- major 密度放行线自适应 ----

const REAL_DENSITY = [0, 0.038, 0.077, 0.081, 0.083, 0.089, 0.092, 0.094, 0.094, 0.098,
  0.102, 0.103, 0.106, 0.109, 0.116, 0.117, 0.117, 0.12, 0.158, 0.214]
  .map((x) => ({ majorDensity: x }));

t('密度放行线用最近 20 次的中位数（真实数据 10%）', () => {
  // 3% 是拍定的，实测中位数 10.0%，按 3% 只有 1/20 能过 —— 比审核分更堵。
  const r = computeAutoDensityLimit(REAL_DENSITY, { currentLimit: 0.03 });
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.median, 0.1, `中位数算错：${r.median}`);
  assert.strictEqual(r.recommended, 0.1);
  assert.strictEqual(r.applied, true);
  assert.strictEqual(r.currentPassCount, 1);
  assert.strictEqual(r.newPassCount, 10);
});

t('密度线只放宽不收严，且不放到无意义', () => {
  // 密度普遍极低 → 不应把线收严到 0
  const low = Array.from({ length: 20 }, () => ({ majorDensity: 0.005 }));
  const r1 = computeAutoDensityLimit(low, { currentLimit: 0.03, floor: 0.03 });
  assert.strictEqual(r1.recommended, 0.03, `不应收严，实际 ${r1.recommended}`);
  // 密度普遍极高 → 不超过 ceiling 25%
  const high = Array.from({ length: 20 }, () => ({ majorDensity: 0.6 }));
  const r2 = computeAutoDensityLimit(high, { currentLimit: 0.03, ceiling: 0.25 });
  assert.strictEqual(r2.recommended, 0.25, `应封顶 0.25，实际 ${r2.recommended}`);
});

t('密度线样本不足或变化太小不动', () => {
  const few = computeAutoDensityLimit(REAL_DENSITY.slice(0, 5), { currentLimit: 0.03 });
  assert.strictEqual(few.applied, false);
  const small = Array.from({ length: 20 }, () => ({ majorDensity: 0.035 }));
  const r = computeAutoDensityLimit(small, { currentLimit: 0.03, minDelta: 0.03 });
  assert.strictEqual(r.applied, false, '差 0.5pp 不应调整');
});

t('密度线随审核阈值一起自适应，且都从 DB 恢复', () => {
  assert.ok(/computeAutoDensityLimit/.test(SERVER), '没接入密度自适应');
  assert.ok(/loadDensitySamples/.test(SERVER), '没有密度样本取数');
  assert.ok(/case_review_major_density_limit/.test(SERVER), '没有持久化密度线');
  assert.ok(/恢复密度放行线/.test(SERVER), '启动时没恢复密度线');
  // 密度阈值声明要可变（let）
  assert.ok(/let CASE_REVIEW_MAJOR_DENSITY_LIMIT =/.test(SERVER), '密度线仍是 const，无法自适应');
});

// ---- 门禁未达标时要说明「哪几项没过」（2026-12-04）----

t('门禁未达标时 verdict 文案列出未过项，不再只说「门禁未达标」', () => {
  // 实测 2299dc51：可用率 100%、九维覆盖 100%，但 pass=false
  // 因为 dataConsistency / assertionKind / codeConsistency / templateResidue 没过。
  // 只写「门禁未达标」会让用户看到「可用率 100% 却说未达标」而困惑。
  const { decideReviewVerdictByDensity } = require_verdict();
  const r = decideReviewVerdictByDensity(
    [{ score: 64 }, { score: 76 }, { score: 73 }],
    {
      threshold: 69, softThreshold: 64, gatePassed: false, totalCases: 215,
      gateFailedChecks: ['输入数据一致性', '接口/UI 断言匹配', '同接口成功码唯一', '模板残留'],
    },
  );
  assert.strictEqual(r.verdict, 'passed');
  assert.ok(/未过项/.test(r.reason), '文案没列出未过项');
  assert.ok(/输入数据一致性/.test(r.reason), '没点出具体检测项');
  assert.ok(!/^门禁未达标但/.test(r.reason), '仍是含糊的旧文案');
});

t('服务端把失败检测项名传给判定层', () => {
  assert.ok(/gateFailedChecks/.test(SERVER), '没有传失败检测项');
  assert.ok(/输入数据一致性/.test(SERVER), '映射表里没有中文名');
});

function require_verdict() {
  // 同步读取（本文件顶部已用 await import，这里复用同一模块）
  // 通过全局缓存取回：重新 import 是异步的，故用已加载的模块对象
  return globalThis.__verdictMod;
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
