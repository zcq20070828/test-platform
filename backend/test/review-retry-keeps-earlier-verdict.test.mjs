/**
 * 重试轮三审全挂时不能用「未经审核」覆盖前轮有效结论（2026-12-11）
 *
 * 实测生产任务 66cebca4（DeepSeek 余额不足 402）：
 *   第 1 轮 三审正常 → 61/68/65 分、2 个 blocker、38 条去重问题 → 判不通过 → 重试
 *   第 2 轮 402，三审 3 秒内全部返回空（raw output length: 0, source=none）
 *          → validScores=0 → decideReviewVerdictByDensity 返回
 *            { passed: true, verdict: 'inconclusive', reviewed: false }
 *   结果：带 2 个 blocker 的交付物被判通过，第 1 轮的真问题在结论里消失。
 *
 * 判定层（review-verdict.js）的「审核挂了不判产品不合格」是既定设计，不改；
 * 要改的是**重试循环**：本轮全挂时保留前轮结论，而不是让 inconclusive 覆盖它。
 *
 * 另一条同类任务 b2cb4b23 也是 attempts=3、0/3 全失败。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const VERDICT = await import(path.join(ROOT, 'backend', 'lib', 'review-verdict.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 审核重试：本轮全挂不覆盖前轮结论 ===');

// ---------------------------------------------------------------- 判定层现状
t('三审全挂时判定层仍返回 inconclusive（既定设计，不改）', () => {
  const v = VERDICT.decideReviewVerdictByDensity(
    [
      { score: 0, veto: false, scoreSource: 'none', scoreOk: false, error: '402 余额不足' },
      { score: 0, veto: false, scoreSource: 'none', scoreOk: false, error: '402 余额不足' },
      { score: 0, veto: false, scoreSource: 'none', scoreOk: false, error: '402 余额不足' },
    ],
    { gatePassed: false, totalCases: 277, threshold: 70 },
  );
  assert.strictEqual(v.verdict, 'inconclusive');
  assert.strictEqual(v.reviewed, false, '必须标记 reviewed=false，这是识别「没审」的依据');
  assert.strictEqual(v.passed, true, '既有设计：审核故障不判产品不合格');
});

t('第一轮有效（2 blocker）时判定为失败', () => {
  const v = VERDICT.decideReviewVerdictByDensity(
    [
      {
        score: 61, veto: false, parseOk: true, scoreSource: 'json',
        issues: [{ severity: 'blocker', description: 'DC-047 编造订单接口' }],
      },
      { score: 68, veto: false, parseOk: true, scoreSource: 'json', issues: [{ severity: 'major', description: 'x' }] },
      { score: 65, veto: false, parseOk: true, scoreSource: 'json', issues: [] },
    ],
    { gatePassed: false, totalCases: 277, threshold: 70 },
  );
  assert.strictEqual(v.passed, false, '有 blocker 必须判失败');
  assert.strictEqual(v.union.blocker, 1);
  assert.notStrictEqual(v.reviewed, false, '有有效评分时不能被当成「没审」');
});

// ---------------------------------------------------------------- 循环层修复
t('重试循环识别「本轮全挂」的依据是 reviewed === false', () => {
  assert.ok(/const noValidReviewThisRound = taskVerdict\.reviewed === false;/.test(SERVER),
    '没有按 reviewed===false 判定本轮是否全挂');
  assert.ok(/const hasEarlierRealVerdict = lastVerdict && lastVerdict\.reviewed !== false;/.test(SERVER),
    '没有判断前轮是否是有效结论');
});

t('本轮全挂且有前轮结论时不覆盖 lastVerdict', () => {
  const idx = SERVER.indexOf('const noValidReviewThisRound');
  assert.ok(idx > 0, '找不到修复代码');
  const block = SERVER.slice(idx, idx + 1400);
  assert.ok(/if \(noValidReviewThisRound && hasEarlierRealVerdict\) \{/.test(block),
    '缺少「本轮全挂 + 有前轮结论」分支');
  assert.ok(/保留上一轮有效结论/.test(block), '没有记录保留行为');
  // else 分支才赋值
  const elseIdx = block.indexOf('} else {');
  assert.ok(elseIdx > 0, '缺少 else 分支');
  const afterElse = block.slice(elseIdx, elseIdx + 200);
  assert.ok(/lastVerdict = taskVerdict;/.test(afterElse), 'else 分支里没有赋值 lastVerdict');
});

t('本轮全挂时跟随前轮结论放行（前轮失败→不放行，前轮通过→放行）', () => {
  const start = SERVER.indexOf('const noValidReviewThisRound');
  const end = SERVER.indexOf("if (taskVerdict.verdict === 'inconclusive')", start);
  assert.ok(start > 0 && end > start, '找不到判定区间');
  const seg = SERVER.slice(start, end);
  // 2026-12-11 调整：原写死 allPassed=false，但提分重试可能出现
  // 「前轮已通过、本轮 402 全挂」，写死 false 会把通过的交付物判成失败。
  // 正确语义是跟随前轮结论：前轮 failed → 不放行（不洗白），前轮 passed → 放行。
  assert.ok(/allPassed = lastVerdict\.passed === true;/.test(seg),
    '本轮全挂时没有跟随前轮结论，要么把不合格洗成通过、要么把通过判成失败');
});

t('失败原因要写前轮真问题，不能只写 API 故障', () => {
  const idx = SERVER.indexOf('const carried = noValidReviewThisRound && hasEarlierRealVerdict;');
  assert.ok(idx > 0, '没有 carried 判定');
  const seg = SERVER.slice(idx, idx + 500);
  assert.ok(/lastVerdict\.reason/.test(seg), '失败原因没带上前轮结论');
  assert.ok(/沿用上一轮结论/.test(seg), '没说明这是沿用的结论');
});

t('本轮全挂 + 有前轮结论时短路跳出，不再空转重试', () => {
  const marker = '本轮审核全挂，结论已定，跳过后继重试';
  const idx = SERVER.indexOf(marker);
  assert.ok(idx > 0, '缺少短路逻辑：402 情况下会白跑剩余重试');
  const seg = SERVER.slice(Math.max(0, idx - 400), idx + 100);
  assert.ok(/break;/.test(seg), '短路分支没有 break');
});

t('首轮就全挂时仍继续重试（给上游恢复机会）', () => {
  // 短路条件必须同时要求 hasEarlierRealVerdict，
  // 否则首轮全挂会直接跳出，失去「等 API 恢复再试」的机会
  const idx = SERVER.indexOf('本轮审核全挂，结论已定，跳过后继重试');
  const seg = SERVER.slice(Math.max(0, idx - 500), idx + 50);
  assert.ok(/if \(noValidReviewThisRound && hasEarlierRealVerdict\)/.test(seg),
    '短路条件缺少 hasEarlierRealVerdict，首轮全挂会被直接放弃');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
