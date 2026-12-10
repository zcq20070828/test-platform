/**
 * 四项「剩余未过项」的根因回归（2026-12-10）
 *
 * 生产任务 5fc4d268 四轮审核（58/61/53、门禁 8 项未过）里，12-09 那轮只修了
 * 成功码/幻影接口/占位输入三类，剩下四项一直没人动：
 *   ① 断言可判定：DC 批 34 条写「返回 4xx」、25 条写「返回 2xx」，
 *      而原文每个接口都是 HTTP+JSON + resultCode 业务码，交付物文首也自述
 *      「一律 HTTP 200 + resultCode，不存在 4xx/5xx」—— 自相矛盾却被门禁放行。
 *   ② 输入数据一致性：TC-001 前置 clientId=CID139MAIL0001、步骤 C139APP001，
 *      判得出（112 条）却**只判不修**，每轮重试原样复发。
 *   ③ 同接口成功码唯一：endpointCodes 恒为 {} → 检查整项 skipped；
 *      真正的冲突（TC-007 vs TC-012 同前置却 103001/103000）只靠 codeConsistency 兜，
 *      而那条也没挂到行上，模型无从下手。
 *   ④ 无明文凭据：把 `password=8c7d…（"123456" 加密得到的密文）` 判成明文凭据。
 *
 * 本文件用生产原文片段与真实行做真值校验。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
const rc = require(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js'));

const HEADER = '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |';
const SEP = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
const tableOf = (...rows) => [HEADER, SEP, ...rows].join('\n');

// 生产 5fc4d268 的原文片段（接口地址与返回码表）
const REAL_INPUT = [
  '托管系统技术方案',
  '',
  '**2.1、预凭证接口**',
  '接口名称：预凭证接口',
  '接口地址：/custody/preAuth',
  '通信协议：HTTP+JSON',
  '',
  '返回结果示例',
  '{',
  '"resultCode": "103000",',
  '"desc": "成功",',
  '}',
  '',
  '**2.2、凭证校验接口**',
  '接口名称：凭证校验接口',
  '接口地址：/custody/validate',
  '通信协议：HTTP+JSON',
  '',
  '返回码及其描述',
  '| 返回码 | 返回码描述 |',
  '| --- | --- |',
  '| 103000 | 成功 |',
  '| 103001 | 返回授权页信息 |',
  '| 103101 | 错误的请求签名 |',
  '| 103308 | 手机不合法 |',
].join('\n');

const REQ_CTX = {
  successCode: { code: '103000', field: 'resultCode' },
  codeTable: {
    103000: '成功',
    103001: '返回授权页信息',
    103101: '错误的请求签名',
    103308: '手机不合法',
  },
  endpoints: [{ path: '/custody/preAuth' }, { path: '/custody/validate' }],
};

// ---------- ① 断言可判定 ----------

test('原文有业务码体系时，「返回 4xx」不是可判定断言', () => {
  const r = gate.inspectAssertion(
    '拒绝并提示长度不足（可判定：返回 4xx 状态码，响应体含错误描述）',
    { successCode: '103000', errorCodes: [] },
  );
  assert.equal(r.verifiable, false, '4xx 区间被当成有效判据');
  assert.match(r.reason, /状态码区间/);
});

test('原文有业务码体系时，「返回 2xx」同样不可判定', () => {
  const r = gate.inspectAssertion('正常接受并处理（可判定：返回 2xx 状态码）', { successCode: '103000' });
  assert.equal(r.verifiable, false, '2xx 区间被当成有效判据');
});

test('原文没有码体系时，4xx 区间仍是唯一可用判据（不能误杀）', () => {
  const r = gate.inspectAssertion('拒绝并提示长度不足（可判定：返回 4xx 状态码，响应体含错误描述）', {});
  assert.equal(r.verifiable, true, '无码体系的需求被误杀');
});

test('具体业务码仍是可判定断言', () => {
  const r = gate.inspectAssertion('HTTP 200；resultCode="103000"、desc="成功"', { successCode: '103000' });
  assert.equal(r.verifiable, true);
});

test('「不返回 4xx」是排除条件，不是期望值（不算区间断言）', () => {
  const r = gate.inspectAssertion('返回 200 且不返回 4xx', { successCode: '103000' });
  assert.equal(r.verifiable, true);
});

test('门禁把码表上下文透传到逐条断言判定', () => {
  const text = tableOf(
    '| DC-053 | 全模块 | 等价类-clientId-过短 | ② 数据 / 等价类划分法 | 异常 | 接口 /custody/preAuth 已部署 | clientId="" | 1. 调用 POST /custody/preAuth | 拒绝并提示长度不足（可判定：返回 4xx 状态码） | 中 | |',
  );
  const r = gate.checkDeliverable(text, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const hit = (r.cases || []).find((c) => c.id === 'DC-053');
  assert.ok(hit, '没判出 DC-053');
  assert.ok((hit.reasons || []).includes('weakAssertion'), `4xx 断言未判不可判定：${JSON.stringify(hit.reasons)}`);
});

// ---------- ② 输入数据一致性 ----------

test('Header:/Body: 前缀不再吞掉真正的字段名', () => {
  const text = tableOf(
    '| TC-901 | 通用鉴权 | 合法请求头 | ② 数据 / 等价类划分法 | 正常 | clientId=CID139MAIL0001 已注册 | Header: clientId=CID139MAIL0001、traceId=TR20261204103000123 | 1. POST /custody/preAuth，Header 带 clientId=C139APP001 | HTTP 200 | 高 | |',
  );
  const r = gate.checkCaseDataConsistency(gate.parseCaseTable(text).cases);
  assert.equal(r.violations.length, 1, '真实 clientId 冲突没判出');
  assert.match(r.violations[0].detail, /clientid/);
});

test('确定性修复：步骤里的 clientId 统一成输入列的值', () => {
  const text = tableOf(
    '| TC-902 | 通用鉴权 | 合法请求头 | ② 数据 / 等价类划分法 | 正常 | clientId=CID139MAIL0001 已注册 | Header: clientId=CID139MAIL0001 | 1. POST /custody/preAuth，Header 带 clientId=C139APP001 | HTTP 200 | 高 | |',
  );
  const fixed = gate.applyDataConsistencyRepair(text);
  assert.ok(fixed.applied >= 1, '没有修任何行');
  assert.match(fixed.text, /clientId=CID139MAIL0001/);
  assert.doesNotMatch(fixed.text, /C139APP001/);
  // 修完必须真的不再报不一致
  const after = gate.checkCaseDataConsistency(gate.parseCaseTable(fixed.text).cases);
  assert.equal(after.violations.length, 0, '修完仍报不一致');
});

test('逐请求字段（traceId/sign/timestamp）不算三处不一致', () => {
  const text = tableOf(
    '| TC-903 | 通用鉴权 | 多次请求 | ② 数据 / 等价类划分法 | 正常 | traceId=TR001 已准备 | traceId=TR001、sign=e3b0c44298fc1c149afbf4c8996fb924 | 1. 第 1 次请求 traceId=TR002、sign=9f2c8b1d4e5a6f708b9c0d1e2f3a4b5c | HTTP 200 | 高 | |',
  );
  const r = gate.checkCaseDataConsistency(gate.parseCaseTable(text).cases);
  assert.equal(r.violations.length, 0, '逐请求字段被误判为不一致');
});

test('变量名（S64/N128）不算字面值不一致', () => {
  const text = tableOf(
    '| TC-904 | 边界 | clawUid 长度 64 | ② 数据 / 边界值分析法 | 边界 | claw_uid 定义 VARCHAR(64) | clawUid=202405201234567890abcdef12345678 | 1. 构造 64 个字符的字符串 S64，Body 传 clawUid=S64 | HTTP 200 | 高 | |',
  );
  const r = gate.checkCaseDataConsistency(gate.parseCaseTable(text).cases);
  assert.equal(r.violations.length, 0, '变量名被当成不一致');
});

test('下划线与驼峰不再被当成两个字段', () => {
  const text = tableOf(
    '| TC-905 | 边界 | clawUid 一致性 | ② 数据 / 边界值分析法 | 正常 | claw_uid=202405201234567890abcdef12345678 | clawUid=202405201234567890abcdef12345678 | 1. 调用 POST /custody/validate，Body 传 clawUid=202405201234567890abcdef12345678 | HTTP 200 | 高 | |',
  );
  const r = gate.checkCaseDataConsistency(gate.parseCaseTable(text).cases);
  assert.equal(r.violations.length, 0, '下划线/驼峰被当成不同字段');
});

test('修复不会把 uid 的值写到 claw_uid 上（键名前缀陷阱）', () => {
  const text = tableOf(
    '| TC-906 | 边界 | clawUid 冲突 | ② 数据 / 边界值分析法 | 正常 | claw_uid=202405201234567890abcdef12345678 | clawUid=202405201234567890abcdef12345678、uid=U10086 | 1. 查 uid_binding 中 claw_uid=202405201234567890abcdef12345678、uid=U10086 | HTTP 200 | 高 | |',
  );
  const fixed = gate.applyDataConsistencyRepair(text);
  const row = gate.parseCaseTable(fixed.text).cases[0];
  assert.match(row.input, /clawUid=202405201234567890abcdef12345678/, 'clawUid 被写坏');
  assert.doesNotMatch(row.input, /clawUid=U10086/, 'uid 的值被写到 clawUid 上');
});

test('数据一致性问题必须挂到用例行上（否则外科式修复拿不到）', () => {
  const text = tableOf(
    '| TC-907 | 通用鉴权 | 合法请求头 | ② 数据 / 等价类划分法 | 正常 | clientId=CID139MAIL0001 已注册 | Header: clientId=CID139MAIL0001 | 1. POST /custody/preAuth，Header 带 clientId=C139APP001 | HTTP 200；resultCode="103000" | 高 | |',
  );
  const r = gate.checkDeliverable(text, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  const hit = (r.cases || []).find((c) => c.id === 'TC-907');
  assert.ok(hit, '不一致的行没进待修清单');
  assert.ok((hit.reasons || []).includes('dataConsistency'), `缺 dataConsistency：${JSON.stringify(hit.reasons)}`);
  const prompt = gate.buildSurgicalRepairPrompt(r, {});
  assert.match(prompt, /\| 开拓|输入数据/, '补丁表里没有输入数据列');
});

// ---------- ③ 同接口成功码唯一 ----------

test('endpointCodes 按「接口地址」分段提取，不再恒为空', () => {
  const map = rc.extractEndpointCodes(REAL_INPUT);
  assert.deepEqual(map['/custody/preAuth'], ['103000'], `preAuth 码提取失败：${JSON.stringify(map)}`);
});

test('JSON 形态的 "resultCode": "103000" 也能读到', () => {
  const map = rc.extractEndpointCodes('接口地址：/custody/preAuth\n"resultCode": "103000",');
  assert.deepEqual(map['/custody/preAuth'], ['103000']);
});

test('门禁不再因 endpointCodes 为空整项 skipped', () => {
  const text = tableOf(
    '| TC-908 | 预凭证 | 正常流程 | ② 数据 / 等价类划分法 | 正常 | clientId 已注册 | clientId=CID1 | 1. 调用 POST /custody/preAuth | HTTP 200；resultCode="103000" | 高 | |',
  );
  // 用真实推导出的上下文（生产链路里 server.js 就是这么取 ctx 的，见 12-09 的 gateOriginalInput 修复）
  const derived = rc.deriveRequirementContext(REAL_INPUT);
  const r = gate.checkDeliverable(text, { originalInput: REAL_INPUT, reqContext: derived });
  assert.equal(r.fabrication.endpointCodeSkipped, null, '仍然 skipped');
  assert.ok(r.fabrication.endpointCodeChecked >= 1, '一条都没检查');
});

test('同接口同前置却给两套成功码 → 判冲突并挂到行上', () => {
  const text = tableOf(
    '| TC-909 | 预凭证 | 未绑定-甲 | ② 数据 / 等价类划分法 | 正常 | uid_binding 无该三元组记录 | clientId=CID1 | 1. 调用 POST /custody/preAuth | HTTP 200；resultCode="103001" | 高 | |',
    '| TC-910 | 预凭证 | 未绑定-乙 | ② 数据 / 等价类划分法 | 正常 | uid_binding 无该三元组记录 | clientId=CID1 | 1. 调用 POST /custody/preAuth | HTTP 200；resultCode="103000" | 高 | |',
  );
  const r = gate.checkDeliverable(text, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  assert.equal(r.codeConsistencyPass, false, '真冲突没判出');
  const ids = (r.cases || []).filter((c) => (c.reasons || []).includes('codeConsistency')).map((c) => c.id);
  assert.ok(ids.includes('TC-909') && ids.includes('TC-910'), `冲突没挂到行上：${JSON.stringify(ids)}`);
});

test('一条用例内显式写分支条件的，豁免（103001/103000 是不同分支）', () => {
  const text = tableOf(
    '| TC-911 | 预凭证 | 分支写法 | ② 数据 / 等价类划分法 | 正常 | clientId 已注册 | clientId=CID1 | 1. 调用 POST /custody/preAuth | 当 uid_binding 不存在绑定记录时 resultCode="103001"；当存在有效绑定记录时 resultCode="103000" | 高 | |',
  );
  const r = gate.checkDeliverable(text, { originalInput: REAL_INPUT, reqContext: REQ_CTX });
  assert.equal(r.codeConsistencyPass, true, '正确的分支写法被误杀');
});

test('码表里定义为失败的码不计入「成功码套数」', () => {
  const cc = gate.checkCodeConsistencyPerEndpoint(
    gate.parseCaseTable(tableOf(
      '| TC-912 | 预凭证 | 正常 | ② 数据 / 等价类划分法 | 正常 | clientId 已注册 | clientId=CID1 | 1. 调用 POST /custody/preAuth | HTTP 200；resultCode="103000" | 高 | |',
      '| TC-913 | 预凭证 | 签名错 | ② 数据 / 等价类划分法 | 正常 | clientId 已注册 | clientId=CID1 | 1. 调用 POST /custody/preAuth | HTTP 200；resultCode="103101" | 高 | |',
    )).cases,
    { codeTable: REQ_CTX.codeTable },
  );
  assert.equal(cc.violations.length, 0, '错误码被算成「另一套成功码」');
});

// ---------- ④ 无明文凭据 ----------

test('AES 密文样例（password=32 位小写 hex，同行注明加密）不算明文凭据', () => {
  const text = '| TC-914 | x | n | 维度 | 正常 | p | Header: clientId=CID1；Body: password=8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f（"123456" 用同一密钥加密的密文） | 1. 调用 | HTTP 200 | 高 | |';
  const r = gate.checkPlaintextCredentials(text);
  assert.equal(r.overLimit, false, `密文样例被判成明文凭据：${JSON.stringify(r.hits)}`);
});

test('真正的 ClientSecret 仍然要判出来（不能因噎废食）', () => {
  const r = gate.checkPlaintextCredentials('| ClientSecret | AbCd1234EfGh5678IjKl9012 |');
  assert.equal(r.overLimit, true, '真密钥漏判');
  assert.equal(r.hits[0].label.toLowerCase().includes('clientsecret'), true);
});

test('打码 / 占位 / 说明文字仍然不误判', () => {
  assert.equal(gate.checkPlaintextCredentials('| ClientSecret | AbCd****9012 |').overLimit, false);
  assert.equal(gate.checkPlaintextCredentials('| ClientSecret | <your-client-secret> |').overLimit, false);
  assert.equal(gate.checkPlaintextCredentials('ClientSecret 前 16 位用作 AES 密钥').overLimit, false);
});

/**
 * 登录类用例里构造的密码是测试数据，不是凭据泄漏（2026-12-10）
 *
 * 现场：dev 任务 06611629 测「用户名/密码登录」，用例写
 *   `username=usr001；password=Abc123456`
 *   `password=Abc12345678901234567`（20 位，测长度上限）
 *   `password=Abc123456789012345678`（21 位，测上限+1）
 * 门禁判「无明文凭据」不通过，而该交付物可用率 100%，为此多跑了 2 轮重试。
 *
 * 注意边界用例的密码**本来就该超长**，不能用长度做豁免闸门——
 * 第一版加了 `length <= 16`，正好把最该豁免的 20/21/40 位全挡在外面。
 */
test('登录用例里的构造密码不算凭据泄漏', () => {
  const rows = [
    '| TC-001 | 登录 | 用户名 6 位最小长度登录成功 | ② 数据 / 等价类划分法 | 边界 | 账号 usr001 已注册 | username=usr001；password=Abc123456 | 1.输入 usr001 2.输入 Abc123456 3.登录 | 返回 200 | 高 | |',
    '| TC-008 | 登录 | 密码 20 位最大长度登录成功 | ② 数据 / 边界值分析法 | 边界 | 密码已改为 Abc12345678901234567(20 位) | password=Abc12345678901234567 | 1.输入 testuser01 2.输入密码 3.登录 | 返回 200 | 高 | |',
    '| TC-010 | 登录 | 密码 21 位被拒绝 | ② 数据 / 边界值分析法 | 异常 | 登录页已打开 | password=Abc123456789012345678 | 1.输入 testuser01 2.点击登录 | 提示密码需为 8-20 位 | 中 | |',
  ].join('\n');
  const r = gate.checkPlaintextCredentials(rows);
  assert.equal(r.overLimit, false, `登录用例的测试密码被误判：${JSON.stringify(r.hits)}`);
});

test('中文标签的真密钥仍要判（访问密钥：AKIA…）', () => {
  const r = gate.checkPlaintextCredentials('访问密钥：AKIAIOSFODNN7EXAMPLE');
  assert.equal(r.overLimit, true, '中文标签的真密钥漏判');
});

test('系统密钥不受「登录用例」豁免影响', () => {
  // 即使同一行里有「登录」字样，ClientSecret 也照判
  const r = gate.checkPlaintextCredentials('| TC-001 | 登录 | 前置 | ClientSecret=AbCd1234EfGh5678IjKl | 1.登录 | 200 |');
  assert.equal(r.overLimit, true, '系统密钥被登录语境豁免了');
});

