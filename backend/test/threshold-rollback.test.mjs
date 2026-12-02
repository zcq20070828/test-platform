/**
 * 门禁阈值允许在「通过率长期过低」时自动回落（2026-12-01）
 *
 * 用户要求：「允许在通过率长期很低时阈值自动回落」。
 *
 * 背景：calibrateByReviewVerdict 原先有个硬约束 `notLowerThanCurrent`，
 * 只允许上调或不动。理由是「不能为了通过率好看而放松质量门禁」——
 * 这个理由本身是对的：实测样本里审核判失败的任务门禁分往往很高
 * （门禁只看可用率，看不出逻辑错误），按一致率排序会算出
 * 「把 0.85 降到 0.67」，方向完全错。
 *
 * 但「永远只升不降」最后把阈值推到 0.95（gate_threshold_history:
 * 0.85 → 0.87 → 0.95，全部 source=auto_review）。0.95 意味着 400 条用例
 * 只允许 20 条有问题，而实测可用率常在 73~91% —— 门禁卡死了几乎所有交付物。
 * 门禁一旦卡死所有人，它就不再是质量门，而是交付阻塞器。
 *
 * 所以加一条**有条件**的回落通道，四个闸门缺一不可：
 *   ① 近期通过率 < 30%（门禁已经筛掉七成以上）才算「长期过低」；
 *   ② 单次回落 ≤ 15pp（避免一次跳到底）；
 *   ③ 回落后的阈值仍须满足 falsePassRate ≤ 25%（宁可不降，也不放行烂货）；
 *   ④ 取「刚好能恢复到 30% 通过率」的最高阈值，不追统计量最优。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const LIB = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'threshold-calibration.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

const { calibrateByReviewVerdict } = await import(
  path.resolve(ROOT, 'backend', 'lib', 'threshold-calibration.js')
);

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

/** 构造样本：rates 数组按「样本顺序」，前几个视为近期 */
function mk(rates, { passedRatio = 0.85 } = {}) {
  const n = rates.length;
  const passedCount = Math.round(n * passedRatio);
  return rates.map((u, i) => ({
    usability: u,
    reviewVerdict: i < passedCount ? 'passed' : 'failed',
  }));
}

console.log('=== 门禁阈值有条件回落 单元测试 ===');

t('通过率正常时不得回落（回落必须是被逼的）', () => {
  // 全部高于当前阈值 → 通过率 100%，没有任何理由放水
  const samples = mk(Array.from({ length: 20 }, (_, i) => 0.96 + (i % 3) * 0.01));
  const r = calibrateByReviewVerdict(samples, { currentThreshold: 0.95 });
  assert.ok(r.recommended >= 0.95, `通过率 100% 时竟然回落到 ${r.recommended}`);
  assert.ok(!r.rollback, '通过率正常不应进入回落通道');
});

t('通过率 80%（未低于 30%）时不回落', () => {
  const rates = [0.96, 0.95, 0.97, 0.96, 0.95, 0.94, 0.93, 0.92, 0.91, 0.90,
    0.96, 0.95, 0.97, 0.96, 0.95, 0.94, 0.70, 0.72, 0.68, 0.65];
  const r = calibrateByReviewVerdict(mk(rates), { currentThreshold: 0.95 });
  // 前 16 个里有 15 个 ≥0.95 → 通过率 ~75%
  assert.ok(r.recentPassRate >= 0.3, `近期通过率应 ≥0.3，实际 ${r.recentPassRate}`);
  assert.ok(!r.rollback || !r.rollback.applied, '通过率未过低却触发了回落');
  assert.ok(r.recommended >= 0.95, `不应回落，实际 ${r.recommended}`);
});

t('通过率长期过低（<30%）时触发回落', () => {
  // 真实形态：近期 20 个任务可用率 0.65~0.92，没有一个能过 0.95
  const rates = [0.92, 0.91, 0.90, 0.89, 0.88, 0.87, 0.86, 0.85, 0.84, 0.83,
    0.82, 0.81, 0.80, 0.78, 0.76, 0.75, 0.73, 0.70, 0.68, 0.65];
  const r = calibrateByReviewVerdict(mk(rates), { currentThreshold: 0.95 });
  assert.ok(r.rollback && r.rollback.attempted, '应进入回落通道');
  assert.ok(r.rollback.applied, '长期过低应实际回落');
  assert.ok(r.applied, 'applied 应为 true');
  assert.ok(r.recommended < 0.95, `应低于当前阈值，实际 ${r.recommended}`);
  // 必须能恢复到 30% 以上通过率
  const recentPass = rates.filter((u) => u >= r.recommended).length / rates.length;
  assert.ok(recentPass >= 0.3, `回落到 ${r.recommended} 后通过率仅 ${(recentPass * 100).toFixed(0)}%，没解决问题`);
});

t('常规回落单次不超过 15pp（避免一次跳到底）', () => {
  // 常规回落（审核多数通过、有阈值能满足精度）：降幅受 15pp 上限约束
  const rates = [0.92, 0.91, 0.90, 0.89, 0.88, 0.87, 0.86, 0.85, 0.84, 0.83,
    0.82, 0.81, 0.80, 0.78, 0.76, 0.75, 0.73, 0.70, 0.68, 0.65];
  const r = calibrateByReviewVerdict(mk(rates), { currentThreshold: 0.95 });
  assert.ok(!r.emergency, '这个场景不该触发逃生通道');
  assert.ok(r.recommended >= 0.80,
    `常规回落应 ≥0.80（0.95-0.15），实际 ${r.recommended}`);
  assert.ok(r.rollback.floor >= 0.80, `下限应为 0.80，实际 ${r.rollback.floor}`);
});

t('门禁完全堵死时走逃生通道（否则阈值永久卡死）', () => {
  // 关键回归：门禁 0% 通过时，当前阈值自身的误放行率恒为 0
  // （分母为空），所以「零通过」的阈值在精度上永远合格 ——
  // 如果候选里不排除 passCount=0 的阈值，逃生通道永不触发，阈值永久卡死。
  const rates = Array.from({ length: 20 }, (_, i) => 0.65 + (i % 10) * 0.03);
  const samples = rates.map((u, i) => ({ usability: Number(u.toFixed(2)), reviewVerdict: i < 17 ? 'passed' : 'failed' }));
  const r = calibrateByReviewVerdict(samples, { currentThreshold: 0.95 });
  assert.ok(r.recentPassRate === 0, `近期通过率应为 0，实际 ${r.recentPassRate}`);
  assert.ok(r.emergency, '门禁完全堵死时应触发逃生通道');
  assert.ok(r.emergency.relaxedMaxFalsePassRate > 0.25, '逃生通道应放宽精度容忍线');
  assert.ok(r.applied && r.recommended < 0.95, `应实际回落，实际 ${r.recommended}`);
  // 逃生通道的选择口径是「优先质量」：不能为了放行而选一个误放行 50% 的阈值
  assert.ok(r.best.falsePassRate <= r.emergency.relaxedMaxFalsePassRate,
    `误放行率 ${(r.best.falsePassRate * 100).toFixed(0)}% 超了放宽后的容忍线`);
  // 必须留痕：事后要能复查这批放行
  assert.ok(/复查/.test(r.message), '逃生通道没有提示复查');
});

t('审核也判不合格时不得回落（降阈值也放不出好东西）', () => {
  // 全部 0.70 且审核全 failed：降阈值只会放行烂货，必须拦住
  const samples = Array.from({ length: 20 }, () => ({ usability: 0.70, reviewVerdict: 'failed' }));
  const r = calibrateByReviewVerdict(samples, { currentThreshold: 0.95 });
  assert.ok(!r.applied || r.recommended >= 0.95,
    `审核全不合格时仍回落到 ${r.recommended}`);
  // 应给出明确理由，而不是静默不动
  assert.ok(/误放行|没有阈值|不能靠降阈值/.test(r.message), `说明缺失：${r.message}`);
});

t('回落仍受误放行率约束（≤25%）', () => {
  // 低分样本里混一半审核通过 —— 降阈值能提通过率，但误放行会超标
  const rates = [0.90, 0.89, 0.88, 0.87, 0.86, 0.85, 0.84, 0.83, 0.82, 0.81,
    0.80, 0.79, 0.78, 0.77, 0.76, 0.75, 0.74, 0.73, 0.72, 0.71];
  const samples = mk(rates, { passedRatio: 0.5 });   // 只有一半审核通过
  const r = calibrateByReviewVerdict(samples, { currentThreshold: 0.95, maxFalsePassRate: 0.25 });
  if (r.applied && r.best) {
    assert.ok(r.best.falsePassRate <= 0.25,
      `误放行率 ${(r.best.falsePassRate * 100).toFixed(0)}% 超了 25% 容忍线`);
  }
});

t('allowRollback=false 时退回「只升不降」', () => {
  const rates = [0.92, 0.91, 0.90, 0.89, 0.88, 0.87, 0.86, 0.85, 0.84, 0.83,
    0.82, 0.81, 0.80, 0.78, 0.76, 0.75, 0.73, 0.70, 0.68, 0.65];
  const r = calibrateByReviewVerdict(mk(rates), { currentThreshold: 0.95, allowRollback: false });
  assert.ok(r.recommended >= 0.95, `禁用回落时仍降到 ${r.recommended}`);
  assert.ok(!r.rollback, '禁用回落时不应出现 rollback 信息');
});

t('定时作业按方向记不同 source（收紧 / 回落可区分）', () => {
  assert.ok(/auto_rollback/.test(SERVER), '定时作业没有回落专用 source');
  assert.ok(/auto:rollback/.test(SERVER), '保存阈值时没有区分回落来源');
  // 回落必须留痕，否则「阈值卡死但没人动」在日志里查不到原因
  assert.ok(/回落未生效/.test(SERVER), '回落被拒时没有日志');
});

t('回落的四个闸门都在代码里（缺一个就会放水）', () => {
  assert.ok(/allowRollback/.test(LIB), '缺回落开关');
  assert.ok(/minRecentPassRate/.test(LIB), '缺「近期通过率」判据');
  assert.ok(/maxRollback/.test(LIB), '缺单次回落上限');
  assert.ok(/passRateTooLow/.test(LIB), '缺长期过低判定');
  // 回落时取「能恢复到目标通过率的最高阈值」，不能取统计量最优
  assert.ok(/recoverTarget/.test(LIB), '回落没有按「恢复通过率」选阈值');
  assert.ok(/passRateAt/.test(LIB), '缺按阈值算通过率的函数');
});

t('近期通过率必须按「最近 N 个任务」算，不能用全量平均', () => {
  // 实测：90 天平均可用率 0.9437、78% 能过 0.95，看起来阈值合理；
  // 但最近几次实测全部不达标（生成策略刚改过）。全量平均会掩盖这件事。
  assert.ok(/recentWindow/.test(LIB), '缺近期窗口参数');
  assert.ok(/const recent = list\.slice\(0, Math\.min\(recentWindow, list\.length\)\)/.test(LIB),
    '近期样本没有按窗口截取');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
