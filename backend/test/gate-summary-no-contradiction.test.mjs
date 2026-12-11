/**
 * 门禁结论文案不能自相矛盾（2026-12-11）
 *
 * 生产截图：
 *   上半句：152/159 条可用（95.6%）**未达标**（未过项：数量自相矛盾）
 *   下半句：可用率 95.6% **达标**（阈值 95%）
 * 用户直接指出「同一条信息上下矛盾」。
 *
 * 根因：`buildSummary` 的 verdict 只比可用率一项，却写成「达标」这种整体结论；
 * 而整体 pass 是 24 项检查的与集。可用率过了、别的项没过时，两句话打架。
 *
 * 修法：把整体 pass 与未过项名称传进 buildSummary，
 * 可用率过了但整体没过时写「≥ 阈值，但整体未达标（未过项：…）」。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const { checkDeliverable } = await import(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

/** 去掉所有「未达标 / 不达标」后仍出现「达标」= 存在孤立断言，即矛盾 */
function hasBarePassClaim(text) {
  return /达标/.test(String(text).replace(/未达标/g, '').replace(/不达标/g, ''));
}

console.log('=== 门禁文案一致性 ===');

t('可用率达标但数量矛盾 → 不得声称「达标」', () => {
  const md = [
    '# 测试用例',
    '',
    '本系统接口共 13 个返回码，实际列举 103000 至 110044 共 14 个。',
    '',
    '| 用例编号 | 用例名称 | 维度 | 层级 | 输入数据 | 执行步骤 | 预期结果 |',
    '|---|---|---|---|---|---|---|',
    '| TC-001 | a | ② 数据 / 等价类划分法 | 正常 | x=1 | 1.输入 2.提交 | 返回 200，含 token 字段 |',
  ].join('\n');
  const r = checkDeliverable(md, { minUsabilityRate: 0.85, requireDimensionCoverage: false });
  assert.strictEqual(r.usabilityPass, true, '构造前提：可用率应达标');
  assert.strictEqual(r.quantityPass, false, '构造前提：数量检查应不通过');
  assert.strictEqual(r.pass, false, '构造前提：整体应不通过');
  assert.ok(!hasBarePassClaim(r.summary.text),
    `summary 声称达标但整体未通过：${r.summary.text}`);
  assert.match(r.summary.verdict, /但整体未达标/, `缺「但整体未达标」：${r.summary.verdict}`);
  assert.match(r.summary.verdict, /数量自相矛盾/, `未指出未过项：${r.summary.verdict}`);
});

t('可用率自身不达标 → 明确写「未达标（阈值）」', () => {
  const md = [
    '| 用例编号 | 用例名称 | 维度 | 层级 | 输入数据 | 执行步骤 | 预期结果 |',
    '|---|---|---|---|---|---|---|',
    '| TC-001 | a | ② 数据 / 等价类划分法 | 正常 | x=1 | 1.输入 | 正常处理 |',
    '| TC-002 | b | ② 数据 / 等价类划分法 | 正常 | x=2 | 1.输入 | 校验通过 |',
  ].join('\n');
  const r = checkDeliverable(md, { minUsabilityRate: 0.85, requireDimensionCoverage: false });
  assert.strictEqual(r.pass, false);
  assert.match(r.summary.verdict, /可用率 .* 未达标（阈值/);
  assert.ok(!/但整体未达标/.test(r.summary.verdict), '可用率本身没过时不该重复「整体未达标」');
});

t('整体通过 → 正常写「达标」，不出现「整体未达标」', () => {
  const md = [
    '| 用例编号 | 用例名称 | 维度 | 层级 | 输入数据 | 执行步骤 | 预期结果 |',
    '|---|---|---|---|---|---|---|',
    '| TC-001 | a | ② 数据 / 等价类划分法 | 正常 | x=1 | 1.输入 2.提交 | 返回 200，含 token 字段 |',
  ].join('\n');
  const r = checkDeliverable(md, { minUsabilityRate: 0.5, requireDimensionCoverage: false });
  assert.strictEqual(r.pass, true, `构造前提不成立：${r.summary.text}`);
  assert.match(r.summary.verdict, /达标（阈值/);
  assert.ok(!/整体未达标/.test(r.summary.verdict), '整体已通过却写了未达标');
});

t('前端：summary 已带未过项时头部不重复列', () => {
  const store = fs.readFileSync(path.join(ROOT, 'frontend/src/stores/main.ts'), 'utf8');
  assert.ok(/const summaryHasChecks = \/未过项\/\.test\(String\(data\.summary \|\| ''\)\)/.test(store),
    '缺少「summary 已带未过项则头部不重复」的判断');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
