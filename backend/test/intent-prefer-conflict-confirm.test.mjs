/**
 * 内容识别与下拉框冲突 → 弹窗确认（2026-12-10，用户拍板）
 *
 * 用户原话：「意图识别不确定的话就用智能下拉列表里面选择的智能体来执行任务，
 *           这个机制之前就有吧」——机制确实有（`else if (!confirmedAgent)` 里的
 *           preferAgent 兜底），但今天两次故障都没走到它：
 *   · 73ea6e00：被「改上文」抢走（continueHint 优先级更高）
 *   · f9cefd35：analyzeTaskIntent 返回 confident=true（api-executor），
 *               按设计「内容确信则以内容为准」，下拉框不参与
 *
 * 用户选择的方案：**冲突时弹窗确认**，不静默按下拉框之外的任何一方派单。
 *
 * 本文件守三件事：
 *   1) 冲突（confident 且 prefer 不同）→ 409 + 候选，prefer 排第一；
 *   2) 一致（confident 且 prefer 相同）→ 正常派单，不打扰；
 *   3) 不确信 → 仍用 preferAgent 兜底（既有机制不能被改坏）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const STORE = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'stores', 'main.ts'), 'utf8');
const API = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'api', 'index.ts'), 'utf8');
const DASH = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'DashboardView.vue'), 'utf8');

/** 派单分支：从 analyzeTaskIntent 调用到「串行」之前的那一段 */
function dispatchBlock() {
  const start = SERVER.indexOf('intentInfo = analyzeTaskIntent(enrichedInput');
  assert.ok(start > 0, '找不到意图识别调用');
  const end = SERVER.indexOf('const task = {', start);
  assert.ok(end > start, '找不到派单块结束');
  return SERVER.slice(start, end);
}

test('冲突判定：confident 且 prefer ≠ 内容结果', () => {
  const block = dispatchBlock();
  assert.match(block, /const conflictWithPrefer = !!\(/, '没有冲突判定');
  assert.match(block, /prefer\s*\n?\s*&&\s*intentInfo\.confident/, '冲突判定缺「确信心」条件');
  assert.match(block, /prefer !== intentInfo\.agentId/, '冲突判定缺「不一致」条件');
});

test('冲突时返回 409 + 候选，且下拉框选项排第一', () => {
  const block = dispatchBlock();
  const idx = block.indexOf('if (conflictWithPrefer) {');
  assert.ok(idx > 0, '冲突分支不存在');
  const body = block.slice(idx, idx + 2200);
  assert.match(body, /INTENT_CONFIRM_REQUIRED/, '冲突时应让前端弹选择框');
  assert.match(body, /agentId: prefer, agentName: prefName/, '下拉框选项没排进候选');
  assert.match(body, /你在下拉框中选择的/, '候选里没说清哪个是用户选的');
  assert.match(body, /conflict: \{ preferAgent: prefer, contentAgent: intentInfo\.agentId \}/,
    '没把冲突信息给前端');
  // 文案要同时说清两边，而不是只报一边
  assert.match(body, /下拉框选的是/, '提示文案没提下拉框');
  assert.match(body, /看起来更像是/, '提示文案没提内容识别结果');
});

test('一致时不弹窗（避免无谓打扰）', () => {
  const block = dispatchBlock();
  // 冲突分支必须在 confident 分支之前 return，且只在 prefer !== agentId 时进入
  const conflictIdx = block.indexOf('if (conflictWithPrefer) {');
  const confidentIdx = block.indexOf('if (intentInfo.confident && intentInfo.agentId) {');
  assert.ok(conflictIdx > 0 && confidentIdx > conflictIdx, '冲突判定应在正常派单之前');
  // 条件里含「不一致」才冲突 → 一致时不进分支
  assert.match(block, /prefer !== intentInfo\.agentId/);
});

test('不确信时仍用 preferAgent 兜底（既有机制保留）', () => {
  const block = dispatchBlock();
  const idx = block.indexOf('} else if (!confirmedAgent) {');
  assert.ok(idx > 0, '找不到不确信分支');
  const body = block.slice(idx, idx + 900);
  assert.match(body, /if \(prefer\) \{/, '不确信时没有先用下拉框兜底');
  assert.match(body, /targetAgent = prefer/, '没把偏好赋给 targetAgent');
  assert.match(body, /INTENT_CONFIRM_REQUIRED/, '连偏好都没有时应返回候选');
});

// ---------------- 前端闭环 ----------------

test('前端：409 弹窗选完后带 agent 重提，不再进意图识别', () => {
  // 弹窗确认后 createTask 不传 intentDriven → 后端走「用户明确指定」路径
  const idx = DASH.indexOf('async function onIntentConfirmed');
  assert.ok(idx > 0, '找不到 onIntentConfirmed');
  const body = DASH.slice(idx, idx + 800);
  assert.match(body, /store\.createTask\(agentId, pending\.input, pending\.files, \{ source: 'step', type: agentId \}\)/,
    '重提时没带 agent，会再次进入意图识别导致循环弹窗');
  assert.doesNotMatch(body, /intentDriven: true/, '重提仍开 intentDriven，会再次冲突');
});

test('前端：INTENT_CONFIRM_REQUIRED 不被 409 冲突文案吃掉', () => {
  assert.match(STORE, /if \(error\?\.code === 'INTENT_CONFIRM_REQUIRED'\) \{\s*\n\s*throw error/,
    'intent 确认错误被改写成 TASK_CONFLICT，弹窗分支永远不执行');
});

/**
 * 2026-12-17 生产事故：上传需求文档 + 下拉框选「需求分析」→ 内容识别为
 * api-executor → 后端返回 409 + INTENT_CONFIRM_REQUIRED 候选，前端却弹
 * 「任务创建失败：需要确认任务类型」。
 * 根因：request() 已透出 code/message/details，但 taskApi.create 失败分支
 * 重新组装对象时把它们丢了，只留 error → store 的弹窗分支永远不执行。
 */
test('前端：taskApi.create 失败时必须透传 code/message/details', () => {
  const anchor = API.indexOf("console.log('[taskApi.create] Request body:'");
  assert.ok(anchor > 0, '找不到 taskApi.create 请求位置');
  const body = API.slice(anchor, anchor + 1200);
  assert.match(body, /code: res\.code/, '失败返回丢了 code，store 认不出 INTENT_CONFIRM_REQUIRED');
  assert.match(body, /message: res\.message/, '失败返回丢了 message（确认弹窗的说明文案）');
  assert.match(body, /details: res\.details/, '失败返回丢了 details（candidates 拿不到）');
});

test('前端：store 拿 res.code / res.details 组装候选确认错误', () => {
  assert.match(STORE, /if \(res\.code === 'INTENT_CONFIRM_REQUIRED'\)/,
    'store 未按 res.code 识别意图待确认');
  assert.match(STORE, /candidates: res\.details\?\.candidates \|\| \[\]/,
    'store 没从 res.details 取候选');
  assert.match(STORE, /if \(res\.code === 'TASK_CONFLICT'\)/,
    'store 未按 res.code 识别任务锁冲突（会退化成「任务创建失败」）');
});
