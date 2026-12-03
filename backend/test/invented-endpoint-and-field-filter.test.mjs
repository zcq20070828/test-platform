/**
 * 虚构接口/字段必须在「生成时」就被挡住（2026-12-03）
 *
 * 用户原话：「生成的时候就杜绝虚构接口不行吗」。
 *
 * 实测任务 93a03475（门禁 99.6% 可用率、审核 53/64/59 分）：
 *   · 98 条 DC 用例（占 36%）统一调用 `/api/activity/enum`
 *     —— 这个路径在需求里出现 **0 次**
 *   · remark / loginPriority / activityId / tokenConsumedMonth / lotteryRemain
 *     五个字段需求里同样 0 次出现
 *   · 三个审核员一致指出「虚构接口 + 虚构字段」
 *   · 而门禁判 99.6% 可用、endpointCodePass=true
 *
 * 两层防线：
 *   ① 生成前：9dem 调用前用需求原文过滤 inputSpec/fields（杜绝源头）
 *   ② 生成后：门禁新增 checkInventedEndpoints + 编造字段「总影响面」判定
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const { checkInventedEndpoints, checkInventedFieldNames } = await import(
  path.resolve(ROOT, 'backend', 'lib', 'case-quality-gate.js')
);

let pass = 0;
let fail = 0;
const queue = [];
function t(name, fn) { queue.push({ name, fn }); }
async function runAll() {
  for (const { name, fn } of queue) {
    try { await fn(); pass += 1; console.log(`  ✅ ${name}`); }
    catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
  }
}

const REQ = '活动开发需求文档。'.repeat(8)
  + '接口 POST /api/activity/apply 入参 activityId、userId、sign，返回 103000 表示报名成功。'
  + '接口 GET /api/activity/prize 查询奖品列表。'.repeat(3);

const mkCase = (id, steps, input = '') => ({ id, steps, input, expected: '返回 103000', precondition: '已登录' });

console.log('=== 虚构接口/字段 双层防线 单元测试 ===');

// ---- ① 生成前过滤 ----

t('9dem 调用前用需求原文过滤 inputSpec 字段', () => {
  assert.ok(/生成前剔除「需求里不存在的字段与接口」/.test(SERVER), '没有入口过滤逻辑');
  assert.ok(/const fieldExists = \(name\) =>/.test(SERVER), '没有字段存在性判断');
  assert.ok(/a\.inputSpec = kept/.test(SERVER), '没把过滤结果写回 inputSpec');
  assert.ok(/\[9dem\] 剔除 \$\{droppedFields\.length\} 个需求中不存在的字段/.test(SERVER),
    '没有剔除日志（排查时看不到模型传了什么）');
});

t('字段存在性判断容忍驼峰/下划线变体，避免误删真字段', () => {
  const idx = SERVER.indexOf('const fieldExists = (name) =>');
  const block = SERVER.slice(idx, idx + 1200);
  assert.ok(/srcLower\.includes\(low\)/.test(block), '没有原文直接匹配');
  assert.ok(/replace\(\/\[_\\-\\s\]\/g, ''\)/.test(block), '没有去分隔符的扁平匹配');
  assert.ok(/parts\.every/.test(block), '没有拆词匹配（loginPriority → login + priority）');
});

// ---- ② 生成后检测：虚构接口 ----

t('checkInventedEndpoints 能识别需求里不存在的接口', () => {
  const cases = [
    mkCase('DC-001', '调用 POST /api/activity/apply 并记录响应'),
    mkCase('DC-002', '调用 /api/activity/enum 并记录响应'),
    mkCase('DC-003', '调用 /api/activity/enum 并记录响应'),
    mkCase('DC-004', '调用 /api/activity/enum 并记录响应'),
  ];
  const r = checkInventedEndpoints(cases, REQ);
  assert.ok(r.invented.includes('/api/activity/enum'), `未识别虚构接口：${JSON.stringify(r.invented)}`);
  assert.ok(!r.invented.includes('/api/activity/apply'), '把真实存在的接口误判为虚构');
  assert.ok(r.overLimit, '虚构接口被 3 条用例使用却未超限');
});

t('真实接口不误杀（含 basePath 差异）', () => {
  const cases = [mkCase('DC-001', '调用 GET /api/activity/prize 获取列表')];
  const r = checkInventedEndpoints(cases, REQ);
  assert.strictEqual(r.overLimit, false, '真实接口被判虚构');
});

t('静态资源/云文档路径不算接口', () => {
  const cases = [mkCase('DC-001', '打开 /docx/KPEAd1m9 与 /sheet/DWVVFbGV 查看设计稿')];
  const r = checkInventedEndpoints(cases, REQ);
  assert.strictEqual(r.invented.length, 0, `把静态路径当接口：${JSON.stringify(r.invented)}`);
});

// ---- ② 生成后检测：编造字段总影响面 ----

t('单个编造字段引用数未达阈值、但合计影响面够大时也要判超限', () => {
  // 实测 93a03475：5 个编造字段各自只被 2~7 条引用（都 < hotThreshold 8），
  // 合计影响 29 条（10.5%），审核一眼看出，门禁却放行。
  // 注意：本测试需求里真实存在 activityId/userId/sign，不能拿它们当编造字段
  const fields = ['remark', 'loginPriority', 'tokenConsumedMonth', 'lotteryRemain', 'drawSeq'];
  const cases = [];
  let n = 0;
  for (let round = 0; round < 6; round += 1) {
    for (const f of fields) {
      n += 1;
      cases.push(mkCase(`DC-${String(n).padStart(3, '0')}`, '执行操作', `${f}="x${n}"`));
    }
  }
  const r = checkInventedFieldNames(cases, REQ);
  assert.ok(r.invented.length >= 5, `编造字段没识别全：${JSON.stringify(r.invented)}`);
  assert.ok(r.affectedCases >= 8, `受影响用例数应 ≥8，实际 ${r.affectedCases}`);
  assert.ok(r.overLimit, '合计影响 30 条用例却未判超限');
});

t('少量编造字段且影响面小 → 仍放行（不误杀）', () => {
  const cases = [
    mkCase('TC-001', '执行', 'activityId="A1"'),
    mkCase('TC-002', '执行', 'userId="U1"'),
    mkCase('TC-003', '执行', 'sign="S1"'),
    mkCase('TC-004', '执行', 'newThing="N1"'),
  ];
  const r = checkInventedFieldNames(cases, REQ);
  assert.ok(r.invented.includes('newThing'));
  assert.strictEqual(r.overLimit, false, '单条编造字段不应判超限');
});

await runAll();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
