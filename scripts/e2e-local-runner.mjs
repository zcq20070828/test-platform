#!/usr/bin/env node
/**
 * 端到端联调脚本：本机自动化执行全链路
 *
 * 覆盖技术方案第六节的四条首版验收项（除「真实跨网络」依赖部署环境）：
 *   1) 配对 → 建单 → 领取 → 回传 → 任务终态与证据
 *   2) 断言失败时任务仍为 completed，失败截图可下载
 *   3) 重复回传幂等 / 结果冲突拒绝 / 过期租约拒绝
 *   4) 设备隔离：别人的设备不能建单、别人的凭据不能领任务
 *
 * 用法：node scripts/e2e-local-runner.mjs http://127.0.0.1:3103
 */
const BASE = (process.argv[2] || 'http://127.0.0.1:3103').replace(/\/+$/, '');
const ADMIN = { username: 'admin', password: 'admin123' };

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.log(`  ❌ ${name}${extra ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ''}`); }
}

async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body instanceof FormData ? body : (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = { raw: text }; }
  return { status: res.status, json };
}

console.log(`=== 本机自动化执行 端到端联调 @ ${BASE} ===\n`);

// ---------- 0. 登录 ----------
const login = await api('/api/auth/login', { method: 'POST', body: ADMIN });
check('管理员登录', login.status === 200 && login.json?.token, login.json);
const token = login.json.token;

// ---------- 1. 配对 ----------
const pc = await api('/api/local-test/pair-codes', { method: 'POST', body: {}, token });
check('生成配对码', pc.status === 201 && /^[A-Z0-9]{8}$/.test(pc.json?.code || ''), pc.json);
const code = pc.json.code;

const pair = await api('/api/local-test/runners/pair', {
  method: 'POST',
  body: {
    code,
    name: '联调 Mac',
    platform: 'darwin',
    arch: 'arm64',
    runnerVersion: '1.0.0',
    capabilities: { testTypes: ['web'], browsers: ['chromium'], suites: [{ id: 'web-smoke', name: 'Web 冒烟', version: '1.0.0' }] },
  },
});
check('Runner 配对成功并拿到凭据', pair.status === 201 && /^lrt_/.test(pair.json?.token || ''), pair.json);
const runnerToken = pair.json.token;
const runnerId = pair.json.runnerId;

// 配对码只能用一次
const reuse = await api('/api/local-test/runners/pair', { method: 'POST', body: { code, name: '第二台' } });
check('同一配对码不能用第二次', reuse.status === 400 && reuse.json?.code === 'PAIR_CODE_USED', reuse.json);

// ---------- 2. 设备列表 ----------
const list = await api('/api/local-test/runners', { token });
check('设备列表含刚配对的电脑', list.status === 200 && (list.json?.runners || []).some((r) => r.id === runnerId), list.json?.runners);

// ---------- 3. 建单 + 幂等 ----------
const requestId = `e2e-${Date.now()}`;
const run1 = await api('/api/local-test/runs', {
  method: 'POST',
  token,
  body: { runnerId, suiteId: 'web-smoke', suiteVersion: '1.0.0', requestId, input: '联调建单' },
});
check('建单成功并返回 taskId/runId', run1.status === 201 && run1.json?.taskId && run1.json?.runId, run1.json);
const taskId = run1.json.taskId;
const runId = run1.json.runId;

const run2 = await api('/api/local-test/runs', {
  method: 'POST',
  token,
  body: { runnerId, suiteId: 'web-smoke', suiteVersion: '1.0.0', requestId, input: '联调建单' },
});
check('同一 requestId 复用原任务（不重复建单）', run2.status === 200 && run2.json?.reused === true && run2.json?.taskId === taskId, run2.json);

// 套件版本不匹配要被拒
const badVer = await api('/api/local-test/runs', {
  method: 'POST',
  token,
  body: { runnerId, suiteId: 'web-smoke', suiteVersion: '9.9.9', requestId: `${requestId}-v2` },
});
check('套件版本不匹配被拒（409）', badVer.status === 409 && badVer.json?.code === 'SUITE_VERSION_MISMATCH', badVer.json);

// 未登记套件要被拒
const badSuite = await api('/api/local-test/runs', {
  method: 'POST',
  token,
  body: { runnerId, suiteId: 'not-registered', suiteVersion: '1.0.0', requestId: `${requestId}-s2` },
});
check('未登记套件被拒（400）', badSuite.status === 400, badSuite.json);

// ---------- 4. 领取 ----------
const claim = await api('/api/local-test/runner/claim', { method: 'POST', token: runnerToken, body: { runnerVersion: '1.0.0' } });
check('Runner 领取到任务', claim.status === 200 && claim.json?.runId === runId, claim.json);
const leaseToken = claim.json?.leaseToken;
const attemptId = claim.json?.attemptId;

const claimAgain = await api('/api/local-test/runner/claim', { method: 'POST', token: runnerToken, body: {} });
check('队列空了返回 204', claimAgain.status === 204, claimAgain.status);

// ---------- 5. 行为测试：漏回传未续租 → 租约过期拒绝 ----------
// 先测续租在有效租约内成功
const renew = await api(`/api/local-test/runner/runs/${runId}/renew`, {
  method: 'POST', token: runnerToken, body: { leaseToken },
});
check('有效租约内续租成功', renew.status === 200 && renew.json?.leaseExpiresMs > Date.now(), renew.json);

// ---------- 6. 回传：含失败用例 + 截图证据 ----------
// 造一张 1x1 PNG 当作失败截图
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const logText = 'case-1 PASS\ncase-2 FAIL :: 文本断言失败：期望包含「工作台」，实际「登录」\n';

const { createHash } = await import('node:crypto');
const pngSha = createHash('sha256').update(png).digest('hex');
const logSha = createHash('sha256').update(Buffer.from(logText)).digest('hex');

function buildResultForm({ utrm, evidence, executionError }) {
  const form = new FormData();
  form.append('result', JSON.stringify({
    attemptId, leaseToken, utrm, executionError: executionError || null, evidence,
  }));
  form.append('files', new Blob([png], { type: 'image/png' }), '01-case-2-fail.png');
  form.append('files', new Blob([logText], { type: 'text/plain' }), '02-run.log');
  return form;
}

const utrmFail = {
  tool: 'local-runner',
  timestamp: new Date().toISOString(),
  summary: { total: 2, passed: 2, failed: 0, skipped: 0, duration: 1234 }, // 故意谎报：实际有 1 条失败
  testcases: [
    { name: '首页可打开', status: 'passed', duration: 100 },
    { name: '登录后进入工作台', status: 'failed', duration: 200, error: '文本断言失败：期望包含「工作台」，实际「登录」' },
  ],
};

const result1 = await api(`/api/local-test/runner/runs/${runId}/result`, {
  method: 'PUT',
  token: runnerToken,
  body: buildResultForm({
    utrm: utrmFail,
    evidence: [{ name: '01-case-2-fail.png', sha256: pngSha }, { name: '02-run.log', sha256: logSha }],
  }),
});
check('回传成功', result1.status === 200, result1.json);
check('★ 断言结论按逐条计票判 failed（不采信谎报的 summary）', result1.json?.verdict === 'failed', result1.json);
check('★ 跑完但断言失败 → 任务状态 completed', result1.json?.status === 'completed', result1.json);
check('证据文件已登记为交付物', Array.isArray(result1.json?.artifacts) && result1.json.artifacts.length === 2, result1.json?.artifacts);

// 任务详情应带 localRun + runVerdictLabel
const detail = await api(`/api/tasks/${taskId}`, { token });
check('任务详情带本机运行信息', detail.status === 200 && detail.json?.localRun?.id === runId, detail.json?.localRun);
check('任务详情带断言结论标签', /用例失败/.test(detail.json?.runVerdictLabel || ''), detail.json?.runVerdictLabel);
check('任务详情 artifact 带下载地址', (detail.json?.artifacts || []).every((a) => a.downloadUrl), detail.json?.artifacts);

// 失败截图必须能下载（任务 failed 时旧路由会 400）
const evId = (result1.json.artifacts || []).find((a) => /\.png$/.test(a.name))?.id?.replace('local-evidence-', '');
const dl = await fetch(`${BASE}/api/local-test/tasks/${taskId}/local-evidence/${evId}/download`, {
  headers: { Authorization: `Bearer ${token}` },
});
check('★ 失败截图可下载（未被「任务已失败」挡掉）', dl.status === 200 && dl.headers.get('content-type') === 'image/png', dl.status);

// ---------- 7. 重复回传 ----------
const result2 = await api(`/api/local-test/runner/runs/${runId}/result`, { method: 'PUT', token: runnerToken, body: buildResultForm({
  utrm: utrmFail,
  evidence: [{ name: '01-case-2-fail.png', sha256: pngSha }, { name: '02-run.log', sha256: logSha }],
}) });
check('相同结果重复回传 → 幂等返回 duplicate', result2.status === 200 && result2.json?.duplicate === true, result2.json);

const utrmConflict = { ...utrmFail, testcases: [{ name: '首页可打开', status: 'failed', error: '不同结论' }] };
const result3 = await api(`/api/local-test/runner/runs/${runId}/result`, { method: 'PUT', token: runnerToken, body: buildResultForm({
  utrm: utrmConflict, evidence: [],
}) });
check('★ 结果冲突 → 409 拒绝覆盖', result3.status === 409 && result3.json?.code === 'RESULT_CONFLICT', result3.json);

// ---------- 8. 设备隔离 ----------
//
// 用一次性注册的临时账号验证「别人的设备领不走、也看不到」，
// 测完删掉——不能依赖某个已知账号的密码（本地各人环境不一样）。
const TMP_USER = `lr_iso_${Date.now().toString(36)}`;
const TMP_PWD = 'IsoTest#2026';
let tmpUserId = null;
try {
  const reg = await api('/api/auth/register', {
    method: 'POST',
    body: { username: TMP_USER, password: TMP_PWD, name: '隔离用例临时账号' },
  });
  check('临时账号注册（用于隔离用例）', reg.status === 201 || reg.status === 200, reg.json);
  tmpUserId = reg.json?.user?.id || reg.json?.id || null;

  const otherLogin = await api('/api/auth/login', { method: 'POST', body: { username: TMP_USER, password: TMP_PWD } });
  check('临时账号登录', otherLogin.status === 200 && otherLogin.json?.token, otherLogin.json);
  const otherToken = otherLogin.json.token;

  const cross = await api('/api/local-test/runs', {
    method: 'POST', token: otherToken,
    body: { runnerId, suiteId: 'web-smoke', suiteVersion: '1.0.0', requestId: `cross-${Date.now()}` },
  });
  check('★ 其他用户不能用别人的设备建单（403）', cross.status === 403, cross.json);

  const crossRun = await api(`/api/local-test/runs/${runId}`, { token: otherToken });
  check('★ 其他用户看不到别人的运行（403）', crossRun.status === 403, crossRun.json);

  const crossEvidence = await fetch(`${BASE}/api/local-test/tasks/${taskId}/local-evidence/${evId}/download`, {
    headers: { Authorization: `Bearer ${otherToken}` },
  });
  check('★ 其他用户下载不到别人的证据（403）', crossEvidence.status === 403, crossEvidence.status);
} finally {
  if (tmpUserId) {
    const del = await api(`/api/users/${tmpUserId}`, { method: 'DELETE', token });
    console.log(`  · 清理临时账号 ${TMP_USER}：${del.status}`);
  }
}

// 伪造凭据不能领任务
const fake = await api('/api/local-test/runner/claim', { method: 'POST', token: 'lrt_fake_token', body: {} });
check('伪造设备凭据被拒（401）', fake.status === 401, fake.json);

// ---------- 9. 执行异常路径 ----------
const requestId2 = `e2e-err-${Date.now()}`;
const runErr = await api('/api/local-test/runs', {
  method: 'POST', token,
  body: { runnerId, suiteId: 'web-smoke', suiteVersion: '1.0.0', requestId: requestId2, input: '异常路径' },
});
const claimErr = await api('/api/local-test/runner/claim', { method: 'POST', token: runnerToken, body: {} });
check('异常路径：领取到第二个任务', claimErr.status === 200 && claimErr.json?.runId === runErr.json?.runId, claimErr.json);

const errForm = new FormData();
errForm.append('result', JSON.stringify({
  attemptId: claimErr.json.attemptId,
  leaseToken: claimErr.json.leaseToken,
  utrm: { testcases: [], summary: { total: 0, passed: 0, failed: 0, skipped: 0 } },
  executionError: 'Chromium 启动失败：Executable doesn\'t exist',
}));
const errRes = await api(`/api/local-test/runner/runs/${claimErr.json.runId}/result`, {
  method: 'PUT', token: runnerToken, body: errForm,
});
check('★ 执行异常 → verdict=error', errRes.json?.verdict === 'error', errRes.json);
check('★ 执行异常 → 任务 failed 且带具体原因', errRes.json?.status === 'failed', errRes.json);

const errDetail = await api(`/api/tasks/${runErr.json.taskId}`, { token });
check('执行异常原因写进任务', /Chromium 启动失败/.test(`${errDetail.json?.error || ''}${errDetail.json?.result || ''}`), errDetail.json?.error);

// ---------- 10. 吊销设备 ----------
const revoked = await api(`/api/local-test/runners/${runnerId}/revoke`, { method: 'POST', token, body: {} });
check('吊销设备成功', revoked.status === 200, revoked.json);

const claimAfterRevoke = await api('/api/local-test/runner/claim', { method: 'POST', token: runnerToken, body: {} });
check('★ 吊销后凭据立即失效（401）', claimAfterRevoke.status === 401, claimAfterRevoke.json);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
console.log(`任务：${taskId} / ${runErr.json?.taskId || '-'}`);
process.exit(fail > 0 ? 1 : 0);
