/**
 * 生产任务 5fc4d268 得分低的根因回归（2026-12-09）
 *
 * 三审最重的三类问题（用户截图）：
 *   ① DC-072~157 把 resultcode=103101 当「业务成功码」，原文 103101=错误的请求签名；
 *   ② DC-118 等前置写「接口 /130/145/147/153/155 已部署」，原文没有这些路径（模板残留）；
 *   ③ 输入/步骤用「AAAA…」「abcdefghij…」占位，不可执行。
 *
 * 另有一个把问题放大的原因：重试时门禁拿到的 originalInput 是「原输入 + 修复指引」，
 * 指引里带着上一轮的 FR 编号 → 孤儿判定被激活 → 105 条全判「关联需求不存在」。
 *
 * 本文件用生产原文片段做真值校验。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import {
  checkDeliverable,
  applySuccessCodeRepair,
  applyPhantomEndpointRepair,
  repairPlaceholderInput,
} from '../lib/case-quality-gate.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);

// ---------- 真实原文片段（生产任务 5fc4d268 的输入）----------
const REAL_INPUT = [
  '托管系统技术方案',
  '接口名称：预凭证接口',
  '接口地址：/custody/preAuth',
  '返回码及其描述',
  '| 返回码 | 返回码描述 |',
  '| --- | --- |',
  '| 103000 | 成功 |',
  '| 103001 | 返回授权页信息 |',
  '| 103101 | 错误的请求签名 |',
  '| 103308 | 手机不合法 |',
  '| 130082 | clientId不能为空 |',
].join('\n');

const REQ_CTX = {
  codeTable: {
    103000: '成功',
    103001: '返回授权页信息',
    103101: '错误的请求签名',
    103308: '手机不合法',
    130082: 'clientId不能为空',
  },
  endpoints: [{ method: 'POST', path: '/custody/preAuth' }],
  successCode: { code: '103000', field: 'resultcode' },
};

const HEADER = '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |';
const SEP = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';

function tableOf(...rows) {
  return [HEADER, SEP, ...rows].join('\n');
}

// ---------- ① 成功码：从返回码表推导 ----------

test('码表解析：extractCodeTable 读到 103000=成功、103101=错误的请求签名', () => {
  const rc = require(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js'));
  const table = rc.extractCodeTable(REAL_INPUT);
  assert.equal(table['103000'], '成功');
  assert.equal(table['103101'], '错误的请求签名');
  const success = rc.extractSuccessCode(REAL_INPUT);
  assert.equal(success && success.code, '103000', `成功码应推出 103000，实际 ${JSON.stringify(success)}`);
});

test('门禁：成功断言引用错误码判 miscodedSuccess', () => {
  const bad = tableOf(
    '| DC-072 | 全模块 | 边界值-skillName | ② 数据 / 边界值分析法 | 边界 | 接口 /custody/preAuth 已部署且可访问 | skillName="测试技能" | 1. 调用 POST /custody/preAuth | 按长度边界规则正常处理（可判定：业务成功码 resultcode=103101） | 中 | |',
  );
  const r = checkDeliverable(bad, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const hit = (r.cases || []).find((c) => (c.id || '') === 'DC-072');
  assert.ok(hit, '没解析到 DC-072');
  assert.ok((hit.reasons || []).includes('miscodedSuccess'), `未判成功码误用：${JSON.stringify(hit.reasons)}`);
});

test('门禁：正确成功码 103000 不误杀', () => {
  const good = tableOf(
    '| DC-073 | 全模块 | 等价类-skillName | ② 数据 / 等价类划分法 | 正常 | 接口 /custody/preAuth 已部署且可访问 | skillName="测试技能" | 1. 调用 POST /custody/preAuth | 正常接受并处理（可判定：业务成功码 resultcode=103000） | 中 | |',
  );
  const r = checkDeliverable(good, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const flagged = (r.cases || []).some((c) => (c.reasons || []).includes('miscodedSuccess'));
  assert.equal(flagged, false, '正确成功码被误杀');
});

test('确定性修复：成功码口径的 103101 换成 103000，其它码不动', () => {
  const text = [
    '| DC-1 | 模块 | 名称 | ② 数据 / 等价类划分法 | 正常 | x | clientId="CID1" | 1. 调用 | 业务成功码 resultcode=103101 | 高 | |',
    '| DC-2 | 模块 | 名称 | ② 数据 / 等价类划分法 | 异常 | x | sign="bad" | 1. 调用 | 返回 103101 错误的请求签名 | 高 | |',
  ].join('\n');
  const r = applySuccessCodeRepair(text, REQ_CTX);
  assert.equal(r.applied, 1, `应只改 1 处，实际 ${r.applied}`);
  assert.match(r.text, /业务成功码 resultcode=103000/);
  // 异常用例里直接断言错误码是正确写法，不能被改
  assert.match(r.text, /返回 103101 错误的请求签名/);
});

// ---------- ② 幻影接口 ----------

test('门禁：纯数字段路径判 phantomEndpoint', () => {
  const bad = tableOf(
    '| DC-118 | 全模块 | 错误推测-clientId-空值 | ② 数据 / 错误推测法 | 异常 | 接口 /130/145/147/153/155 已部署且可访问；已准备合法入参 | clientId="" | 1. 调用 POST /custody/preAuth | 按必填规则拒绝 | 中 | |',
  );
  const r = checkDeliverable(bad, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const hit = (r.cases || []).find((c) => (c.id || '') === 'DC-118');
  assert.ok(hit);
  assert.ok((hit.reasons || []).includes('phantomEndpoint'), `未判幻影接口：${JSON.stringify(hit.reasons)}`);
});

test('门禁：真实接口路径不误杀', () => {
  const good = tableOf(
    '| DC-119 | 全模块 | 错误推测-clientId-空值 | ② 数据 / 错误推测法 | 异常 | 接口 /custody/preAuth 已部署且可访问 | clientId="" | 1. 调用 POST /custody/preAuth | 按必填规则拒绝 | 中 | |',
  );
  const r = checkDeliverable(good, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const flagged = (r.cases || []).some((c) => (c.reasons || []).includes('phantomEndpoint'));
  assert.equal(flagged, false, '真实接口被误杀');
});

test('确定性修复：幻影路径换成同行步骤里的真实接口', () => {
  const text = '| DC-118 | 全模块 | 错误推测-clientId-空值 | ② 数据 / 错误推测法 | 异常 | 接口 /130/145/147/153/155 已部署且可访问；已准备合法入参 | clientId="" | 1. 调用 POST /custody/preAuth | 按必填规则拒绝 | 中 | |';
  const r = applyPhantomEndpointRepair(text, [{ path: '/custody/preAuth' }]);
  assert.equal(r.applied, 1);
  assert.equal(/130\/145/.test(r.text), false, `幻影路径没删掉：${r.text}`);
  assert.match(r.text, /\/custody\/preAuth/);
});

// ---------- ③ 占位输入 ----------

test('占位：abcdefghij 顺延串被识别并修复（边界场景保长度）', () => {
  const rep = repairPlaceholderInput('clientId="abcdefghijklmnopqrstuvwxyz012345"', '等价类-clientId-长度合法');
  assert.equal(rep.repaired, true, '未识别顺延串');
  const inner = rep.input.replace(/^clientId="?/, '').replace(/"$/, '');
  assert.equal(inner.length, 32, `边界场景必须保长度，实际 ${inner.length}`);
  assert.equal(/abcdefghij/i.test(rep.input), false, '修复后仍是顺延串');
});

test('占位：步骤里出现 AAAA…/abcdefghij… 也判 placeholderInput', () => {
  const bad = tableOf(
    '| TC-048 | 凭证校验 | creditToken 长度 64 边界 | ② 数据 / 边界值分析法 | 边界 | credit_token VARCHAR(64) | creditToken="CT2026" | 1. 构造 creditToken64="AAAA…"（共 64 个 A） 2. 调用 /custody/validate | 正常接受（可判定：业务成功码 resultcode=103000） | 高 | |',
  );
  const r = checkDeliverable(bad, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const hit = (r.cases || []).find((c) => (c.id || '') === 'TC-048');
  assert.ok(hit);
  assert.ok((hit.reasons || []).includes('placeholderInput'), `步骤占位未判：${JSON.stringify(hit.reasons)}`);
});

// ---------- ④ 重试时门禁不能用被追加过的输入 ----------

test('门禁用「原始输入」而不是被追加过修复指引的 taskInput', () => {
  const src = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  // ① spawnAgentSession 里定义 gateOriginalInput（options 优先，回退 taskInput）
  assert.match(src, /const gateOriginalInput = \(options && options\.originalInput\) \|\| taskInput \|\| '';/);
  // ② 门禁循环里的调用全部改用它
  const fixed = [...src.matchAll(/originalInput:\s*gateOriginalInput,/g)].length;
  const leftover = [...src.matchAll(/originalInput:\s*task\.originalInput \|\| taskInput/g)].length;
  assert.ok(fixed >= 5, `改用 gateOriginalInput 的门禁调用点太少：${fixed}`);
  assert.equal(leftover, 0, `门禁仍直接用重试后的输入：${leftover} 处`);
  // ③ executeTaskAsync 要把 task.originalInput 通过 options 传进来
  assert.match(src, /originalInput: task\.originalInput \|\| '',/);
});

test('用例生成提示词补充三类约束（成功码/接口路径/占位输入）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const start = src.indexOf("'test-case-generator': `你是测试中台");
  assert.ok(start > 0, '找不到用例生成提示词');
  const block = src.slice(start, start + 40000);
  assert.match(block, /业务成功码只能取自原文的返回码表/, '缺少成功码约束');
  assert.match(block, /接口路径只能取自原文的「接口地址」/, '缺少接口路径约束');
  assert.match(block, /禁止 AAAA…、abcdefghij…/, '缺少占位输入约束');
});

test('9dem 边界/等价类生成器不再用 AAAA 占位（长度保持不变）', () => {
  const dm = require(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js'));
  const spec = {
    inputSpec: {
      clientId: { type: 'string', minLength: 6, maxLength: 32 },
      sign: { type: 'string', minLength: 32, maxLength: 32 },
    },
  };
  const eq = dm.genEquivalence(spec);
  const bd = dm.genBoundary(spec);
  const cases = [...(eq.cases || []), ...(bd.cases || [])];
  assert.ok(cases.length > 0, '生成器没有产出用例');
  for (const c of cases) {
    assert.equal(/A{4,}/.test(String(c.input || '')), false, `仍是 AAAA 占位：${c.name} / ${c.input}`);
  }
  // 长度必须保住（边界用例的判据）
  const lenCase = cases.find((c) => /32字符/.test(String(c.name)) && /sign/.test(String(c.name)));
  if (lenCase) {
    const m = String(lenCase.input).match(/sign="([^"]*)"/);
    assert.ok(m && m[1].length === 32, `长度没保住：${lenCase.input}`);
    assert.match(m[1], /^[0-9a-f]+$/, `sign 应为十六进制样例：${m[1]}`);
  }
});
