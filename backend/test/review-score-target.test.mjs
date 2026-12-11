/**
 * 综合得分目标：低于目标就把重试次数用完（2026-12-11，dev 试点）
 *
 * 用户要求：「针对现在普遍综合得分低的情况设定一个标准，
 * 综合得分低于 80 分的就把 3 次重试机会耗尽，
 * 这样看看最终交付物的综合得分能不能好看些」。
 *
 * 判定逻辑抽成纯函数（shouldContinueForScoreTarget / shouldRollbackToBestRound），
 * 这里直接测**行为**而不是测字面。真实任务里「已通过但分数介于
 * 通过线与目标之间」这种局面很难凑，靠等任务跑覆盖不到。
 *
 * 不能违背的既有语义：
 *   ① 只对「判定已通过」的任务生效 —— 不到目标不是不合格。
 *   ② 默认关闭（target=0），生产不设该变量 → 行为不变。
 *   ③ 多跑几轮不能把分数改低：末轮更低则回退到最高分版本。
 *   ④ 提分轮修复依据要用目标分筛审核员，否则三审都在
 *      通过线以上、目标线以下时会拿到空问题集，白跑一轮。
 *   ⑤ 提分轮遇 API 故障（三审全挂）不能把已通过的任务判成失败。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const { shouldContinueForScoreTarget, shouldRollbackToBestRound } =
  await import(path.join(ROOT, 'backend', 'lib', 'review-verdict.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 综合得分目标（dev 试点） ===');

// ---------------------------------------------------------------- 继续提分
t('已通过 + 75 分 < 目标 80 + 还有重试 → 继续提分', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 75, target: 80, retryCount: 0, maxRetries: 3,
  }), true);
});

t('达到目标 80 → 立即收尾，不多跑', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 80, target: 80, retryCount: 0, maxRetries: 3,
  }), false);
});

t('超过目标 → 立即收尾', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 88, target: 80, retryCount: 0, maxRetries: 3,
  }), false);
});

t('判定未通过 → 不归这里管（走原有失败重试）', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: false, median: 55, target: 80, retryCount: 0, maxRetries: 3,
  }), false);
});

t('未启用（target=0）→ 完全不介入', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 60, target: 0, retryCount: 0, maxRetries: 3,
  }), false);
});

t('重试已到最后一轮 → 不再继续（避免无限循环）', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 70, target: 80, retryCount: 2, maxRetries: 3,
  }), false);
  // 倒数第二轮仍可继续
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: 70, target: 80, retryCount: 1, maxRetries: 3,
  }), true);
});

t('中位数缺失（审核未给出分数）→ 不继续', () => {
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: null, target: 80, retryCount: 0, maxRetries: 3,
  }), false);
  assert.strictEqual(shouldContinueForScoreTarget({
    passed: true, median: undefined, target: 80, retryCount: 0, maxRetries: 3,
  }), false);
});

// ---------------------------------------------------------------- 回退最高分
t('末轮 72 < 历史最高 78 → 回退到 78 分版本', () => {
  assert.strictEqual(shouldRollbackToBestRound({
    target: 80, passed: true, lastMedian: 72, bestMedian: 78,
  }), true);
});

t('末轮就是最高分 → 不回退', () => {
  assert.strictEqual(shouldRollbackToBestRound({
    target: 80, passed: true, lastMedian: 78, bestMedian: 78,
  }), false);
});

t('末轮更高 → 不回退', () => {
  assert.strictEqual(shouldRollbackToBestRound({
    target: 80, passed: true, lastMedian: 82, bestMedian: 78,
  }), false);
});

t('未开启目标分 → 不回退（生产行为不变）', () => {
  assert.strictEqual(shouldRollbackToBestRound({
    target: 0, passed: true, lastMedian: 60, bestMedian: 85,
  }), false);
});

t('最终未通过 → 不回退（保留最后一版供用户修改）', () => {
  assert.strictEqual(shouldRollbackToBestRound({
    target: 80, passed: false, lastMedian: 60, bestMedian: 85,
  }), false);
});

// ---------------------------------------------------------------- 集成接线
t('server.js 真的调用了这两个纯函数（不是各写一份）', () => {
  assert.ok(/shouldContinueForScoreTarget\(\{/.test(SERVER), 'server 没调用 shouldContinueForScoreTarget');
  assert.ok(/shouldRollbackToBestRound\(\{/.test(SERVER), 'server 没调用 shouldRollbackToBestRound');
});

t('开关从 envConfig 读取且缺省 0', () => {
  assert.ok(/const REVIEW_SCORE_TARGET = Number\(envConfig\.REVIEW_SCORE_TARGET\) \|\| 0;/.test(SERVER),
    '没有从 envConfig 读取 REVIEW_SCORE_TARGET 且缺省为 0');
});

t('循环条件允许「已通过但仍在提分」', () => {
  assert.ok(/while \(retryCount < MAX_RETRIES && \(!allPassed \|\| scoreTargetPending\)\)/.test(SERVER),
    '循环条件没把 scoreTargetPending 纳入，已通过的任务会立刻退出');
});

t('提分轮不报「审核未通过」、不写 lastError', () => {
  assert.ok(/if \(!allPassed && !scoreTargetPending\) \{/.test(SERVER),
    '失败分支没排除提分轮，前端会显示「审核未通过」');
  const idx = SERVER.indexOf('} else if (scoreTargetPending) {');
  assert.ok(idx > 0, '缺少提分轮独立分支');
  const seg = SERVER.slice(idx, idx + 300);
  assert.ok(/retryCount\+\+;/.test(seg), '提分轮没有推进重试计数');
  assert.ok(!/lastError\s*=/.test(seg), '提分轮不该写 lastError');
});

t('提分轮的修复依据用目标分筛审核员', () => {
  const idx = SERVER.indexOf('const repairScoreFloor = scoreTargetPending');
  assert.ok(idx > 0, '缺少 repairScoreFloor');
  const seg = SERVER.slice(idx, idx + 320);
  assert.ok(/Math\.max\(REVIEW_PASS_THRESHOLD, REVIEW_SCORE_TARGET\)/.test(seg),
    '提分轮没把目标分纳入筛选下限，三审都在阈值以上时会拿到空问题集');
  assert.ok(/Number\(r\.score\) < repairScoreFloor/.test(seg), '过滤条件没换成 repairScoreFloor');
});

t('记录历史最高分版本（文本 + 判定一起存）', () => {
  const idx = SERVER.indexOf('if (!bestRound || m > bestRound.median) {');
  assert.ok(idx > 0, '缺少 bestRound 记录');
  const seg = SERVER.slice(idx, idx + 200);
  assert.ok(/text: task\.result/.test(seg), '没记交付物文本');
  assert.ok(/verdict: taskVerdict/.test(seg), '没记判定（回退后结论会错配）');
});

t('提分轮遇 API 故障不把已通过判成失败', () => {
  const idx = SERVER.indexOf('if (noValidReviewThisRound && hasEarlierRealVerdict) {\n          allPassed');
  assert.ok(idx > 0, '找不到全挂时的放行判定');
  const seg = SERVER.slice(idx, idx + 160);
  assert.ok(/allPassed = lastVerdict\.passed === true;/.test(seg),
    '全挂时没跟随前轮结论，提分轮遇到 402 会把通过的交付物判成失败');
});

t('启动日志打印当前目标分（便于区分「没生效」和「没触发」）', () => {
  assert.ok(/综合得分目标: \$\{REVIEW_SCORE_TARGET > 0/.test(SERVER),
    '缺少启动日志，排查时分不清开关是否生效');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
