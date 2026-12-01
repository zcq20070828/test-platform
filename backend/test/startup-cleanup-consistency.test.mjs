/**
 * 重启打断任务后，状态必须能自洽（2026-12-01）
 *
 * 实测任务 1ebf8912（需求分析）：用户在 20:07:34 提交，agent 在 20:08:1x 跑完，
 * 三审在 20:08:38 开始，我在 20:08:46 重启了后端 —— 审核被中断。
 *
 * 结果是一串自相矛盾的状态：
 *   · DB: status=completed，但 review_passed=NULL、review_attempts=NULL
 *   · 时间线停在三条 reviewer_started，一个审核员都没返回
 *   · artifacts 落库 0 条（文件是之后刷新页面时"详情补物化"补出来的）
 *   · 面板里只剩一条孤零零的「交付物质量检查 100% 通过」，然后没了下文
 *   · 详情接口的 error 是空的（DB 补查语句压根没取 error 列）
 *
 * 根因：executeTaskAsync 在 agent 返回后立刻把任务置 completed，三审在这之后才跑。
 * 所以「正在审核」的任务在 DB 里就是 completed，而启动清理只扫
 * running/pending/reviewing，完全碰不到它。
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

function cleanupBody() {
  const start = SERVER.indexOf('async function cleanupOrphanTasksOnStartup');
  assert.ok(start > 0, '找不到 cleanupOrphanTasksOnStartup');
  const next = SERVER.indexOf('\n// WebSocket客户端', start);
  assert.ok(next > start, '找不到函数结束位置');
  return SERVER.slice(start, next);
}

console.log('=== 重启打断任务的状态自洽 单元测试 ===');

t('启动清理要扫「completed 但审核没走完」的任务', () => {
  const body = cleanupBody();
  assert.ok(/status\s*=\s*'completed'\s*\n?\s*AND review_passed IS NULL/.test(body),
    '清理条件里没有「completed 但 review_passed 为空」这一类');
  assert.ok(/require_review\s*=\s*1/.test(body),
    '没按 require_review 过滤，会把本来不审核的任务（安全扫描）误判成中断');
});

t('审核员自己与 test-master 不能算孤儿（它们压根不审核）', () => {
  const body = cleanupBody();
  assert.ok(/ai-quality-reviewer-1/.test(body) && /test-master/.test(body),
    '跳过名单里少了审核员或 test-master');
  assert.ok(/agent_id NOT IN/.test(body), '没把跳过名单用在查询条件里');
});

t('不能引用后面才声明的 REVIEWER_AGENTS（TDZ 防线）', () => {
  const body = cleanupBody();
  // 这个函数定义在 934 行，REVIEWER_AGENTS 在 8600 行之后。
  // 现在实际调用发生在启动回调里不会炸，但挪到更早的初始化阶段就是 TDZ。
  assert.ok(!/\.\.\.REVIEWER_AGENTS/.test(body),
    'spread 引用了后声明的 REVIEWER_AGENTS，有 TDZ 风险');
  assert.ok(/skipReviewAgents\s*=\s*\[/.test(body), '应改用字面量声明跳过名单');
});

t('只处理近期任务，不批量污染历史数据', () => {
  const body = cleanupBody();
  // dev 库里有 30 多个 10~11 月的历史任务卡在这个状态（旧代码遗留），
  // 无条件批量打标只会污染用户的历史视图。
  assert.ok(/updated_at\s*>=\s*DATE_SUB\(NOW\(\), INTERVAL 2 HOUR\)/.test(body),
    '缺少时间窗口，会把几十个历史任务一起标成「审核未完成」');
});

t('执行中断与审核中断要分开处理（文案不能共用）', () => {
  const body = cleanupBody();
  assert.ok(/execNote/.test(body) && /reviewNote/.test(body),
    '两类中断应各有各的文案');
  // 审核中断的交付物已经生成好了，让用户重跑一遍生成纯属浪费（实测一次 4~20 分钟）
  assert.ok(/交付物已生成但未经审核/.test(body),
    '审核中断的文案没说清「东西已经生成好了」');
  // 不能把 review_passed 写成 false —— 那个含义是「审了但没过」
  assert.ok(!/review_passed\s*=\s*(false|0)/.test(body),
    'review_passed 被写成 false，会被误读成「审了但没过」');
});

t('详情接口必须从 DB 补 error（否则中断说明丢失）', () => {
  // 内存快照可能是重启前重建的、error 为空；详情接口若不从 DB 补，
  // 用户看到「completed + 3 个交付物」却不知道这批产物没过审核。
  const idx = SERVER.indexOf("app.get('/api/tasks/:id'");
  assert.ok(idx > 0, '找不到详情接口');
  const body = SERVER.slice(idx, idx + 6000);
  assert.ok(/SELECT[^']*\berror\b[^']*FROM tasks/.test(body),
    'DB 补查语句没有取 error 列');
  assert.ok(/if \(r\.error && !task\.error\) task\.error = r\.error/.test(body),
    '取到了 error 但没回填到任务对象');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
