/**
 * 前端实时信息输出链路回归（2026-12-08）
 *
 * 用户反馈「dashboard 的实时信息输出总感觉有问题」。审计后确认三处真缺陷：
 *
 * 1. 阶段事件完全不渲染
 *    task_started / task_progress / workflow_started / workflow_phase / workflow_step
 *    这几个分支只给局部变量 `message` 赋值，而 message 的唯一消费方是
 *    realtimeLogs —— 那个数组在整个前端没有任何组件渲染（grep 零命中）。
 *    结果后端明明发了「正在分析任务」「正在加载专业Skills」「已按审核意见局部改写，
 *    N 条用例」，Dashboard 面板上一条都看不到；用户点的任务从创建到出结果之间界面静止。
 *
 * 2. 消息时间戳用的是「浏览器收到帧的时刻」而不是事件发生时间
 *    25 个分支写死 new Date().toISOString()。在流式 chunk 刷屏导致主线程排队、
 *    断线重连重放、历史时间线重放三种情况下都会错位；
 *    而后端 broadcast 又从不统一补 timestamp（只有 53 处调用点手动写），
 *    前端拿不到真实时间。时间戳同时是 insertMessagesByTime 的排序依据，错位会让顺序也乱。
 *
 * 3. 排序用裸 new Date() 解析历史时间
 *    历史重放的 createdAt 是 MySQL 北京墙钟（无时区标记），
 *    裸 new Date() 按浏览器本地时区解释，在 UTC 机器上整体偏 8 小时，
 *    旧消息被排到最新消息上面。项目里早有 parseServerTime 专门处理这件事，排序处没用。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
const STORE = fs.readFileSync(path.join(backendDir, '../frontend/src/stores/main.ts'), 'utf8');
const TIMELINE = fs.readFileSync(path.join(backendDir, 'database/task-timeline-dao.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(backendDir, 'server.js'), 'utf8');

let pass = 0, fail = 0;
const pending = [];
function t(name, fn) {
  pending.push((async () => {
    try { await fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name} :: ${e.message}`); }
  })());
}

/** 取 handleRealtimeEvent 函数体（用 addRealtimeLog 作语义结束标记，避免固定窗口） */
function realtimeBody() {
  const start = STORE.indexOf('function handleRealtimeEvent');
  assert.ok(start > 0, '找不到 handleRealtimeEvent');
  const end = STORE.indexOf('addRealtimeLog({', start);
  assert.ok(end > start, '找不到 handleRealtimeEvent 结束标记');
  return STORE.slice(start, end);
}

/** 取某个 case 分支的代码块（到下一个 case 或 switch 结束） */
function caseBlock(type) {
  const body = realtimeBody();
  const start = body.indexOf(`case '${type}'`);
  assert.ok(start > 0, `找不到 case '${type}'`);
  const rest = body.slice(start + 1);
  const next = rest.search(/\n      case '|\n      default:/);
  return next > 0 ? body.slice(start, start + 1 + next) : body.slice(start);
}

console.log('\n=== 阶段事件必须写进面板 ===');

for (const type of ['task_started', 'task_progress', 'workflow_started', 'workflow_phase', 'workflow_step']) {
  t(`case '${type}' 调用 writeMsg（不再只赋值给 realtimeLogs）`, () => {
    const block = caseBlock(type);
    assert.ok(/writeMsg\(/.test(block),
      `${type} 没有写面板 → 界面看不到该过程信息（realtimeLogs 无 UI 消费方）`);
  });
}

t('realtimeLogs 仍然没有组件消费（确认问题前提没变）', () => {
  // 如果将来有人把 realtimeLogs 接到界面上，这条会失败，提示重新评估
  const views = fs.readFileSync(path.join(backendDir, '../frontend/src/components/DashboardChatPanel.vue'), 'utf8');
  const dash = fs.readFileSync(path.join(backendDir, '../frontend/src/views/DashboardView.vue'), 'utf8');
  assert.ok(!/realtimeLogs/.test(views) && !/realtimeLogs/.test(dash),
    'realtimeLogs 已被渲染，需重新评估「只赋值不渲染」的判断');
});

console.log('\n=== 时间戳用事件真实时间 ===');

t('handleRealtimeEvent 不再用接收时刻当消息时间', () => {
  // 先剥掉注释再匹配：本次修复的说明文字里本身就引用了 `timestamp: new Date()...`，
  // 不剥会把注释当成代码，制造假失败。
  const code = realtimeBody()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const bad = code.match(/timestamp: new Date\(\)\.toISOString\(\)/g) || [];
  assert.equal(bad.length, 0,
    `仍有 ${bad.length} 处用接收时间；应统一用 eventTime（事件自带 timestamp）`);
});

t('定义了 eventTime 且优先取事件 timestamp', () => {
  const body = realtimeBody();
  assert.ok(/const eventTime = data\?\.timestamp \|\| data\?\.createdAt \|\| timestamp/.test(body),
    '缺少 eventTime 定义或优先级不对');
});

t('后端 broadcast 统一兜底补 timestamp', () => {
  assert.ok(/if \(!message\.timestamp\) \{[\s\S]{0,120}timestamp: new Date\(\)\.toISOString\(\)/.test(SERVER),
    'broadcast 没有统一补 timestamp，没手写该字段的事件前端只能退回接收时间');
});

console.log('\n=== 历史重放与实时口径一致 ===');

t('时间线重放覆盖 task_started / task_progress', () => {
  const start = STORE.indexOf('function timelineEventToMessage');
  assert.ok(start > 0);
  const end = STORE.indexOf("\n  function ", start + 10);
  const body = STORE.slice(start, end > start ? end : start + 6000);
  assert.ok(/case 'task_started'/.test(body), '重放缺少 task_started → 刷新后该消息消失');
  assert.ok(/case 'task_progress'/.test(body), '重放缺少 task_progress → 刷新后进度消息消失');
});

t('task_progress 进时间线白名单（实时可见则刷新也要可见）', () => {
  const setStart = TIMELINE.indexOf('RECORD_EVENT_TYPES = new Set([');
  const setEnd = TIMELINE.indexOf(']);', setStart);
  const wl = TIMELINE.slice(setStart, setEnd);
  assert.ok(/'task_progress'/.test(wl), 'task_progress 未落盘 → 实时有、刷新没');
  assert.ok(/'task_started'/.test(wl), 'task_started 未落盘');
});

t('排序走 parseServerTime 而不是裸 new Date', () => {
  const start = STORE.indexOf('function insertMessagesByTime');
  assert.ok(start > 0);
  const end = STORE.indexOf('\n  }', start) + 4;
  const body = STORE.slice(start, end);
  assert.ok(/parseServerTime\(m\?\.timestamp\)/.test(body), '排序未使用 parseServerTime');
  assert.ok(!/new Date\(m\.timestamp\)\.getTime\(\)/.test(body), '仍在用裸 new Date 解析历史时间');
});

t('main.ts 已导入 parseServerTime', () => {
  assert.ok(/import \{ parseServerTime \} from '@\/utils\/time'/.test(STORE), '缺少 import');
});

await Promise.all(pending);
console.log(`\n实时信息输出回归：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
