/**
 * 两条半确定性检测（2026-12-03）
 *
 * 用户要求：在 26 个 major 里继续挖可修的。这两条是「从需求原文提取规则再校验」
 * 的思路 —— 比纯语义判断可靠，但误判风险比前几轮高，所以每个都配了反向用例。
 *
 * ① sign 格式：需求明写「Md5对字符串（clientId+interfaceVersion+timestamp+traceId）
 *    进行hash处理」→ MD5 密文必然是 32 位十六进制。
 *    实测 37280014：sign 长度 31×3 / 32×2 / 33×3 / 64×1 / 7/11/19/25 各 1，
 *    唯一两条 32 位的是 `abcdefghijklmnopqrstuvwxyz012345`（含 g-z，非十六进制）。
 *    审核判 fact major「用非按签名串计算的 31~33 位串作 sign，却预期 103000」。
 *
 * ② 覆盖分析表完整性：声明的用例号必须真实存在；需求描述点名了接口时，
 *    被引用用例的步骤里必须真的出现该接口。
 *    实测 37280014：覆盖表称 FR-020（getUserInfo 限流）由 TC-107/108 覆盖，
 *    而这两条实际测的是 /custody/validate。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const {
  checkSignFormat, checkCoverageTableIntegrity,
} = await import(path.resolve(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
const ctxMod = await import(path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js'));
const api = ctxMod.default || ctxMod;

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

const SRC = '托管系统技术方案。'.repeat(12)
  + '\n| sign | 字符串 | 是 | Md5对字符串（clientId+interfaceVersion+timestamp+traceId）进行hash处理 |\n'
  // 需求描述里要带**接口路径**，判据找的是 /xxx/yyy 形态；
  // 且原文至少要有 2 个需求编号，否则被判成「无编号体系」而跳过接口吻合检查
  + '\n| FR-019 | /custody/validate 接口扩展 |\n'
  + '\n| FR-020 | /custody/getUserInfo 接口增加 clientId 限流 1000 次/分钟 |\n';

const mkCase = (id, input, steps = '1. 调用 POST /custody/getUserInfo') => ({
  id, input, steps, expected: '返回 resultcode=103000', name: id, precondition: '已准备 clawUid=CU1',
});

console.log('=== sign 格式 / 覆盖表完整性 单元测试 ===');

// ---- ① sign 格式 ----

t('sign 长度不是 32/40/64 位 → 判不可用', () => {
  const cases = [
    mkCase('DC-010', 'sign="abcdef0123456789abcdef0123456"'),      // 31 位
    mkCase('DC-011', 'sign="abcdef0123456789abcdef012345678"'),    // 33 位
  ];
  const r = checkSignFormat(cases, SRC);
  assert.strictEqual(r.overLimit, true, '长度不对没判');
  assert.ok(r.violations.some((v) => /长度 31/.test(v.detail)), '没指出 31 位');
});

t('32 位但含非十六进制字符 → 判不可用', () => {
  const r = checkSignFormat([mkCase('DC-009', 'sign="abcdefghijklmnopqrstuvwxyz012345"')], SRC);
  assert.strictEqual(r.overLimit, true, '非十六进制没判');
  assert.ok(/0-9a-f/.test(r.violations[0].detail), '没说明十六进制约束');
});

t('合法 32 位十六进制 sign 不误判', () => {
  const r = checkSignFormat([mkCase('TC-001', 'sign="a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"')], SRC);
  assert.strictEqual(r.overLimit, false, `合法 MD5 被误判：${JSON.stringify(r.violations)}`);
});

t('需求没声明 Md5/hash 时跳过（不硬套）', () => {
  const noMd5 = '普通需求。'.repeat(30);
  const r = checkSignFormat([mkCase('TC-001', 'sign="abc"')], noMd5);
  assert.strictEqual(r.skipped, 'source-does-not-declare-md5');
  assert.strictEqual(r.overLimit, false);
});

t('sign 值写成「按规则计算」这类说明不误判', () => {
  const r = checkSignFormat([mkCase('TC-002', 'sign="按签名规则计算"')], SRC);
  assert.strictEqual(r.overLimit, false, '说明性取值被误判');
});

t('异常/边界用例故意用非法 sign 作为输入 → 不误判（实测 7910c01c）', () => {
  const mk = (id, layer, name, input) => ({
    ...mkCase(id, input),
    layer,
    name,
    expected: '接口拒绝该非法输入（不返回成功码 103000）',
  });
  const cases = [
    mk('DC-031', '异常', '错误推测-sign-超长输入', 'sign="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef01"'),
    mk('DC-032', '异常', '错误推测-sign-特殊字符', 'sign="!@#$%^&*()_+<>?/\\~`"'),
    mk('DC-034', '异常', '错误推测-sign-XSS 载荷', 'sign="<script>alert(1)</script>"'),
    mk('DC-035', '异常', '错误推测-sign-全角/emoji', 'sign="测试😀ＡＢＣ"'),
    mk('UD-005', '边界', '用户-会话超时与重复登录被正确处理', 'sign="00000000000000000000000000000000"'),
  ];
  const r = checkSignFormat(cases, SRC);
  assert.strictEqual(r.overLimit, false, `负向用例被误判：${JSON.stringify(r.violations)}`);
  assert.ok(r.skippedNegative >= 5, `负向用例跳过计数不对：${r.skippedNegative}`);
});

t('正向用例（正常层）的非法 sign 仍需判违规', () => {
  const c = { ...mkCase('TC-003', 'sign="!@#$%^&*()_+<>?/\\~`"'), layer: '正常', name: '正常调用' };
  const r = checkSignFormat([c], SRC);
  assert.strictEqual(r.overLimit, true, '正常层非法 sign 被放过了');
});

// ---- ② 覆盖表完整性 ----

t('覆盖表引用了不存在的用例号 → 判不合格', () => {
  const text = [
    '| 用例编号 | 名称 | 步骤 |',
    '|---|---|---|',
    '| TC-001 | a | 1. 调 /custody/getUserInfo |',
    '',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | TC-001,TC-999 | 已覆盖 |',
  ].join('\n');
  const r = checkCoverageTableIntegrity(text, SRC);
  assert.strictEqual(r.overLimit, true, '不存在的 TC-999 没被判');
  assert.ok(/TC-999/.test(r.violations[0].detail), '没点出 TC-999');
});

t('覆盖表称已覆盖但用例列为空 → 判不合格', () => {
  const text = [
    '| 用例编号 | 名称 | 步骤 |',
    '|---|---|---|',
    '| TC-001 | a | 1. 调 /custody/getUserInfo |',
    '',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | — | 已覆盖 |',
  ].join('\n');
  const r = checkCoverageTableIntegrity(text, SRC);
  assert.strictEqual(r.overLimit, true, '空用例列没被判');
});

t('需求点名接口但被引用用例都没提 → 判不合格（实测 FR-020 情形）', () => {
  const text = [
    '| 用例编号 | 名称 | 步骤 |',
    '|---|---|---|',
    '| TC-107 | 限流 | 1. 向 /custody/validate 发 1001 次 |',
    '| TC-108 | 恢复 | 1. 再调 /custody/validate |',
    '',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | TC-107,TC-108 | 已覆盖 |',
  ].join('\n');
  const r = checkCoverageTableIntegrity(text, SRC);
  assert.strictEqual(r.overLimit, true, '标称 getUserInfo 实际测 validate 没被判');
  assert.ok(/getUserInfo/.test(r.violations[0].detail), '没点出该覆盖的接口');
});

t('接口吻合时不误判', () => {
  const text = [
    '| 用例编号 | 名称 | 步骤 |',
    '|---|---|---|',
    '| TC-107 | 限流 | 1. 向 /custody/getUserInfo 发 1001 次 |',
    '',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | TC-107 | 已覆盖 |',
  ].join('\n');
  const r = checkCoverageTableIntegrity(text, SRC);
  assert.strictEqual(r.overLimit, false, `接口吻合却判不合格：${JSON.stringify(r.violations)}`);
});

t('原文无需求编号体系时跳过接口吻合检查（编号是自造的）', () => {
  const noIds = '原始产品需求，没有编号体系。'.repeat(20);
  const text = [
    '| 用例编号 | 名称 | 步骤 |',
    '|---|---|---|',
    '| TC-107 | 限流 | 1. 调 /custody/validate |',
    '',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | TC-107 | 已覆盖 |',
  ].join('\n');
  const r = checkCoverageTableIntegrity(text, noIds);
  // 编号存在性仍查，但接口吻合不查
  assert.strictEqual(r.overLimit, false, '无编号体系时仍做了接口吻合判定');
});

// ---- ③ sign 构成提取 ----

t('从原文提取签名串字段清单', () => {
  const comps = api.extractSignCompositions(SRC);
  assert.ok(comps.length > 0, '没提取到签名构成');
  const four = comps.find((c) => c.fields.length === 4);
  assert.ok(four, `没找到 4 字段构成：${JSON.stringify(comps.map((c) => c.fields))}`);
  assert.ok(four.fields.includes('clientId'), '字段清单不含 clientId');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
