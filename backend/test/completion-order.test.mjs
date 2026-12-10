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

/** 从 store 里抠出 completionHeadline（纯函数，去类型后可直接执行） */
function loadCompletionHeadline() {
  const start = storeSrc.indexOf('function completionHeadline')
  assert.ok(start > 0, '找不到 completionHeadline')
  let depth = 0
  let end = -1
  for (let i = storeSrc.indexOf('{', start); i < storeSrc.length; i += 1) {
    if (storeSrc[i] === '{') depth += 1
    else if (storeSrc[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break } }
  }
  assert.ok(end > start, 'completionHeadline 解析失败')
  const code = storeSrc.slice(start, end)
    .replace(/:\s*any/g, '')
    .replace(/\)\s*:\s*string\s*\{/, ') {')
  return new Function(`${code}; return completionHeadline;`)()
}

/**
 * 生产任务 5fc4d268（2026-12-09）：审核 4 轮全失败，任务状态 completed（交付物保留），
 * 面板最后一条仍是「任务 xxx 完成」，用户读成「审核通过」。
 */
test('完成文案按审核结论区分：failed / veto / inconclusive / 执行失败', () => {
  const headline = loadCompletionHeadline()
  const failed = headline({ id: 'CE-1', status: 'completed', reviewVerdict: 'failed' })
  assert.match(failed, /AI 审核未通过/, `审核失败仍写完成：${failed}`)
  assert.ok(!/完成/.test(failed), `不该出现「完成」：${failed}`)

  const veto = headline({ id: 'CE-2', status: 'completed', reviewVerdict: 'veto' })
  assert.match(veto, /一票否决/, `否决没体现：${veto}`)

  const inconclusive = headline({ id: 'CE-3', status: 'completed', reviewVerdict: 'inconclusive' })
  assert.match(inconclusive, /未经 AI 审核|人工复核/, `未审核没体现：${inconclusive}`)

  const execFailed = headline({ id: 'CE-4', status: 'failed', error: 'boom' })
  assert.match(execFailed, /执行失败/, `执行失败没体现：${execFailed}`)

  const passed = headline({ id: 'CE-5', status: 'completed', reviewVerdict: 'passed' })
  assert.match(passed, /完成/, `通过的任务应显示完成：${passed}`)

  // 老任务没有 verdict、reviewPassed=false 时按未通过处理
  const legacy = headline({ id: 'CE-6', status: 'completed', reviewPassed: false })
  assert.match(legacy, /AI 审核未通过/, `老任务未通过没识别：${legacy}`)
})

test('三条收尾链路都用 completionHeadline（不再硬编码「任务 xxx 完成」）', () => {
  const body = caseBody('task_completed')
  assert.match(body, /const completionHeader = completionHeadline\(taskData\)/)
  // 轮询兜底
  const start = storeSrc.indexOf('async function ensureTaskDeliverable')
  const end = storeSrc.indexOf('/**\n   * 时间线事件 → 聊天消息', start)
  assert.match(storeSrc.slice(start, end), /const header = completionHeadline\(\{/)
  // 历史恢复
  assert.match(storeSrc, /content: `\$\{completionHeadline\(\{ \.\.\.task, id: taskId \}\)\}/)
})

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

/**
 * 审核期间状态必须是 reviewing（2026-12-10）
 *
 * 现场：任务 f43ba66b 界面先出现「任务 xxx 完成」(15:40:04)，
 * 紧接着才是「AI质量审核-1/2 仍在审核」(15:40:41)，顺序完全反了。
 *
 * 根因与 2026-12-09 那次不同：那次是前端把完成文案写进早于审核的消息里；
 * 这次是**后端状态**没表达「还在审」——executeTaskAsync 执行一成功就写 completed
 * 并落库，前端 ensureTaskDeliverable 每 2.5 秒轮询 /api/tasks/:id，
 * 一看 completed 就写完成提示，而此时审核还没开始。
 * tasks.status 的 ENUM 里本来就有 reviewing，但代码只查不写。
 */
const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

test('后端：executeTaskAsync 在「要审核」时落 reviewing，不是 completed', () => {
  const start = serverSrc.indexOf('async function executeTaskAsync');
  assert.ok(start > 0, '找不到 executeTaskAsync');
  const body = serverSrc.slice(start, start + 40000);
  assert.match(body, /const willReview = task\.__willReview === true/, '没有区分是否要审核');
  assert.match(body, /task\.status = willReview \? 'reviewing' : 'completed'/, '状态没按 willReview 分流');
});

test('后端：执行入口声明了 willReview', () => {
  const start = serverSrc.indexOf('async function executeTaskWithReview');
  const body = serverSrc.slice(start, start + 4000);
  assert.match(body, /task\.__willReview = true/, 'executeTaskWithReview 没声明将审核');
  // 执行后允许 reviewing 进入审核（否则会被当执行失败直接 return）
  assert.match(body, /task\.status !== 'completed' && task\.status !== 'reviewing'/, 'reviewing 会被误判为执行失败');
});

test('后端：审核结束后才写 completed（pass / fail 两个分支）', () => {
  const passIdx = serverSrc.indexOf('applyReviewVerdictToTask(task, lastVerdict, retryCount + 1);');
  assert.ok(passIdx > 0, '找不到审核通过分支');
  const passBody = serverSrc.slice(passIdx, passIdx + 2200);
  assert.match(passBody, /task\.status = 'completed'/, '审核通过分支没写 completed');

  assert.ok(serverSrc.includes("if (task.status !== 'failed') task.status = 'completed'"), '找不到审核未通过分支');
});

test('前端：轮询遇到 reviewing 不写完成提示', () => {
  const start = storeSrc.indexOf('async function ensureTaskDeliverable')
  const end = storeSrc.indexOf('/**\n   * 时间线事件 → 聊天消息', start)
  const body = storeSrc.slice(start, end)
  assert.match(body, /if \(task\.status === 'reviewing'\) continue/, 'reviewing 没有被跳过');
  // 必须在写完成消息之前跳过
  const iSkip = body.indexOf("if (task.status === 'reviewing') continue")
  const iWrite = body.indexOf('const completionMsgId')
  assert.ok(iSkip > 0 && iSkip < iWrite, 'reviewing 跳过判断在完成消息写入之后，等于没修');
});
