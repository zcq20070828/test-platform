/**
 * 完成提示与审核结论的先后顺序回归（2026-12-09）
 *
 * 用户反馈：面板里「任务完成」出现在「审核结果」之前，看起来像审核发生在完成之后。
 *
 * 根因不在后端广播顺序（后端确实是 task_review_passed → task_completed），
 * 而在前端 task_completed 处理：
 *   · 它把 `任务 <id> 完成` 写进 **流式消息** 的正文头部，而流式消息是
 *     agent_stream_start 时创建的，位置在「审核开始 / 审核完成 / 审核通过」之前；
 *   · 它还覆盖了 task_review_passed 已写好的交付物消息正文，
 *     把「AI审核通过 + 评分」替换成「任务完成 + 摘要」——结论直接消失。
 *
 * 修复后的顺序必须是：
 *   审核开始 → 审核完成×N → 审核结论 → 交付物 → 任务完成（最后一条）
 *
 * 这里做源码级锚定（前端 store 是单文件，状态耦合重，单独抽纯函数收益不大）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const storeSrc = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'stores', 'main.ts'), 'utf8');

/** 取 handleRealtimeEvent 中某个 case 分支的源码 */
function caseBody(name) {
  const start = storeSrc.indexOf(`case '${name}':`);
  assert.ok(start > 0, `找不到 case ${name}`);
  // 下一个同级 case 作为边界
  const rest = storeSrc.slice(start + 10);
  const next = rest.search(/\n\s{6}case '/);
  return storeSrc.slice(start, start + 10 + (next > 0 ? next : rest.length));
}

test('task_completed：流式消息只放正文，不再加「任务完成」前缀', () => {
  const body = caseBody('task_completed');
  // 必须用完整正文覆盖
  assert.match(body, /streamAgentMsg\.content = summarizeTaskOutput\(taskOutput\)/);
  // 不允许再出现「completionHeader + 摘要」这种写法
  assert.equal(
    /streamAgentMsg\.content = `\$\{completionHeader\}/.test(body),
    false,
    '流式消息仍带完成前缀，会排在审核结论之前',
  );
});

test('task_completed：完成提示是独立一条 task-completed-<taskId>', () => {
  const body = caseBody('task_completed');
  assert.match(body, /const completionMsgId = `task-completed-\$\{taskData\.id\}`/);
  // 写入必须发生在交付物消息之后
  const iOutput = body.indexOf('const existingMsgId')
  const iCompletion = body.indexOf('existingCompletion')
  assert.ok(iOutput > 0 && iCompletion > iOutput, '完成提示没有排在交付物之后');
});

test('task_completed：不覆盖已存在的审核结论正文', () => {
  const body = caseBody('task_completed');
  // existingMsg 分支只补 artifacts，正文仅在为空时补
  assert.match(body, /if \(!String\(existingMsg\.content \|\| ''\)\.trim\(\)\)/);
  // 不允许无条件把 completionHeader 写进交付物消息
  assert.equal(
    /existingMsg\.content = `\$\{completionHeader\}/.test(body),
    false,
    '交付物消息正文被完成前缀覆盖',
  );
});

test('task_review_passed：审核结论单独成条且必定写入', () => {
  const body = caseBody('task_review_passed');
  assert.match(body, /eventMsgId\('review-verdict'/);
  // 结论写入不能被 artifacts 条件包住
  const iVerdict = body.indexOf("eventMsgId('review-verdict'")
  const iArtifacts = body.indexOf('const taskArtifacts = userFacingArtifacts(data.artifacts)')
  assert.ok(iVerdict > 0 && iArtifacts > iVerdict, '审核结论应在交付物之前写入且与 artifacts 无关');
  // 交付物消息不再复述审核结论，避免覆盖后结论丢失
  assert.equal(
    /content: `\$\{message\}\$\{artifactMsgs\}`/.test(body),
    false,
    '交付物消息仍把审核结论并入正文',
  );
});

test('ensureTaskDeliverable：兜底链路同样把完成提示单独成条', () => {
  const start = storeSrc.indexOf('async function ensureTaskDeliverable')
  const end = storeSrc.indexOf('/**\n   * 时间线事件 → 聊天消息', start)
  assert.ok(start > 0 && end > start)
  const body = storeSrc.slice(start, end)
  assert.match(body, /const completionMsgId = `task-completed-\$\{taskId\}`/)
  assert.equal(
    /content = `\$\{header\}\\n\\n/.test(body),
    false,
    '兜底链路的交付物消息仍带完成前缀',
  )
});
