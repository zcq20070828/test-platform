/**
 * 四项门禁检测的实际问题：从生成端修根因（2026-12-04）
 *
 * 任务 2299dc51 门禁 pass=false，四项检测各抓到真问题：
 *   ① dataConsistency：TC-021 输入列 clawUid=20240520...，步骤里却写 claw021
 *   ② assertionKind：DC-031~035 调接口却断言「页面加载返回 200 且关键元素可见」
 *   ③ codeConsistency：/custody/preAuth 在正常层出现 103001 与 103000 两套成功码
 *   ④ templateResidue：TC-170 前置写「已建立长连接（轮询或 SSE）」，需求无 SSE
 *
 * 本文件锁住「从生成端修」的部分：
 *   · 正交试验的兜底分支原来无条件写 UI 断言 → 现按组合内容判断
 *   · hasStreaming / hasCommerce 从未被赋值（门禁的豁免机制形同虚设）→ 已接通
 *   · 提示词补「同字段同值」「同接口单一成功码」两条约束
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const DESIGN = fs.readFileSync(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js'), 'utf8');
const { executeDesignMethods } = await import(
  path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js')
);
const ctxMod = await import(path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js'));
const api = ctxMod.default || ctxMod;

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 四项检测的生成端根因修复 单元测试 ===');

// ---- ② assertionKind：正交试验兜底分支 ----

t('正交试验兜底分支不再无条件写 UI 断言', () => {
  const out = executeDesignMethods({
    input: {
      hasUI: false,
      factors: { interfaceVersion: ['1.0', '2.0'], platformType: ['139', '云手机'] },
      // 2026-12-14：正交需原文有多环境要求才生成（环境因子不再无条件产出用例）
      requirementText: '需兼容 139 与云手机两类平台，接口版本 1.0/2.0 均需支持',
    },
    methods: ['orthogonal'],
  });
  const cases = out?.cases || [];
  assert.ok(cases.length > 0, '没生成正交用例');
  const uiHits = cases.filter((c) => /页面加载|关键元素可见|按钮可见/.test(String(c.expected || '')));
  assert.strictEqual(uiHits.length, 0, `${uiHits.length} 条仍含 UI 断言`);
});

t('需求有 UI 但组合含接口参数时，该条按接口语义断言', () => {
  // 托管系统就是这种：有授权页（hasUI=true），正交维度却是 interfaceVersion
  const out = executeDesignMethods({
    input: {
      hasUI: true,
      factors: { interfaceVersion: ['1.0', '2.0'], platformType: ['139', '云手机'] },
      requirementText: '有授权页；需兼容 139 与云手机平台，接口版本 1.0/2.0 均需支持',
    },
    methods: ['orthogonal'],
  });
  const cases = out?.cases || [];
  const uiHits = cases.filter((c) => /页面加载|关键元素可见/.test(String(c.expected || '')));
  assert.strictEqual(uiHits.length, 0, `含接口参数因子却仍写 UI 断言 ${uiHits.length} 条`);
});

t('纯 UI 因子仍保留 UI 断言（不误杀真实 UI 场景）', () => {
  const out = executeDesignMethods({
    input: { hasUI: true, factors: { 浏览器: ['Chrome', 'Safari'], 登录态: ['已登录', '未登录'] } },
    methods: ['orthogonal'],
  });
  const cases = out?.cases || [];
  const uiHits = cases.filter((c) => /页面加载|关键元素可见|按钮/.test(String(c.expected || '')));
  assert.ok(uiHits.length > 0, '纯 UI 因子却完全没有 UI 断言');
});

// ---- ④ templateResidue：hasStreaming/hasCommerce 接通 ----

t('requirement-context 输出 hasStreaming / hasCommerce', () => {
  const noStream = api.deriveRequirementContext('托管系统技术方案。'.repeat(20));
  assert.strictEqual(noStream.hasStreaming, false, '无 SSE 的需求被判有长连接');
  const withStream = api.deriveRequirementContext('系统通过 SSE 实时推送事件流。'.repeat(10));
  assert.strictEqual(withStream.hasStreaming, true, '有 SSE 的需求没被识别');
  const commerce = api.deriveRequirementContext('商品下单后扣减库存。'.repeat(10));
  assert.strictEqual(commerce.hasCommerce, true, '电商需求没被识别');
});

t('门禁把 hasStreaming/hasCommerce 传进模板残留检查', () => {
  const GATE = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'), 'utf8');
  const idx = GATE.indexOf('const residue = checkTemplateResidue(cases, {');
  assert.ok(idx > 0, '找不到 residue 调用');
  const block = GATE.slice(idx, idx + 400);
  assert.ok(/hasStreaming: !!\(options\.reqContext/.test(block), 'hasStreaming 没接通');
  assert.ok(/hasCommerce: !!\(options\.reqContext/.test(block), 'hasCommerce 没接通');
  // 不能有重复 key（我第一版加了两次）
  const dupCount = (block.match(/hasCommerce:/g) || []).length;
  assert.strictEqual(dupCount, 1, `hasCommerce 出现了 ${dupCount} 次`);
});

// ---- ①③ 提示词补约束 ----

t('提示词要求「同一字段同一值」与「同接口单一成功码」', () => {
  assert.ok(/同一条用例内，同一字段必须用同一个值/.test(SERVER), '缺同字段同值约束');
  assert.ok(/同一接口在「正常」层只能有一个成功码/.test(SERVER), '缺同接口单一成功码约束');
  // 两条都要点出门禁 reason，便于模型自查
  assert.ok(/dataConsistency/.test(SERVER), '没提 dataConsistency');
  assert.ok(/codeConsistency/.test(SERVER), '没提 codeConsistency');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
