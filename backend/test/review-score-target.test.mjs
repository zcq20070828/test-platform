/**
 * 综合得分目标：低于目标就把重试次数用完（2026-12-11，dev 试点）
 *
 * 用户要求：「针对现在普遍综合得分低的情况设定一个标准，
 * 综合得分低于 80 分的就把 3 次重试机会耗尽，
 * 这样看看最终交付物的综合得分能不能好看些」。
 *
 * 关键约束（不能违背的既有语义）：
 *   ① 只影响「判定已通过」的任务。得分低但与通过线的关系不变 ——
 *      不到目标**不是**不合格，重试用尽仍按通过交付。
 *   ② 默认关闭（REVIEW_SCORE_TARGET=0），生产不设该变量 → 行为不变。
 *   ③ 多跑几轮不能把分数改低：末轮低于历史最高分时回退到最高分版本。
 *   ④ 提分轮的修复依据要用目标分筛审核员，否则三审都在
 *      通过线以上、目标线以下时会拿到空问题集，白跑一轮。
 *   ⑤ 提分轮遇到 API 故障（三审全挂）不能把已通过的任务判成失败。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 综合得分目标（dev 试点） ===');

t('① 默认关闭：从 .env 读取，缺省 0', () => {
  assert.ok(/const REVIEW_SCORE_TARGET = Number\(envConfig\.REVIEW_SCORE_TARGET\) \|\| 0;/.test(SERVER),
    '没有从 envConfig 读取 REVIEW_SCORE_TARGET 且缺省为 0');
});

t('② 启用条件完整：已通过 + 低于目标 + 还有重试', () => {
  // 注意：不能搜 'scoreTargetPending = false;'，会命中声明处的 let 语句。
  // 用判定块独有的注释锚点定位。
  const anchor = '综合得分达到目标就停；没达到就把重试次数用完';
  const idx = SERVER.indexOf(anchor);
  assert.ok(idx > 0, '找不到得分目标判定块');
  const seg = SERVER.slice(idx, idx + 1800);
  assert.ok(/allPassed\s*\n?\s*&&\s*REVIEW_SCORE_TARGET > 0/.test(seg), '缺 allPassed 或开关判断');
  assert.ok(/Number\(taskVerdict\.median\) < REVIEW_SCORE_TARGET/.test(seg), '缺「低于目标」判断');
  assert.ok(/retryCount \+ 1 < MAX_RETRIES/.test(seg), '缺「还有重试」判断');
});

t('③ 循环条件允许「已通过但仍在提分」', () => {
  assert.ok(/while \(retryCount < MAX_RETRIES && \(!allPassed \|\| scoreTargetPending\)\)/.test(SERVER),
    '循环条件没把 scoreTargetPending 纳入，已通过的任务会立刻退出');
});

t('④ 提分轮不报「审核未通过」、不写 lastError', () => {
  assert.ok(/if \(!allPassed && !scoreTargetPending\) \{/.test(SERVER),
    '失败分支没排除提分轮，前端会显示「审核未通过」');
  const idx = SERVER.indexOf('} else if (scoreTargetPending) {');
  assert.ok(idx > 0, '缺少提分轮独立分支');
  const seg = SERVER.slice(idx, idx + 300);
  assert.ok(/retryCount\+\+;/.test(seg), '提分轮没有推进重试计数');
  assert.ok(!/lastError\s*=/.test(seg), '提分轮不该写 lastError');
});

t('⑤ 提分轮的修复依据用目标分筛审核员', () => {
  const idx = SERVER.indexOf('const repairScoreFloor = scoreTargetPending');
  assert.ok(idx > 0, '缺少 repairScoreFloor');
  const seg = SERVER.slice(idx, idx + 320);
  assert.ok(/Math\.max\(REVIEW_PASS_THRESHOLD, REVIEW_SCORE_TARGET\)/.test(seg),
    '提分轮没把目标分纳入筛选下限，三审都在阈值以上时会拿到空问题集');
  assert.ok(/Number\(r\.score\) < repairScoreFloor/.test(seg), '过滤条件没换成 repairScoreFloor');
});

t('⑥ 记录历史最高分版本（文本 + 判定一起存）', () => {
  const idx = SERVER.indexOf('if (!bestRound || m > bestRound.median) {');
  assert.ok(idx > 0, '缺少 bestRound 记录');
  const seg = SERVER.slice(idx, idx + 200);
  assert.ok(/median: m/.test(seg), '没记分数');
  assert.ok(/text: task\.result/.test(seg), '没记交付物文本');
  assert.ok(/verdict: taskVerdict/.test(seg), '没记判定（回退后结论会错配）');
});

t('⑦ 收尾时末轮更低则回退到最高分版本', () => {
  const idx = SERVER.indexOf("if (REVIEW_SCORE_TARGET > 0 && allPassed && bestRound");
  assert.ok(idx > 0, '缺少回退逻辑');
  const seg = SERVER.slice(idx, idx + 900);
  assert.ok(/Number\(lastVerdict\.median\) < bestRound\.median/.test(seg), '缺「末轮更低」判断');
  assert.ok(/task\.result = bestRound\.text;/.test(seg), '没回退交付物');
  assert.ok(/lastVerdict = bestRound\.verdict;/.test(seg), '没回退判定');
});

t('⑧ 只有开启开关时才回退（生产不受影响）', () => {
  const idx = SERVER.indexOf('if (REVIEW_SCORE_TARGET > 0 && allPassed && bestRound');
  const seg = SERVER.slice(idx, idx + 200);
  assert.ok(/REVIEW_SCORE_TARGET > 0/.test(seg), '回退逻辑没受开关保护');
});

t('⑨ 提分轮遇 API 故障不把已通过判成失败', () => {
  const idx = SERVER.indexOf('if (noValidReviewThisRound && hasEarlierRealVerdict) {\n          allPassed');
  assert.ok(idx > 0, '找不到全挂时的放行判定');
  const seg = SERVER.slice(idx, idx + 160);
  assert.ok(/allPassed = lastVerdict\.passed === true;/.test(seg),
    '全挂时没跟随前轮结论，提分轮遇到 402 会把通过的交付物判成失败');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
