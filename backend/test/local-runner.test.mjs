#!/usr/bin/env node
/**
 * 本机自动化执行 · 服务端规则与接线（2026-12-01）
 *
 * 技术方案里每一条「必须被确定性判定」的规则都在这里锁死：
 *   1) UTRM 逐条计票，不采信 Runner 报的 summary（否则改个数字就能让失败变通过）
 *   2) 「跑完但断言失败」与「执行异常」是两种结论，任务状态不同
 *   3) 重复回传：摘要一致 → 幂等；摘要冲突 → 拒绝覆盖
 *   4) 设备隔离：别人的设备领不走、回传不了
 *   5) 启动清理不能把排队中的本机任务判死
 *   6) 证据只收白名单类型，摘要必须与服务端实算一致
 *
 * 用源码 + 纯函数断言，不启服务、不连库：这些规则一旦被改坏，
 * 症状是「结果静默变成通过」这种最难发现的类型，必须便宜地跑。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const ROUTES = fs.readFileSync(path.join(ROOT, 'backend', 'local-runner', 'routes.js'), 'utf8');
const DAO = fs.readFileSync(path.join(ROOT, 'backend', 'database', 'local-runner-dao.js'), 'utf8');
const MIGRATION = fs.readFileSync(path.join(ROOT, 'database', '17-local-runner.sql'), 'utf8');
const RUNNER = fs.readFileSync(path.join(ROOT, 'runner', 'index.js'), 'utf8');
const PROTOCOL = await import(path.join(ROOT, 'backend', 'local-runner', 'protocol.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 本机自动化执行 · 规则与接线 ===');

// ---------------- A) UTRM 计票 ----------------
console.log('\n-- A. UTRM 与断言结论 --');

t('按 testcases 逐条计票，忽略 Runner 上报的 summary', () => {
  const out = PROTOCOL.normalizeUtrm({
    summary: { total: 3, passed: 3, failed: 0, skipped: 0 }, // 假的：实际有 1 条失败
    testcases: [
      { name: 'a', status: 'passed' },
      { name: 'b', status: 'failed', error: '断言失败' },
      { name: 'c', status: 'skipped' },
    ],
  });
  assert.ok(out.ok);
  assert.strictEqual(out.summary.total, 3);
  assert.strictEqual(out.summary.passed, 1, '通过了 1 条');
  assert.strictEqual(out.summary.failed, 1, '失败数必须来自逐条计票');
  assert.strictEqual(out.summary.skipped, 1);
});

t('缺 testcases 直接判不合法（不能当成 0 条通过）', () => {
  const out = PROTOCOL.normalizeUtrm({ summary: { total: 0 } });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.code, 'UTRM_NO_TESTCASES');
});

t('非法状态归一为 failed，不静默当成 passed', () => {
  const out = PROTOCOL.normalizeUtrm({ testcases: [{ name: 'x', status: 'unknown-status' }] });
  assert.strictEqual(out.summary.failed, 1);
  assert.strictEqual(out.summary.passed, 0);
});

t('有失败用例 → verdict=failed', () => {
  const v = PROTOCOL.computeVerdict({ summary: { total: 2, passed: 1, failed: 1, skipped: 0 }, testcaseCount: 2 });
  assert.strictEqual(v, 'failed');
});

t('全部跳过 ≠ 通过（没验证任何东西）', () => {
  const v = PROTOCOL.computeVerdict({ summary: { total: 2, passed: 0, failed: 0, skipped: 2 }, testcaseCount: 2 });
  assert.strictEqual(v, 'skipped');
});

t('0 条用例 → error（没执行任何用例不能算完成）', () => {
  const v = PROTOCOL.computeVerdict({ summary: { total: 0, passed: 0, failed: 0, skipped: 0 }, testcaseCount: 0 });
  assert.strictEqual(v, 'error');
});

t('执行异常优先于用例结论（浏览器没起来时 0 失败不代表通过）', () => {
  const v = PROTOCOL.computeVerdict({
    summary: { total: 0, passed: 0, failed: 0, skipped: 0 },
    executionError: '浏览器启动失败',
    testcaseCount: 0,
  });
  assert.strictEqual(v, 'error');
});

t('★ 跑完但断言失败 → 任务 completed（附件要能下载）', () => {
  assert.strictEqual(PROTOCOL.taskStatusFor({ verdict: 'failed', executionError: null }), 'completed');
  assert.strictEqual(PROTOCOL.taskStatusFor({ verdict: 'passed', executionError: null }), 'completed');
});

t('★ 执行异常 → 任务 failed，并给出具体原因', () => {
  assert.strictEqual(PROTOCOL.taskStatusFor({ verdict: 'error', executionError: '目标不可达' }), 'failed');
  assert.strictEqual(PROTOCOL.taskStatusFor({ verdict: 'error', executionError: null }), 'failed');
});

t('「已完成 · 用例失败」措辞带失败条数', () => {
  const label = PROTOCOL.verdictLabel('failed', { failed: 2 });
  assert.ok(/已完成.*用例失败/.test(label), label);
  assert.ok(label.includes('2'), label);
});

// ---------------- B) 幂等与摘要 ----------------
console.log('\n-- B. 重复回传 --');

t('同一结果两次回传 → 摘要一致', () => {
  const cases = [{ name: 'a', status: 'passed', duration: 12 }, { name: 'b', status: 'failed', error: 'x', duration: 34 }];
  const d1 = PROTOCOL.computeResultDigest({ testcases: cases, error: null });
  const d2 = PROTOCOL.computeResultDigest({ testcases: cases.map((c) => ({ ...c, duration: 999 })), error: null });
  assert.strictEqual(d1, d2, '耗时差异不能让幂等失效');
});

t('★ 结果不同 → 摘要冲突（拒绝覆盖）', () => {
  const d1 = PROTOCOL.computeResultDigest({ testcases: [{ name: 'a', status: 'passed' }], error: null });
  const d2 = PROTOCOL.computeResultDigest({ testcases: [{ name: 'a', status: 'failed' }], error: null });
  assert.notStrictEqual(d1, d2);
});

t('证据摘要与上传顺序无关', () => {
  const a = PROTOCOL.computeEvidenceDigest([{ name: '1.png', sha256: 'aa' }, { name: '2.log', sha256: 'bb' }]);
  const b = PROTOCOL.computeEvidenceDigest([{ name: '2.log', sha256: 'bb' }, { name: '1.png', sha256: 'aa' }]);
  assert.strictEqual(a, b);
});

t('路由里「已 completed 且摘要一致」返回 duplicate，冲突返回 409', () => {
  assert.ok(/duplicate:\s*true/.test(ROUTES), '缺幂等分支');
  assert.ok(/RESULT_CONFLICT/.test(ROUTES), '缺冲突拒绝');
  assert.ok(/run\.resultDigest === resultDigest/.test(ROUTES), '幂等判据不是摘要比对');
});

// ---------------- C) 设备与租约隔离 ----------------
console.log('\n-- C. 设备隔离与租约 --');

t('建单校验设备归属，越权返回 403', () => {
  assert.ok(/runner\.userId !== userId/.test(ROUTES), '缺设备归属校验');
  assert.ok(/该设备不属于当前用户/.test(ROUTES));
});

t('领取是条件更新（status=queued），不是先查后写', () => {
  assert.ok(/WHERE id = \? AND runner_id = \? AND status = 'queued'/.test(DAO.replace(/\s+/g, ' ')),
    '领取没有状态条件更新，两个 Runner 会同时领到同一单');
  assert.ok(/affectedRows === 1/.test(DAO), '没有用 affectedRows 判定谁抢到');
});

t('★ 续租/回传都校验 attempt，旧租约不能覆盖终态', () => {
  assert.ok(/STALE_ATTEMPT/.test(ROUTES) || /STALE_ATTEMPT/.test(DAO), '缺旧 attempt 拒绝');
  assert.ok(/TOKEN_MISMATCH/.test(DAO), '缺租约令牌校验');
});

t('租约过期扫描把运行标成 interrupted（不是 failed）', () => {
  const fn = DAO.slice(DAO.indexOf('export async function sweepExpiredLeases'));
  assert.ok(/SET status = 'interrupted'/.test(fn.slice(0, 900)), '过期租约应标 interrupted');
});

t('租约巡检在 server.js 里真的跑起来', () => {
  assert.ok(/setInterval\(/.test(SERVER));
  assert.ok(/sweepExpiredLeases\(\)/.test(SERVER), '没有调用租约巡检，掉线永远不会被发现');
});

// ---------------- D) 证据 ----------------
console.log('\n-- D. 证据文件 --');

t('白名单类型：只收截图/日志/UTRM JSON', () => {
  assert.ok(PROTOCOL.classifyEvidence('1-fail.png', 1024).ok);
  assert.ok(PROTOCOL.classifyEvidence('run.log', 1024).ok);
  assert.ok(PROTOCOL.classifyEvidence('result.json', 1024).ok);
  assert.strictEqual(PROTOCOL.classifyEvidence('payload.exe', 1024).ok, false);
  assert.strictEqual(PROTOCOL.classifyEvidence('shell.sh', 1024).ok, false);
});

t('空文件与超限都被拒', () => {
  assert.strictEqual(PROTOCOL.classifyEvidence('a.png', 0).ok, false);
  assert.strictEqual(PROTOCOL.classifyEvidence('a.png', 30 * 1024 * 1024).ok, false);
});

t('★ 服务端校验客户端声明摘要（防止内容与登记不一致）', () => {
  assert.ok(/EVIDENCE_DIGEST_MISMATCH/.test(ROUTES), '缺摘要校验');
  assert.ok(/sha256Buffer\(f\.buffer\)/.test(ROUTES), '摘要不是服务端实算');
});

t('证据下载路线独立于任务失败门禁（失败截图要能看）', () => {
  // 从实际的路由定义起算，不能从文件头注释起算（注释里也列了这条路径）
  const start = ROUTES.indexOf("router.get('/tasks/:taskId/local-evidence/:evidenceId/download'");
  assert.ok(start > 0, '找不到证据下载路由定义');
  const body = ROUTES.slice(start, start + 1400);
  assert.ok(!/任务已失败/.test(body), '本机证据下载被「任务已失败」挡掉了，失败截图打不开');
  assert.ok(/canAccessTask\(task, req\)/.test(body) || /sendEvidence\(req, res\)/.test(body), '缺任务归属校验');
});

t('★ 证据同时提供 preview（前端把 /download 换成 /preview 取预览）', () => {
  assert.ok(
    /local-evidence\/:evidenceId\/preview/.test(ROUTES),
    '缺 /preview：卡片有「预览」按钮但点开 404，失败截图看不到',
  );
});

// ---------------- E) 启动清理 ----------------
console.log('\n-- E. 启动清理兼容 --');

t('★ 重启时保留仍在排队的本机任务', () => {
  const fn = SERVER.slice(SERVER.indexOf('async function cleanupOrphanTasksOnStartup'));
  const body = fn.slice(0, 2600);
  assert.ok(/listLiveLocalRunTaskIds\(\)/.test(body), '清理逻辑没排除本机任务，重启会把排队中的单判死');
  assert.ok(/orphans = rows\.filter/.test(body), '没有按本机任务过滤');
});

t('清理更新带状态条件，不会覆盖已结束的任务', () => {
  /**
   * 2026-12-10 拆分后要检查两条 UPDATE 都带状态条件。
   *
   * 原来只有一条 UPDATE（running/pending/reviewing 一起判「执行中断」），
   * 现在 reviewing 语义独立成「审核中断」（交付物完整、只差结论），
   * 所以改成两条独立更新。两条都必须带状态条件 ——
   * 缺了就可能在并发下覆盖掉已经被别处写成终态的任务。
   */
  const flat = SERVER.replace(/\s+/g, ' ');
  // 执行中断：只覆盖 running/pending
  assert.ok(/WHERE id IN \(.*?\) AND status IN \('running','pending'\)/.test(flat),
    '执行中断的 UPDATE 缺状态条件');
  // 审核中断：覆盖 reviewing/completed
  assert.ok(/AND status IN \('reviewing','completed'\) AND review_passed IS NULL/.test(flat),
    '审核中断的 UPDATE 缺状态条件或审核未完成判据');
});

// ---------------- F) 接线与协议路径 ----------------
console.log('\n-- F. 接线 --');

t('路由挂在 /api/local-test 且位于 SPA fallback 之前', () => {
  const mountIdx = SERVER.indexOf("app.use('/api/local-test'");
  const fallbackIdx = SERVER.indexOf('// SPA fallback');
  assert.ok(mountIdx > 0, '没挂载本机路由');
  assert.ok(fallbackIdx > mountIdx, '本机路由挂到了 SPA fallback 之后，/api 请求会被吞');
});

t('表初始化进启动流程（新成员不用手工跑迁移）', () => {
  assert.ok(/ensureLocalRunnerTables\(\)/.test(SERVER));
});

t('任务详情带 localRun 与 runVerdict（刷新后不看运行状态盲猜）', () => {
  assert.ok(/task\.localRun = localRunnerDAO\.summarizeRunForTask/.test(SERVER));
  assert.ok(/task\.runVerdictLabel/.test(SERVER));
});

t('迁移脚本与运行时建表字段一致', () => {
  for (const tname of ['local_runners', 'local_pair_codes', 'local_runs', 'local_run_evidence']) {
    assert.ok(MIGRATION.includes(tname), `迁移缺 ${tname}`);
    assert.ok(DAO.includes(tname), `运行时建表缺 ${tname}`);
  }
  assert.ok(/uk_user_request/.test(MIGRATION) && /uk_user_request/.test(DAO), '请求幂等唯一键不一致');
});

t('建单在事务里同时写任务与运行记录', () => {
  assert.ok(/createRunWithTask/.test(ROUTES) && /getConnection\(\)/.test(DAO));
  assert.ok(/beginTransaction\(\)/.test(DAO) && /commit\(\)/.test(DAO));
  assert.ok(/insertTaskWithConn/.test(ROUTES), '任务不是在同一个事务连接里插入的');
});

t('配对码只能用一次（条件更新 + 事务）', () => {
  const fn = DAO.slice(DAO.indexOf('export async function consumePairCode'));
  const body = fn.slice(0, 3000);
  assert.ok(/consumed_at IS NULL/.test(body), '配对码没有一次性判定');
  assert.ok(/FOR UPDATE/.test(body), '没有行锁，并发配对一个码会建出两台设备');
});

t('设备凭据只存哈希', () => {
  assert.ok(/token_hash/.test(MIGRATION));
  assert.ok(!/`token`\s+varchar/.test(MIGRATION), '迁移里出现了明文 token 列');
  assert.ok(/sha256\(raw\)/.test(DAO), '查设备时没有对入参哈希');
});

t('Runner 侧：续租用独立定时器（长等待步骤不会误过期）', () => {
  assert.ok(/setInterval\(async \(\) => \{[\s\S]{0,400}renew/.test(RUNNER) || /renewTimer = setInterval/.test(RUNNER));
});

t('Runner 侧：409 立即停手，不覆盖别人那次执行', () => {
  assert.ok(/res\.status === 409/.test(RUNNER));
  assert.ok(/不再重试/.test(RUNNER));
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exit(1);
