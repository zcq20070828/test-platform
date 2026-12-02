/**
 * 用例不能建在「需求里不存在的字段」上（2026-12-01）
 *
 * 实测任务 397c42a1（测试需求生成用例，200 条）：
 *   · 原始需求里 `requirement` 出现 **0 次**
 *   · 交付物里出现 **54 次**，58 条 DC 用例（占全量 29%）建在它上面，
 *     关联需求写着 `有效等价类 1<=len(requirement)<=3683`
 *   · 三个审核员两轮都给 blocker 一票否决（47/48 分），理由完全一致
 *   · 而用例门禁判「可用率 100.0% 达标（200/200）」
 *
 * 根因链（三层）：
 *   ① 9dem-executor 的 `buildInputSpecFromTask` 把整份需求当字符串，
 *      造出占位字段 `requirement`，其 maxLength = min(需求字数, 5000)
 *      —— 「3683」就是这么来的；
 *   ② 该占位本该被 `isRealFieldName` 过滤掉，但 design-methods.js 这一份
 *      **漏了 requirement 这一条**（9dem-invoker 与 dimension-cases 两份都有）；
 *   ③ 门禁只看「每条用例能否执行」，看不出「这个字段压根不存在」，
 *      于是两边口径直接打架：门禁 100% 达标、审核一票否决。
 *
 * 修复三处：
 *   ① design-methods.js 的 isRealFieldName 补上 requirement 排除；
 *   ② 新增 checkInventedFieldNames：用例输入里的字段名必须在原文出现过，
 *      并单独识别「少数编造字段被大批用例引用」这种最危险的形态；
 *   ③ 门禁检出后走确定性删行（dropInventedFieldCases），
 *      因为外科式修复只改 4 列、删不掉行，全文重写对大文档又走不通。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const SERVER = read('backend', 'server.js');
const GATE = read('backend', 'lib', 'case-quality-gate.js');
const DESIGN = read('qclaw-skills', '9dem-executor', 'backend', 'design-methods.js');

const { checkInventedFieldNames } = await import(
  path.resolve(ROOT, 'backend', 'lib', 'case-quality-gate.js')
);

let pass = 0;
let fail = 0;
const queue = [];
/** 收集用例，最后顺序执行（支持 async，让端到端断言真的跑起来） */
function t(name, fn) { queue.push({ name, fn }); }
async function runAll() {
  for (const { name, fn } of queue) {
    try { await fn(); pass += 1; console.log(`  ✅ ${name}`); }
    catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
  }
}

const REQ = '中国移动云盘算力大作战活动。'.repeat(12)
  + '接口 /activity/apply 入参 clawUid、skillId、mobile、channelId 均必传。'
  + '报名成功返回 103000，重复报名返回 103001。'.repeat(5);

const mkCase = (id, input) => ({ id, input, steps: '1.调用接口', expected: '返回 103000', precondition: '已部署' });

console.log('=== 编造字段（requirement）防护 单元测试 ===');

t('9dem 的 isRealFieldName 排除 requirement 占位字段', () => {
  // 另两份（9dem-invoker / dimension-cases）早有这道排除，design-methods 漏了
  const idx = DESIGN.indexOf('function isRealFieldName');
  assert.ok(idx > 0, '找不到 isRealFieldName');
  const body = DESIGN.slice(idx, idx + 1400);
  assert.ok(/toLowerCase\(\)\s*===\s*'requirement'/.test(body),
    'design-methods 的 isRealFieldName 没有排除 requirement');
});

t('requirement 占位不能再生成用例（端到端）', async () => {
  // 这条是 issue 的直接复现：只有 requirement 一个字段时，不该产出任何用例
  const mod = await import(
    path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js')
  );
  const out = mod.executeDesignMethods({ inputSpec: { requirement: { type: 'string', minLength: 1, maxLength: 3683 } } });
  const cases = out?.cases || [];
  assert.strictEqual(cases.length, 0, `仍生成了 ${cases.length} 条 requirement 用例`);
});

t('checkInventedFieldNames 能识别原文没有的字段', () => {
  const cases = [mkCase('DC-001', 'requirement="abcdef"'), mkCase('DC-002', 'clawUid="CU1"')];
  const r = checkInventedFieldNames(cases, REQ);
  assert.deepStrictEqual(r.invented, ['requirement']);
  assert.ok(r.fieldNames.includes('clawUid'), '真实字段应被识别为有依据');
});

t('少量命名扩展不误杀（1/8 不算编造）', () => {
  const cases = [
    mkCase('TC-001', 'clawUid="CU1"'),
    mkCase('TC-002', 'skillId="SK1"'),
    mkCase('TC-003', 'mobile="13800138000"'),
    mkCase('TC-004', 'channelId="C1"'),
    mkCase('TC-005', 'newFieldX="1"'),
  ];
  const r = checkInventedFieldNames(cases, REQ);
  assert.ok(r.invented.includes('newFieldX'));
  assert.strictEqual(r.overLimit, false, '少量扩展不应判超限');
});

t('单个编造字段被大批用例引用 → 判超限（占比会稀释掉的情形）', () => {
  // 关键回归：只有 requirement 一个编造字段、而字段总数有 6 个时，
  // 「编造字段数/字段总数」= 1/6 ≈ 17%，纯比例判不出来；
  // 但它被 10 条用例引用，危害由用例数决定。
  const cases = [
    ...Array.from({ length: 10 }, (_, i) => mkCase(`DC-${String(i + 1).padStart(3, '0')}`, `requirement="abc${i}"`)),
    mkCase('TC-001', 'clawUid="CU1"'),
    mkCase('TC-002', 'skillId="SK1"'),
    mkCase('TC-003', 'mobile="13800138000"'),
    mkCase('TC-004', 'channelId="C1"'),
    mkCase('TC-005', 'timestamp="20260101120000"'),
  ];
  const r = checkInventedFieldNames(cases, REQ);
  assert.ok(r.overLimit, 'requirement 被 10 条用例引用却未判超限');
  const hot = r.hot.find((h) => h.name === 'requirement');
  assert.ok(hot && hot.cases === 10, `热点统计不对：${JSON.stringify(r.hot)}`);
});

t('原文太短时不判（没有判断基准）', () => {
  const r = checkInventedFieldNames([mkCase('DC-001', 'requirement="x"')], '短需求');
  assert.strictEqual(r.overLimit, false);
  assert.strictEqual(r.skipped, 'no-source');
});

t('门禁把「字段名不存在」纳入 pass 判定', () => {
  assert.ok(/const fieldNames = checkInventedFieldNames\(cases, original\)/.test(GATE),
    '门禁没有调用 checkInventedFieldNames');
  assert.ok(/&& templateResiduePass && fieldNamesPass/.test(GATE),
    'fieldNamesPass 没有进 pass 组合');
});

t('修复指令会告诉模型「这些字段原文根本没有」', () => {
  assert.ok(/用例输入引用了需求中不存在的字段名/.test(GATE),
    '修复提示里没有这条');
  assert.ok(/相关用例应整批删除或改到真实字段上/.test(GATE),
    '没说明该怎么处理（删行 vs 改字段）');
});

t('大文档走确定性删行（外科式改不了、全文重写走不通）', () => {
  assert.ok(/function dropInventedFieldCases/.test(SERVER), '缺少确定性删行函数');
  assert.ok(/dropInventedFieldCases\(text, hotInvented\)/.test(SERVER), '没有接入修复循环');
  assert.ok(/确定性剔除/.test(SERVER), '没有剔除日志（排查时看不到做了什么）');
  // 删行只认「输入/步骤里真的引用了该字段」，不能凭字段名出现在别处就删
  assert.ok(SERVER.includes('len\\\\('), '删行判据没有覆盖 len(field) 这种写法');
});

t('删行后要校正自报总数（否则数量自相矛盾）', () => {
  // 锚点用「const drop = ...」这个调用点，而不是函数定义处
  const idx = SERVER.indexOf('const drop = dropInventedFieldCases');
  assert.ok(idx > 0, '找不到删行调用点');
  const after = SERVER.slice(idx, idx + 900);
  assert.ok(/reconcileDeclaredTotal/.test(after), '删行后没有校正总计');
  assert.ok(/countCaseRows/.test(after), '删行后没有重新统计行数');
});

t('编造字段缺陷要进入「需要整段处理」的集合', () => {
  assert.ok(/gateReport\.fabrication\.fieldNamesPass === false/.test(SERVER),
    'fieldNamesPass 没有接入 hasFabricationIssue');
});

await runAll();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
