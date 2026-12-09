/**
 * 时间线切片往返测试（真库）
 *
 * 验证：超长事件切片落盘后，getTaskTimeline 能拼回逐字节一致的原 JSON。
 * 这是「不截断内容」的硬约束——截断会让审核回溯/时间线重放拿到残缺数据。
 *
 * ⚠️ 必须在 import db.js 之前定库名：db.js 的兜底是生产库 `test_platform`，
 * 而本测试会写入事件行，绝不能落到生产库。动态 import 保证赋值先于连接池创建。
 */
if (!process.env.DB_NAME) process.env.DB_NAME = 'test_platform_dev';
if (!/^test_platform_dev/.test(process.env.DB_NAME)) {
  throw new Error(`拒绝在非 dev 库上运行时间线写入测试：DB_NAME=${process.env.DB_NAME}`);
}
const { query } = await import('../database/db.js');
const { appendTimelineEvent, getTaskTimeline } = await import('../database/task-timeline-dao.js');

const taskId = `timeline-chunk-test-${Date.now()}`;
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

// 构造 900KB 级别的真实形态负载
const bigResult = 'R'.repeat(150000);
const payload = {
  type: 'task_completed',
  taskId,
  task: {
    id: taskId,
    status: 'completed',
    result: bigResult,
    input: 'I'.repeat(80000),
    skillExecutions: Array.from({ length: 5 }, (_, i) => ({
      skillId: `skill-${i}`,
      args: 'A'.repeat(5000),
      result: `S${i}`.repeat(30000),
    })),
  },
};
const expected = JSON.stringify(payload);
console.log(`payload ${expected.length} 字符（> 200000 上限，应切片）`);

try {
  const seq = await appendTimelineEvent({ taskId, type: 'task_completed', payload });
  ok('appendTimelineEvent 返回 seq', seq !== null, `seq=${seq}`);

  // 库里应是多条 chunk 行
  const rows = await query(
    'SELECT seq, type, CHAR_LENGTH(payload) AS len FROM task_timeline_events WHERE task_id = ? ORDER BY seq',
    [taskId],
  );
  ok('库里记录数 > 1（已切片）', rows.length > 1, `rows=${rows.length}`);
  ok('每条 type 带 #chunk 后缀', rows.every((r) => /#chunk\d+$/.test(r.type)), JSON.stringify(rows.map(r => r.type)));
  ok('单行不超上限', rows.every((r) => Number(r.len) <= 210000), JSON.stringify(rows.map(r => r.len)));

  // 读回来应拼成一条，且内容逐字节一致
  const events = await getTaskTimeline(taskId, { limit: 500 });
  ok('读回逻辑事件数 = 1', events.length === 1, `got ${events.length}`);
  const ev = events[0] || {};
  ok('type 还原为 task_completed', ev.type === 'task_completed', ev.type);
  ok('seq 取首片', Number(ev.seq) === Number(seq), `ev.seq=${ev.seq} seq=${seq}`);
  ok('result 完整无截断', ev.payload?.task?.result === bigResult,
    `len=${ev.payload?.task?.result?.length}`);
  ok('skillExecutions 完整', JSON.stringify(ev.payload?.task?.skillExecutions) === JSON.stringify(payload.task.skillExecutions));
  ok('整体 JSON 一致', JSON.stringify(ev.payload) === expected);

  // 短事件走单条路径，不应被切片
  const smallTaskId = `${taskId}-small`;
  const smallPayload = { type: 'task_started', taskId: smallTaskId, foo: 'bar' };
  await appendTimelineEvent({ taskId: smallTaskId, type: 'task_started', payload: smallPayload });
  const smallRows = await query('SELECT type FROM task_timeline_events WHERE task_id = ?', [smallTaskId]);
  ok('短事件单条落盘', smallRows.length === 1 && smallRows[0].type === 'task_started', JSON.stringify(smallRows));
  const smallEvents = await getTaskTimeline(smallTaskId);
  ok('短事件读回一致', JSON.stringify(smallEvents[0]?.payload) === JSON.stringify(smallPayload));

  const count = await query('SELECT COUNT(*) AS n FROM task_timeline_events WHERE task_id = ?', [smallTaskId]);
  ok('countTaskTimeline 可用', Number(count[0].n) === 1);

  // 清理
  await query('DELETE FROM task_timeline_events WHERE task_id IN (?, ?)', [taskId, smallTaskId]);
} catch (e) {
  fail++;
  console.log('  FAIL 异常:', e.message);
  try { await query('DELETE FROM task_timeline_events WHERE task_id IN (?, ?)', [taskId, `${taskId}-small`]); } catch {}
}

console.log(`\n时间线切片测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
