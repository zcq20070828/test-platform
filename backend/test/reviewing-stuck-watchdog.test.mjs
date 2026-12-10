/**
 * reviewing 状态不能永久卡住（2026-12-10）
 *
 * 背景：reviewing 是本次新增的状态（「执行已完成、正在审核」）。
 * 它有副作用——进程被强杀时收尾代码不执行，状态永久停在 reviewing。
 *
 * 现场：生产任务 9614af4b 的三个审核员 18:19:02~18:19:12 全部打完分（69/65/64），
 * 18:20 部署热修重启 PM2，任务就卡在 reviewing。前端每 2.5 秒轮询、
 * 面板一直显示「审核中」，用户以为还在跑，实际早就没人在审。
 *
 * 两道防线：
 *   ① 启动清理：reviewing 遇重启 → 直接收敛成 completed + 审核中断说明
 *      （原来只写 error 不改 status，因为 12-09 时 reviewing 还不存在）；
 *   ② 审核超时看门狗：卡住超过 30 分钟自动收敛，不必等下一次重启。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

/** 启动清理里处理「审核中断」的那段 UPDATE */
function reviewCleanupBlock() {
  const anchor = SERVER.indexOf('审核中断必须把状态挪出 reviewing');
  assert.ok(anchor > 0, '找不到启动清理的审核分支');
  return SERVER.slice(anchor, anchor + 1800);
}

test('启动清理：reviewing 任务必须被改成 completed（不能只写 error）', () => {
  const block = reviewCleanupBlock();
  assert.match(block, /UPDATE tasks SET status='completed', error=\?/,
    '仍只写 error 不改 status，reviewing 会永久卡住');
  assert.match(block, /completed_at=NOW\(\)/, '没写完成时间，前端排序会错');
  assert.match(block, /status IN \('reviewing','completed'\) AND review_passed IS NULL/,
    '状态条件丢了，可能覆盖已审核完成的任务');
});

test('启动清理：review_passed 保持 NULL（不放 false）', () => {
  const block = reviewCleanupBlock();
  assert.doesNotMatch(block, /review_passed\s*=\s*(?:0|false)/,
    '把「没审完」写成「审了没过」，会让用户以为交付物质量有问题');
});

test('存在审核超时看门狗，阈值可配置且默认 30 分钟', () => {
  assert.match(SERVER, /REVIEW_STUCK_MINUTES = Number\(process\.env\.REVIEW_STUCK_MINUTES\) \|\| 30/,
    '看门狗阈值缺失或不可配置');
});

test('看门狗只收敛超时的 reviewing，不动其它状态', () => {
  const idx = SERVER.indexOf('const reviewStuckTick');
  assert.ok(idx > 0, '找不到看门狗实现');
  const body = SERVER.slice(idx, idx + 1800);
  assert.match(body, /WHERE status='reviewing'/, '扫描条件不是 reviewing');
  assert.match(body, /updated_at < DATE_SUB\(NOW\(\), INTERVAL \? MINUTE\)/, '没有超时条件');
  // 收敛时也必须带 status 条件，避免覆盖并发中已变化的状态
  assert.match(body, /AND status='reviewing'/, 'UPDATE 缺状态条件');
  assert.match(body, /status='completed'/, '没有把卡住的任务收敛成终态');
});

test('看门狗同步内存 Map（否则任务锁不释放）', () => {
  const idx = SERVER.indexOf('const reviewStuckTick');
  const body = SERVER.slice(idx, idx + 1800);
  assert.match(body, /const t = tasks\.get\(id\)/, '没同步内存任务对象');
  assert.match(body, /t\.status = 'completed'/, '内存态没改，用户仍被锁在新任务之外');
});

test('看门狗是周期任务（不是只在启动跑一次）', () => {
  assert.match(SERVER, /setInterval\(reviewStuckTick, 5 \* 60 \* 1000\)/, '不是周期执行');
});

// ---------------- 回归：正常终态不受影响 ----------------

test('审核正常结束仍写 completed/failed（看门狗不抢跑）', () => {
  // 正常收尾的两处：通过分支与未通过分支
  assert.ok(SERVER.includes("task.status = 'completed';"), '通过分支丢了');
  assert.ok(SERVER.includes("if (task.status !== 'failed') task.status = 'completed';"), '未通过分支丢了');
  // 看门狗阈值必须远大于正常审核耗时（实测三审 3~13 分钟）
  assert.match(SERVER, /\|\| 30/, '阈值过小会误杀正常审核中的任务');
});
