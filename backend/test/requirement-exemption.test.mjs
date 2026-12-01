/**
 * 原始需求缺失项的豁免机制（2026-12-01，用户明确要求）
 *
 * 用户原话：
 *   「原始需求里面本来就缺失的字段与码值那就豁免，但是得在审核结论里说清楚，
 *     同时测试需求分析的时候别漏信息，一定要抓取全面。
 *     审核的时候本来就要判断是否能回溯到原始需求，
 *     所以原始需求文档的所有内容就该能在工作区里能读取到」
 *
 * 三条要求对应三处改动：
 *   ① 审核员必须能读到**完整**原始需求（原来截到 12000 字，3.4 万字的需求只看得到 1/3）
 *   ② 原文缺失的字段/码值要豁免，但必须写进审核结论
 *   ③ 豁免不能把「真编造」也放行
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
const GATE = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'), 'utf8');
const VERDICT = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'review-verdict.js'), 'utf8');
const CTX = require(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 原始需求缺失项豁免 单元测试 ===');

t('审核员拿到的原始需求不再截到 12000 字', () => {
  assert.ok(/REVIEW_ORIGINAL_CHARS/.test(SERVER), '没有可配的原文预算');
  assert.ok(/ORIGINAL_FOR_REVIEW\s*=\s*Number\(process\.env\.REVIEW_ORIGINAL_CHARS\)/.test(SERVER), '未支持环境变量');
  // 默认值必须够容纳常见需求文档（托管系统全文 3.4 万字）
  const seq = SERVER.indexOf('REVIEW_ORIGINAL_CHARS');
  const nearby = SERVER.slice(seq, seq + 220);
  const m = nearby.match(/:\s*(\d{5,6})/);
  assert.ok(m && Number(m[1]) >= 60000, `默认预算太小：${m && m[1]}（片段：${nearby.slice(0, 120)}）`);
  assert.ok(/truncateForReview\(origRaw, ORIGINAL_FOR_REVIEW\)/.test(SERVER), '未按新预算截断');
});

t('原文被截断时明确告知审核员不得断言"不存在"', () => {
  assert.ok(/被省略区间内的东西不得断言不存在/.test(SERVER), '没有截断告警');
  assert.ok(/在所提供的原文片段中未见/.test(SERVER), '没有给出替代表述');
});

t('审核提示词含「原文缺失项豁免」规则', () => {
  assert.ok(/exemptionSection/.test(SERVER), '没有豁免段');
  assert.ok(/豁免\(需求缺失\)/.test(SERVER), '没有给出豁免清单格式');
  assert.ok(/明确定义.*一律判缺陷|不得豁免/.test(SERVER), '没有兜住「原文有定义却给错」');
});

t('从需求原文提取「明确标注缺失」的字段', () => {
  const text = [
    'accessCode 的有效期 TTL 原文未定义（Q-10）',
    '错误次数锁定阈值文档未给出',
    '返回码表中该场景的码值文档未定义',
  ].join('\n');
  const miss = CTX.extractMissingInSource(text);
  assert.ok(miss.fields.length > 0, '一个字段都没提取到');
  assert.strictEqual(miss.codesUnspecified, true, '未标记码表未定义');
});

t('门禁对原文缺失字段放行，对真编造仍拦截', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const cases = [
    { id: 'X1', steps: '调用 /custody/validate', expected: 'data.mobile 非空' },
    { id: 'X2', steps: '调用 /custody/validate', expected: 'data.authType=1' },
    { id: 'X3', steps: '调用 /custody/validate', expected: 'data.ttlSeconds=300' },
  ];
  const base = { endpointResponseFields: { '/custody/validate': ['mobile', 'uid', 'skillId', 'bindStatus', 'bindTime'] } };
  const noExempt = gate.checkResponseFieldContract(cases, base);
  assert.deepStrictEqual(noExempt.violations.map((v) => v.id), ['X2', 'X3'], '基础判定不对');
  const withExempt = gate.checkResponseFieldContract(cases, { ...base, missingInSource: ['ttlSeconds'] });
  assert.deepStrictEqual(withExempt.violations.map((v) => v.id), ['X2'],
    `豁免后仍报 ttlSeconds 或漏报 authType：${withExempt.violations.map((v) => v.id).join(',')}`);
});

t('豁免清单写进审核结论（severity=exempt，不计入统计）', () => {
  assert.ok(/severity: 'exempt'/.test(SERVER), '没有落成 exempt 条目');
  assert.ok(/因原始需求缺失而豁免/.test(SERVER), '没有可读的豁免说明');
  // verdict 层必须原样保留 exempt，不能被归成 major
  assert.ok(/'blocker', 'major', 'minor', 'exempt'/.test(VERDICT), 'review-verdict 未保留 exempt');
});

t('前端把 exempt 显示为「已豁免」', () => {
  const view = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'TasksView.vue'), 'utf8');
  assert.ok(/note\.severity === 'exempt' \? '已豁免'/.test(view), '未渲染为中文「已豁免」');
  assert.ok(/note\.severity === 'exempt' \? 'success'/.test(view), '未用中性颜色');
});

t('门禁输出带出豁免清单（供上层使用）', () => {
  assert.ok(/exemptionFields/.test(GATE), '门禁未输出豁免字段清单');
  assert.ok(/exemptionCodesUnspecified/.test(GATE), '门禁未输出码表未定义标记');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
