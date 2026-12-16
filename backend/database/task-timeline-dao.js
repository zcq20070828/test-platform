/**
 * 任务时间线 DAO（2026-11-11）
 *
 * 解决的问题：门禁结果、三个审核员的评分、定向修复轮次这些「过程信息」
 * 只由前端写进内存数组，任务结束或刷新后全部丢失，用户看到的就是
 * 「实时信息不完整」。数据其实一直在库里（task_review_results、
 * task_quality_metrics），但没有任何接口按时间顺序把它们读回来。
 *
 * 这张表补的是「事件流」这一层：把任务级过程事件按 seq 落盘，刷新后重放。
 *
 * 写入策略：
 *   - 只记录白名单里的事件类型（见 RECORD_EVENT_TYPES），流式 chunk 这类高频事件不记；
 *   - 单条负载上限 MAX_PAYLOAD_BYTES，超出截断并记录原长度；
 *   - 失败只 warn 不抛，时间线是附属能力，不能因为它让主流程失败。
 */
import { query } from './db.js';

/** 需要落盘的事件类型（任务级过程信息，刷新后要能复原的那部分） */
export const RECORD_EVENT_TYPES = new Set([
  'task_started',
  // 阶段进度（2026-12-08）：前端现在会把「正在分析任务 / 正在加载 Skills /
  // 已按审核意见局部改写」这类可读文案写进面板。既然实时能看到，
  // 刷新后也必须能复原，否则「实时有、刷新没」会让用户以为信息丢了。
  // 只落有 message 的（appendTimelineEvent 的调用点在 broadcast 里统一过滤高频 chunk）。
  'task_progress',
  'agent_started',
  'agent_completed',
  'agent_rejected',
  'agent_skill_result',
  'case_quality_gate',
  'case_quality_repair',
  'case_quality_repair_progress',
  'review_repair_progress',
  'rule_quality_gate',
  'task_review_started',
  'reviewer_started',
  'reviewer_completed',
  'reviewer_failed',
  'task_review_failed',
  'task_review_retry',
  'task_review_exhausted',
  'task_review_passed',
  'step_passed',
  'step_failed',
  'step_review_completed',
  'task_completed',
  'task_error',
  'task_cancelled',
]);

/** 单条事件负载上限（字符）。审核输出一般 4~6KB，给足冗余但挡住异常膨胀 */
const MAX_PAYLOAD_CHARS = 200_000;

/**
 * 每个任务一条写入队列
 *
 * broadcast 是同步函数，一个任务在一次工具循环里会连续推好几条事件
 * （agent_skill_result ×3、case_quality_gate ×2…），它们几乎同时到达。
 * 如果各自独立算 seq，会全部 SELECT 到同一个值然后撞唯一键——
 * 实测并发 20 条只成功 9 条，剩下的被丢掉，时间线就缺事件。
 *
 * 所以按 taskId 串成 Promise 链：同一任务的写入严格串行，
 * seq 永远算在「上一条已提交之后」，不会互相覆盖。
 */
const taskWriteQueues = new Map();

/** 把一次写入排到该任务队的尾端 */
function enqueue(taskId, job) {
  const prev = taskWriteQueues.get(taskId) || Promise.resolve();
  const next = prev.then(job, job).catch(() => null);
  taskWriteQueues.set(taskId, next);
  // 队列跑完就清理，避免长期运行的进程累积 key
  next.finally(() => {
    if (taskWriteQueues.get(taskId) === next) taskWriteQueues.delete(taskId);
  });
  return next;
}

async function insertEvent(taskId, type, agentId, text, originalSize) {
  try {
    const rows = await query(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM task_timeline_events WHERE task_id = ?',
      [taskId],
    );
    const seq = Number(rows[0]?.nextSeq) || 1;
    await query(
      `INSERT INTO task_timeline_events (task_id, seq, type, agent_id, payload, original_size)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [taskId, seq, type, agentId, text, originalSize],
    );
    return seq;
  } catch (e) {
    // 表不存在（未跑迁移）或多进程撞唯一键都只 warn，不影响主流程
    console.warn(`[Timeline] 事件落盘失败 ${type}/${taskId}: ${e.message}`);
    return null;
  }
}

/**
 * 追加一条时间线事件
 *
 * ⚠️ 不要改回 `INSERT ... SELECT MAX(seq)+1 FROM 本表` 的写法：
 * MariaDB 并发下会报 `Failed to read auto-increment value from storage engine`，
 * 事件被静默丢弃（实测 12 条时间线里少了 reviewer-1/reviewer-2 的「开始审核」）。
 *
 * 超长负载按「切片」处理，不做内容截断：
 * payload 列是 mediumtext（16MB），绝大多数事件一条就够；一旦单条 JSON 超过
 * MAX_PAYLOAD_CHARS，就切成多条 `type#chunk` 记录（同一 seq 连续的 chunkIndex），
 * 读取时（getTaskTimeline）自动按 chunkIndex 拼回完整 JSON。
 * 为什么不能像以前那样截断：task_completed 单条实测 937KB，截到 5 万字符
 * 会把 result/skillExecutions 切掉大半，前端重放时间线和审核回溯都拿不到
 * 完整内容——和「输入文档超长」是同一类问题，靠切片而不是靠丢弃。
 *
 * @param {Object} input
 * @param {string} input.taskId
 * @param {string} input.type
 * @param {string} [input.agentId]
 * @param {Object} input.payload - 原始事件对象
 * @returns {Promise<number|null>} 写入的 seq（首片 seq），失败返回 null
 */
export async function appendTimelineEvent({ taskId, type, agentId = null, payload }) {
  if (!taskId || !type) return null;

  let text = '';
  let originalSize = 0;
  try {
    text = JSON.stringify(payload || {});
    originalSize = text.length;
  } catch (_) {
    return null;
  }

  // 单条不超限：原样一条落盘（最常见路径）
  if (text.length <= MAX_PAYLOAD_CHARS) {
    return enqueue(taskId, () => insertEvent(taskId, type, agentId, text, originalSize));
  }

  // 超长：切片。切成 N 段，每段作为一条 type#chunk<i> 事件连续写入，
  // 段内是原始 JSON 的字符串片段（整体仍可被 JSON.parse 还原）。
  const chunks = [];
  for (let i = 0; i < text.length; i += MAX_PAYLOAD_CHARS) {
    chunks.push(text.slice(i, i + MAX_PAYLOAD_CHARS));
  }
  console.log(`[Timeline] 事件 ${type}/${taskId} 单条 ${text.length} 字符，切片为 ${chunks.length} 段落盘`);
  return enqueue(taskId, async () => {
    let firstSeq = null;
    for (let i = 0; i < chunks.length; i++) {
      const chunkPayload = JSON.stringify({
        _chunk: true,
        _chunkIndex: i,
        _chunkTotal: chunks.length,
        _originalType: type,
        data: chunks[i],
      });
      const seq = await insertEvent(
        taskId,
        `${type}#chunk${i}`,
        agentId,
        chunkPayload,
        i === 0 ? originalSize : null,
      );
      if (i === 0) firstSeq = seq;
    }
    return firstSeq;
  });
}

/**
 * 读取任务时间线
 *
 * 超长事件是切片落盘的（type#chunk0/1/…），这里按 chunkTotal 自动拼回原文
 * 再 JSON.parse，所以调用方看到的仍是「一条完整事件」，与切片前完全一致。
 *
 * @param {string} taskId
 * @param {Object} [options]
 * @param {number} [options.limit=200]
 * @param {number} [options.afterSeq=0]
 * @returns {Promise<Array<{seq:number,type:string,agentId:string|null,payload:object,createdAt:string}>>}
 */
export async function getTaskTimeline(taskId, { limit = 200, afterSeq = 0 } = {}) {
  if (!taskId) return [];
  const max = Math.max(1, Math.min(500, Number(limit) || 200));
  try {
    const rows = await query(
      `SELECT seq, type, agent_id, payload, created_at
         FROM task_timeline_events
        WHERE task_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
      [taskId, Number(afterSeq) || 0, max],
    );
    // 先解析每条，把切片段暂存起来，遇到最后一片再合并成完整事件
    const events = [];
    const pendingChunks = new Map(); // originalType -> { parts: [], meta }
    for (const r of rows) {
      let payload = null;
      try { payload = r.payload ? JSON.parse(r.payload) : {}; } catch (_) { payload = { _raw: true }; }

      if (payload && payload._chunk === true && typeof payload.data === 'string') {
        const origType = payload._originalType || String(r.type).replace(/#chunk\d+$/, '');
        const bucket = pendingChunks.get(origType) || { parts: [], first: r };
        bucket.parts[Number(payload._chunkIndex) || 0] = payload.data;
        // 记下首片 seq/createdAt（与写入顺序一致）
        if ((Number(payload._chunkIndex) || 0) === 0) bucket.first = r;
        pendingChunks.set(origType, bucket);
        if (bucket.parts.length === Number(payload._chunkTotal)) {
          let merged = {};
          try { merged = JSON.parse(bucket.parts.join('')); } catch (_) { merged = { _raw: true, _chunkJoinFailed: true }; }
          events.push({
            seq: Number(bucket.first.seq),
            type: origType,
            agentId: bucket.first.agent_id,
            payload: merged,
            createdAt: bucket.first.created_at,
          });
          pendingChunks.delete(origType);
        }
        continue;
      }

      // 兼容老数据：旧版截断留下了 _truncated 标记，原样返回
      events.push({
        seq: Number(r.seq),
        type: r.type,
        agentId: r.agent_id,
        payload,
        createdAt: r.created_at,
      });
    }
    // 不完整的切片组（查询窗口恰好切断）也返回首片摘要，避免静默丢失
    for (const [origType, bucket] of pendingChunks) {
      events.push({
        seq: Number(bucket.first.seq),
        type: origType,
        agentId: bucket.first.agent_id,
        payload: { _incompleteChunk: true, _chunkGot: bucket.parts.length },
        createdAt: bucket.first.created_at,
      });
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  } catch (e) {
    console.warn(`[Timeline] 读取失败 ${taskId}: ${e.message}`);
    return [];
  }
}

/** 某个任务的事件条数（用于前端判断是否需要重放） */
export async function countTaskTimeline(taskId) {
  try {
    const rows = await query('SELECT COUNT(*) AS n FROM task_timeline_events WHERE task_id = ?', [taskId]);
    return Number(rows[0]?.n) || 0;
  } catch (_) {
    return 0;
  }
}

export default {
  RECORD_EVENT_TYPES,
  appendTimelineEvent,
  getTaskTimeline,
  countTaskTimeline,
};
