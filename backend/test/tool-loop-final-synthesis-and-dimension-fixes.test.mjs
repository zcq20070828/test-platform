/**
 * 工具循环用尽 / 九维用例上下文 / 豁免声明 回归测试（2026-12-17）
 *
 * 真实故障任务 7910c01c：
 *   ① test-case-generator 连续 7 次模型调用都在调工具，第 6 轮（MAX_TOOL_ITERS）
 *      结束时仍返回 toolCalls=1，最后一段 116 字过程叙述被当成交付物 → 整份模型
 *      文档丢失、文件名退化为「不知名项目测试用例」、三审 42~63 分；
 *   ② 最后一次 9dem_executor 调用里的 task 是模型简述，维度适用性误把 ⑤ 安全豁免，
 *      且 toolDimensionCases 被最后一次调用覆盖 → 门禁一直缺 ⑤ 安全 / ⑨ 兼容性；
 *   ③ 生成侧已豁免的维度没写进「## 豁免声明」时，门禁按缺维度判死。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const SKILL = path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend');
const ctxMod = require(path.join(SKILL, 'requirement-context.js'));
const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
const invoker = require(path.join(SKILL, '9dem-invoker.js'));

let passed = 0;
let failed = 0;
function t(name, fn) {
  try { fn(); passed += 1; console.log(`  ✅ ${name}`); }
  catch (e) { failed += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 工具循环收尾 / 九维上下文 / 豁免声明 回归测试 ===');

// ---------------- ① 工具轮次用尽必须强制无工具收尾 ----------------
t('MAX_TOOL_ITERS 循环退出后检查 toolCalls 仍有剩余并强制收尾生成', () => {
  const loopIdx = SERVER.indexOf('while (toolCalls.length > 0 && iter < MAX_TOOL_ITERS)');
  assert.ok(loopIdx > 0, '找不到工具循环');
  const after = SERVER.slice(loopIdx);
  const finalIdx = after.indexOf('if (toolCalls.length > 0) {');
  assert.ok(finalIdx > 0, '循环退出后没有检查剩余 toolCalls');
  const block = after.slice(finalIdx, finalIdx + 2200);
  assert.ok(/MAX_TOOL_ITERS/.test(block), '收尾逻辑未提及轮次上限');
  assert.ok(/disableTools: true/.test(block), '收尾调用没有禁用工具');
  assert.ok(/不要再调用任何工具/.test(block), '收尾指令没有禁止继续调工具');
  assert.ok(/拒绝把过程性叙述当作交付物/.test(block), '收尾为空时仍会静默接受过程叙述');
});

t('callOpenClawAPI 支持 disableTools（不向模型下发 tools）', () => {
  assert.ok(/async function callOpenClawAPI\([^)]*callOptions = \{\}\)/.test(SERVER),
    'callOpenClawAPI 未接收 callOptions');
  assert.ok(/callOptions && callOptions\.disableTools\) \? \[\] : getAgentToolSchemas\(agentId\)/.test(SERVER),
    'disableTools 未实际清空 tools');
});

// ---------------- ② 服务端权威上下文覆盖 + 维度适用性用原文 ----------------
t('9dem 调用前总是用服务端上下文覆盖模型自带 requirementContext', () => {
  assert.ok(/if \(skillId === '9dem-executor'\) \{/.test(SERVER), '未注入 requirementContext');
  assert.ok(!/skillId === '9dem-executor' && !a\.requirementContext/.test(SERVER),
    '模型自带 requirementContext 仍会绕过服务端注入');
  assert.ok(/a\.requirementContext = \{ \.\.\.modelCtx, \.\.\.ctx \}/.test(SERVER),
    '未合并/覆盖模型自带上下文');
});

t('维度适用性优先用 requirementContext.sourceText 全文', () => {
  const src = fs.readFileSync(path.join(SKILL, 'dimension-cases.js'), 'utf8');
  assert.ok(/const applicabilityText = String\(/.test(src), '未提取 applicabilityText');
  assert.ok(/assessDimensionApplicability\(applicabilityText, dim\.key\)/.test(src),
    '适用性判定仍只用 params.task');
});

const REQ_SIGN = [
  '托管系统技术方案 V2 接口文档',
  '| FR-001 | 预凭证 /custody/preAuth | 必填 clawUid、skillId、sign | 成功 resultcode=103000 |',
  '| FR-011 | 签名校验 | 签名错误返回 103101 |',
  '| FR-014 | 授权页 | 凭证授权后跳转授权页 |',
].join('\n');

t('模型 task 是简述时，安全维度按原文仍适用（不再误豁免 ⑤ 安全）', () => {
  assert.strictEqual(casesMod.assessDimensionApplicability('获取九维必测点', 'security').applicable, false,
    '前提变化：简述 task 本应不含安全关键词');
  const ctx = ctxMod.deriveRequirementContext(REQ_SIGN);
  ctx.sourceText = REQ_SIGN;
  const gen = casesMod.generateDimensionCases({ task: '获取九维必测点', requirementContext: ctx });
  const waived = new Set((gen.waivers || []).map((w) => w.key));
  assert.ok(!waived.has('security'), '安全维度仍被误豁免');
  assert.ok(gen.cases.some((c) => /⑤ 安全/.test(String(c.dimension))), '没有生成 ⑤ 安全用例');
});

t('性能/网络/终端/兼容等原文未涉及维度仍按原文正常豁免', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ_SIGN);
  ctx.sourceText = REQ_SIGN;
  const gen = casesMod.generateDimensionCases({ task: '获取九维必测点', requirementContext: ctx });
  const waived = new Set((gen.waivers || []).map((w) => w.key));
  for (const k of ['performance', 'network', 'terminal', 'compatibility']) {
    assert.ok(waived.has(k), `${k} 不该适用却被保留（原文没有写）`);
  }
});

let invokerOut = null;
let invokerErr = null;
try {
  const ctx = ctxMod.deriveRequirementContext(REQ_SIGN);
  ctx.sourceText = REQ_SIGN;
  invokerOut = await invoker.invoke({
    task: '获取九维必测点',
    dimensions: ['security'],
    includeDesignCases: false,
    requirementContext: ctx,
  });
} catch (e) {
  invokerErr = e;
}

t('实跑 9dem-invoker.invoke 仍产出 ⑤ 安全用例（非仅函数级）', () => {
  assert.ok(!invokerErr, `invoke 抛错：${invokerErr && invokerErr.message}`);
  assert.strictEqual(invokerOut.success, true, `invoke 失败：${invokerOut && invokerOut.error}`);
  const cases = invokerOut.dimensionCases || [];
  assert.ok(cases.some((c) => /⑤ 安全/.test(String(c.dimension))), 'invoke 返回缺少 ⑤ 安全用例');
});

// ---------------- ③ 跨调用合并 dimensionCases / waivers + 豁免声明补齐 ----------------
t('toolDimensionCases 按 id 合并（不覆盖前一次调用结果）', () => {
  assert.ok(/const merged = new Map\(\)/.test(SERVER), '没有合并 Map');
  assert.ok(/merged\.set\(key, c\)/.test(SERVER), '没有按 id 合并 dimensionCases');
  assert.ok(/toolDimensionCases = \[\.\.\.merged\.values\(\)\]/.test(SERVER), '未写回合并结果');
  assert.ok(!/toolDimensionCases = out\.dimensionCases;/.test(SERVER), '仍在直接覆盖');
});

t('toolDimensionWaivers 被收集/合并并传给补齐器', () => {
  assert.ok(/let toolDimensionWaivers = \[\]/.test(SERVER), '缺少 waiver 收集变量');
  assert.ok(/mergedW\.set\(key, w\)/.test(SERVER), '没有按 key 合并 waivers');
  assert.ok(/buildDimensionCasesMarkdown\(text, toolDimensionCases, gatePreview\.dimensions, toolDimensionWaivers\)/.test(SERVER),
    '补齐调用未传 waivers');
});

t('buildDimensionCasesMarkdown 补齐缺失豁免声明，已豁免的不重复写', () => {
  const start = SERVER.indexOf('function buildDimensionCasesMarkdown(');
  const end = SERVER.indexOf('\nfunction appendToPrimaryDeliverable', start);
  assert.ok(start > 0 && end > start, '找不到 buildDimensionCasesMarkdown 函数体');
  const code = SERVER.slice(start, end);
  const factory = new Function('parseCaseTableForCount', code + '\nreturn buildDimensionCasesMarkdown;');
  const build = factory(() => ({ cases: [] }));
  const dc = [{
    id: 'SD-001', dimension: '⑤ 安全 / 错误推测法', layer: '异常', name: 'SQL 注入',
    precondition: 'p', input: 'sign="x"', steps: 's', expected: 'e', priority: '中', trace: 'FR-011',
  }];
  const waivers = [
    { key: 'compatibility', label: '⑨ 兼容性', reason: '原文未要求多端或多浏览器兼容', probeCount: 4 },
    { key: 'performance', label: '⑥ 性能', reason: '原文未定义性能指标', probeCount: 4 },
  ];
  const r1 = build('| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |\n|---|---|---|---|---|---|---|---|---|---|---|',
    dc, { dimensions: [], waived: [] }, waivers);
  assert.strictEqual(r1.added, 1, '未补齐安全用例');
  assert.strictEqual(r1.waiversAdded, 2, '未补齐两项豁免声明');
  assert.ok(/## 豁免声明/.test(r1.text), '缺少豁免声明标题');
  assert.ok(/⑨ 兼容性/.test(r1.text) && /⑥ 性能/.test(r1.text), '豁免声明缺维度');
  const r2 = build('x', dc, { dimensions: [], waived: ['compatibility', 'performance'] }, waivers);
  assert.strictEqual(r2.waiversAdded, 0, '已声明豁免仍重复追加');
  assert.ok(!/## 豁免声明/.test(r2.text), '已声明豁免仍追加了豁免段');
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
