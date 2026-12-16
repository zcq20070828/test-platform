/**
 * 审核重试的定点修复期不能静默 + reviewing 状态要能看懂（2026-12-16）
 *
 * 现场：dev 任务 cd275f1f 从 18:05:26 跑到 18:20:02（15 分钟，最终 68/76/72 通过），
 * 用户看到的是「长时间停在 reviewing、实时信息没继续输出」。
 * 时间线还原（task_timeline_events）：
 *   18:11:20 第 1 轮审核未通过 → task_review_retry
 *   18:15:14 才出现下一条 task_progress —— 中间 234 秒完全静默
 *   18:16:21 第 2 轮审核未通过 → task_review_retry
 *   18:18:40 才出现下一条 task_progress —— 中间 139 秒完全静默
 * 两段静默都在「外科式定点修复 applyReviewIssueSurgicalRepair」里：
 * 分批串行调 callDeepSeekRewrite（非流式），期间不广播任何事件。
 *
 * 另一处：任务列表 getStatusText 没有 reviewing 条目，界面直接显示英文
 * 「reviewing」；task_progress 事件还会把本地 task.status 从 reviewing 写回 running。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const TIMELINE_DAO = fs.readFileSync(path.join(ROOT, 'backend', 'database', 'task-timeline-dao.js'), 'utf8');
const STORE = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'stores', 'main.ts'), 'utf8');
const TASKS_VIEW = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'TasksView.vue'), 'utf8');
const TYPES = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'types', 'index.ts'), 'utf8');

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

console.log('=== 审核重试修复进度可见性 + reviewing 状态展示 单元测试 ===');

/** 取 applyReviewIssueSurgicalRepair 函数体 */
function surgicalRepairBody() {
  const start = SERVER.indexOf('async function applyReviewIssueSurgicalRepair');
  assert.ok(start > 0, '找不到 applyReviewIssueSurgicalRepair');
  const end = SERVER.indexOf('\nasync function executeTaskWithReview', start);
  return SERVER.slice(start, end > start ? end : start + 10000);
}

t('外科式修复按批广播 review_repair_progress（不再整段静默）', () => {
  const body = surgicalRepairBody();
  assert.ok(/type: 'review_repair_progress'/.test(body), '修复批次没有广播进度事件');
  assert.ok(/reportRepairProgress\(batchNo, batchOk\)/.test(body), '批次结束后没有调上报');
  assert.ok(/reportRepairProgress\(/.test(body), '缺少每批进度上报函数');
  // 进度带批次计数，前端才能显示「3/5 批」
  assert.ok(/done: batchesDone/.test(body) && /total: totalBatches/.test(body),
    '进度事件缺 done/total 计数');
  // 开始也要给一条，否则第一批跑 2 分钟仍然静默
  assert.ok(/正在按审核意见定点修复/.test(body), '修复开始时没有先广播一条进度');
});

t('修复进度事件带 taskId / attempt，前端能按轮次原地更新', () => {
  const body = surgicalRepairBody();
  const idx = body.indexOf("type: 'review_repair_progress'");
  const block = body.slice(idx, idx + 500);
  assert.ok(/taskId: task\.id/.test(block), '缺 taskId');
  assert.ok(/attempt: repairAttempt/.test(block), '缺 attempt 轮次');
  assert.ok(/options\.attempt|attempt: repairAttempt/.test(body), '函数没有接收 attempt 参数');
  assert.ok(/applyReviewIssueSurgicalRepair\(task, allFeedbackIssues, \{ userId, attempt: retryCount \}\)/.test(SERVER),
    '调用处没有传 attempt: retryCount');
});

t('review_repair_progress 进时间线白名单（刷新后能回放）', () => {
  assert.ok(/'review_repair_progress'/.test(TIMELINE_DAO), '未落盘 → 实时有、刷新没');
});

t('前端实时链路渲染 review_repair_progress（同一轮原地更新一条）', () => {
  assert.ok(/case 'review_repair_progress': \{/.test(STORE), '实时链路没有该事件分支');
  const idx = STORE.indexOf("case 'review_repair_progress': {");
  const block = STORE.slice(idx, idx + 900);
  assert.ok(/review-repair-progress-\$\{data\.taskId \|\| ''\}-a\$\{data\.attempt \?\? 0\}/.test(block),
    '消息 id 没按任务+轮次固定，会导致刷屏而不是原地更新');
  assert.ok(/writeMsg\(/.test(block), '没有写进消息面板');
  assert.ok(/existingRp\.content = rpContent/.test(block), '没有原地更新已有消息');
});

t('前端时间线重放也覆盖 review_repair_progress', () => {
  assert.ok(/case 'review_repair_progress':/.test(STORE), '重放缺该分支 → 刷新后修复进度消失');
  const idx = STORE.indexOf("case 'review_repair_progress':");
  const block = STORE.slice(idx, idx + 400);
  assert.ok(/tl-review-repair-progress/.test(block), '重放消息 id 不符合时间线命名');
});

t('任务列表把 reviewing 显示为「审核中」而不是英文', () => {
  const idx = TASKS_VIEW.indexOf('function getStatusText');
  assert.ok(idx > 0, '找不到 getStatusText');
  const block = TASKS_VIEW.slice(idx, idx + 400);
  assert.ok(/reviewing:\s*'审核中'/.test(block), 'getStatusText 缺 reviewing 条目，界面会显示英文 reviewing');
  const typeIdx = TASKS_VIEW.indexOf('function getStatusType');
  const typeBlock = TASKS_VIEW.slice(typeIdx, typeIdx + 300);
  assert.ok(/reviewing:\s*'warning'/.test(typeBlock), 'reviewing 状态颜色缺失');
});

t('状态筛选与统计包含 reviewing', () => {
  assert.ok(/<el-option label="审核中" value="reviewing" \/>/.test(TASKS_VIEW),
    '状态筛选下拉缺「审核中」');
  const statIdx = TASKS_VIEW.indexOf('const statusStats = computed');
  const statBlock = TASKS_VIEW.slice(statIdx, statIdx + 500);
  assert.ok(/t\.status === 'running' \|\| t\.status === 'reviewing'/.test(statBlock),
    '「执行中」统计没有把 reviewing 算进去');
});

t('TaskStatus 类型包含 reviewing', () => {
  assert.ok(/export type TaskStatus = 'pending' \| 'running' \| 'reviewing' \| 'completed' \| 'failed' \| 'cancelled'/.test(TYPES),
    'TaskStatus 类型缺 reviewing');
});

t('task_progress 不会把 reviewing 打回 running', () => {
  // 时间线重放也有 case 'task_progress'，要取实时链路那处（最后一次出现）
  const idx = STORE.lastIndexOf("case 'task_progress': {");
  assert.ok(idx > 0, '找不到实时 task_progress 分支');
  const block = STORE.slice(idx, idx + 700);
  assert.ok(/if \(task\.status !== 'reviewing'\) task\.status = 'running'/.test(block),
    'task_progress 仍无条件把状态写成 running → 界面从「审核中」退回「执行中」');
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
