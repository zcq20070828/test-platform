/**
 * 生产任务 0b17c7fc「修复过的问题又复发」根因（2026-12-10）
 *
 * 现场：生产环境输出仍被判「审核不通过」，未过项里有「断言可判定」
 * 「输入数据一致性」「模板残留」等前几天刚修过的检查。
 *
 * 做法：把生产原文与交付物拉下来，用当前 dev 门禁回放 —— 确认**不是旧代码**，
 * 而是这批判据在中文需求上有系统性误判 + 生成器模板词泄漏。
 *
 * 本文件锁住五类根因：
 *   ① 中文字段概念被判「编造字段名」（手机号→phone，40 条受影响）
 *   ② 边界用例「输入 vs 前置」被判数据不一致（DC-002/003/006）
 *   ③ 图片文件名 / 配置 key 被判「编造库表列」（tag_new.png、marketing.switch）
 *   ④ 9dem 九维必测点在 hasAny=false 时完全不改写，模板词原样落地
 *      （PF-002 的 SOLD_OUT、NW-004/CP-003 的 readyState）
 *   ⑤ 接口用例附带的 UI 一致性校验被判「接口/UI 断言错配」（DC-007/DC-034）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

import {
  checkInventedFieldNames,
  checkCaseDataConsistency,
  checkInventedDbObjects,
  checkTemplateResidue,
  checkAssertionKindMismatch,
  applyTemplateResidueRepair,
  parseCaseTable,
} from '../lib/case-quality-gate.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const dimensionCases = require(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'dimension-cases.js'));

// 生产原文片段（云朵中心签到/AI豆需求：只有接口名称，没有路径与码表）
const REAL_INPUT = [
  'APP-我的界面云朵中心及任务活动需求',
  '',
  '1、顶部展示云朵中心AI豆数量（APP13.4.2）',
  '营销平台提供接口：云朵中心AI豆查询接口',
  '请求信息：手机号/userid',
  '返回信息：拥有的AI豆数量、标签图、跳转链接',
  '逻辑：标签图支持根据用户属性/场景返回不一样的图，支持配置，规则参考下表',
  '',
  '2、云朵中心签到进度条（APP13.4.3）',
  '营销平台提供：云朵中心签到状态查询接口',
  '请求信息：手机号/userid',
  '返回信息：本月已签到天数、跳转链接、每日签到状态、连签礼标识、连签礼图标',
  '',
  '3、任务列表',
  '营销平台提供：任务列表查询接口',
  '返回信息：任务名称、任务状态、奖励、跳转链接',
].join('\n');

const HEADER = '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |';
const SEP = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
const tableOf = (...rows) => [HEADER, SEP, ...rows].join('\n');

// ---------- ① 中文字段概念 → 英文字段名 ----------

test('「手机号」翻译成 phone 不算编造字段（生产 DC 批 40 条受影响）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-001 | AI豆 | 等价类-phone 合法 | ② 数据 / 等价类划分法 | 正常 | 账号已登录 | phone="13800138000" | 1. 调用接口 | resultcode=200 | 高 | |',
  )).cases;
  const r = checkInventedFieldNames(cases, REAL_INPUT);
  assert.deepEqual(r.invented, [], `phone 被判编造：${JSON.stringify(r.invented)}`);
});

test('「AI豆数量」翻译成 aiBeanCount 不算编造', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-002 | AI豆 | 返回数量 | ② 数据 / 等价类划分法 | 正常 | 账号已登录 | phone="13800138000" | 1. 调用接口读 data.aiBeanCount | resultcode=200 | 高 | |',
  )).cases;
  const r = checkInventedFieldNames(cases, REAL_INPUT);
  assert.deepEqual(r.invented, []);
});

test('真编造的字段仍然判出来（不能因噎废食）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-003 | A | B | ② 数据 / 等价类划分法 | 正常 | x | requirement="abc" | 1. 调用 | resultcode=200 | 高 | |',
  )).cases;
  const r = checkInventedFieldNames(cases, REAL_INPUT);
  assert.ok(r.invented.includes('requirement'), `真编造没判出：${JSON.stringify(r.invented)}`);
});

// ---------- ② 边界用例的输入 vs 前置 ----------

test('边界用例：输入与前置本就不同，不判数据不一致', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-002 | AI豆 | 等价类-phone 长度过短（10 位） | ② 数据 / 等价类划分法 | 异常 | 同上；账号 phone=13800138000 已登录 | phone="1380013800" | 1. 调用接口 phone=1380013800 | resultcode≠200 | 中 | |',
  )).cases;
  const r = checkCaseDataConsistency(cases);
  assert.equal(r.violations.length, 0, `边界用例被误判：${JSON.stringify(r.violations)}`);
});

test('边界用例：输入与步骤不一致仍然判（那才是真矛盾）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-008 | 全模块 | 边界值-phone-minLength(11字符) | ② 数据 / 边界值分析法 | 边界 | 已准备 phone="13800138000" | phone="13800138000" | 1. 构造输入：phone="AAAAAAAAAAA" | 按边界规则处理 | 中 | |',
  )).cases;
  const r = checkCaseDataConsistency(cases);
  assert.equal(r.violations.length, 1, '输入与步骤真矛盾没判出');
  assert.match(r.violations[0].detail, /phone/);
});

test('非边界用例的三处不一致仍然判（回归保护）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-001 | 通用鉴权 | 合法请求头 | ② 数据 / 等价类划分法 | 正常 | clientId=CID139MAIL0001 已注册 | Header: clientId=CID139MAIL0001 | 1. 调用 POST /custody/preAuth，Header 带 clientId=C139APP001 | resultcode=103000 | 高 | |',
  )).cases;
  const r = checkCaseDataConsistency(cases);
  assert.equal(r.violations.length, 1, '真不一致没判出');
});

// ---------- ③ 图片文件名 / 配置 key 不算库表列 ----------

test('图片资源文件名不算「编造库表列」', () => {
  const text = tableOf(
    '| DC-093 | AI豆 | 判定表-新客标签图 | ② 数据 / 判定表法 | 正常 | 营销平台标签图配置存在规则「用户属性=新用户 → 标签图 A（tag_new.png）」 | phone="13700137000" | 1. 调用接口 | resultcode=200 | 高 | |',
  );
  const r = checkInventedDbObjects(text, REAL_INPUT);
  assert.deepEqual(r.invented, [], `图片名被判库表列：${JSON.stringify(r.invented)}`);
});

test('运营平台配置 key 不算「编造库表列」', () => {
  const text = tableOf(
    '| DC-052 | 签到 | 场景-正常加载 | ③ 流程 / 场景法 | 正常 | 签到开关 marketing.switch.sign_status_query=on；三接口可访问 | phone="13800138000" | 1. 登录进入我的页 | 正常展示 | 中 | |',
  );
  const r = checkInventedDbObjects(text, REAL_INPUT);
  assert.deepEqual(r.invented, [], `配置 key 被判库表列：${JSON.stringify(r.invented)}`);
});

test('真编造的「表.列」仍然判出来', () => {
  const text = tableOf(
    '| DC-001 | A | B | ② 数据 / 等价类划分法 | 正常 | 查询数据库表 uid_binding.bind_status 字段 | a=1 | 1. 落库 | 成功 | 高 | |',
  );
  const r = checkInventedDbObjects(text, REAL_INPUT + '\n涉及数据表：auth_token', { minIdentifiers: 1 });
  assert.ok(r.invented.length > 0, `真编造表列没判出（found=${JSON.stringify(r)}）`);
});

// ---------- ④ 九维必测点的模板词泄漏 ----------

test('需求无电商/长连接时，九维必测点不产出 SOLD_OUT / readyState', () => {
  const out = dimensionCases.generateDimensionCases({ task: REAL_INPUT });
  const cases = out?.cases || [];
  assert.ok(cases.length > 0, '没生成必测点用例');
  const leaked = cases.filter((c) => /SOLD_OUT|readyState|text\/event-stream|事件流/.test(`${c.name} ${c.steps} ${c.expected}`));
  assert.equal(leaked.length, 0,
    `模板词泄漏 ${leaked.length} 条：${leaked.slice(0, 3).map((c) => `${c.id} ${String(c.expected).slice(0, 50)}`).join(' | ')}`);
});

test('必测点条数不因去模板词而减少（覆盖不降）', () => {
  const out = dimensionCases.generateDimensionCases({ task: REAL_INPUT });
  // 2026-12-14：探针改为「同维度同层级同方向」合并成参数化用例，
  // 用例条数自然少于必测点数（这是本次要的效果，不是缺陷）。
  // 覆盖率的真实载体是**必测点清单**——它必须仍然完整（42 个）。
  assert.ok((out?.cases || []).length > 0, '没有生成任何用例');
  // 2026-12-14：不适用维度改走 waivers（交付物写豁免声明），
  // 因此「清单 + 豁免维度探针」应为完整的 42。
  const waivedProbeCount = (out?.waivers || []).reduce((n, w) => n + (w.probeCount || 0), 0);
  assert.strictEqual((out?.checklist || []).length + waivedProbeCount, 42,
    `清单 ${(out?.checklist || []).length} + 豁免 ${waivedProbeCount} 应等于 42`);
  // 每个必测点都必须在清单里，且指向真实存在的用例
  const caseIds = new Set((out?.cases || []).map((c) => c.id));
  for (const item of (out?.checklist || [])) {
    assert.ok(caseIds.has(item.caseId), `必测点 ${item.probeId} 指向不存在的用例 ${item.caseId}`);
  }
});

test('却是电商需求时，保留超卖术语（不能一刀切）', () => {
  const commerce = `${REAL_INPUT}\n商品下单扣减库存，防止超卖，优惠券与购物车结算。`;
  const out = dimensionCases.generateDimensionCases({ task: commerce });
  const cases = out?.cases || [];
  const hasCommerceTerm = cases.some((c) => /超卖|库存|下单/.test(`${c.steps} ${c.expected}`));
  assert.equal(hasCommerceTerm, true, '真电商需求被误去异域化');
});

test('确定性修复：已落盘交付物的模板词可被替换掉', () => {
  const text = tableOf(
    '| PF-002 | 全模块 | 性能-并发 | ⑥ 性能 / 边界值分析法 | 边界 | 接口可访问 | 无特定输入 | 1. 并发提交 | 无超量写入，失败请求返回业务码 SOLD_OUT | 中 | |',
    '| NW-004 | 全模块 | 网络-重连 | ⑦ 网络环境 / 场景法 | 异常 | 已登录 | 保持长请求 | 1. 断开后恢复 | 恢复后自动重连，长请求 readyState=1 | 中 | |',
  );
  const r = applyTemplateResidueRepair(text, { hasCommerce: false, hasStreaming: false });
  assert.ok(r.replaced > 0, '没替换任何模板词');
  const after = checkTemplateResidue(parseCaseTable(r.text).cases, { hasCommerce: false, hasStreaming: false });
  assert.equal(after.violations.length, 0, `仍有残留：${JSON.stringify(after.violations.map((v) => v.detail))}`);
});

// ---------- ⑤ 接口用例附带的 UI 校验不算错配 ----------

test('预期已有具体业务码/字段值时，附带「页面展示一致」不算接口/UI 错配', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-007 | AI豆 | 等价类-返回取值 | ② 数据 / 等价类划分法 | 正常 | 三账号就绪 | 分别用三个 phone 查询 | 1. 调用 GET /api/v4/x?phone=1 | 三次调用均 resultcode=200；aiBeanCount 依次为 1200、0、0；页面展示与接口值一致 | 高 | |',
  )).cases;
  const r = checkAssertionKindMismatch(cases);
  assert.equal(r.violations.length, 0, `误判：${JSON.stringify(r.violations.map((v) => v.detail))}`);
});

test('XSS 用例断言「页面不弹窗」不算错配（这是正确的安全断言）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-034 | AI豆 | 安全-phone XSS | ⑤ 安全 / 错误推测法 | 异常 | 接口可访问 | phone="<script>alert(1)</script>" | 1. 调用 GET /api/v4/x | resultcode≠200 或被转义；页面不弹窗；页面渲染为纯文本 | 高 | |',
  )).cases;
  const r = checkAssertionKindMismatch(cases);
  assert.equal(r.violations.length, 0, 'XSS 用例被误判');
});

test('整句只有 UI 语义的接口用例仍然判错配（回归保护）', () => {
  const cases = parseCaseTable(tableOf(
    '| DC-047 | A | B | ② 数据 / 等价类划分法 | 正常 | x | interfaceVersion=1.0、platformType=139 | 1. 调用 POST /custody/preAuth | 页面加载返回正常且关键元素可见 | 高 | |',
  )).cases;
  const r = checkAssertionKindMismatch(cases);
  assert.equal(r.violations.length, 1, '纯 UI 断言没判出');
});
