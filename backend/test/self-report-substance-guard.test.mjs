/**
 * 「自述无法产出」判定不能崩（2026-12-10）
 *
 * 现场：dev 任务 d0a814d8 直接 failed，error 只有一句 `agentId is not defined`。
 * 根因是 server.js 的 executeTaskWithReview 里写了
 *   `const isRequirementReport = agentId === 'test-requirement-analyzer'`
 * 而那个函数作用域里根本没有 agentId（只有 task.agent）。
 * c7646d6（12-07）引入，潜伏 3 天——因为要**同时**满足
 * 「交付物自述无法产出」+「缺实质内容」才会走到那行。
 *
 * 为什么现有测试没拦住：context-continuation.test.mjs 只验证了正则本身，
 * 没有跑「判定 → 分流」这段逻辑，所以引用错变量这种运行时错误完全看不见。
 *
 * 本文件把那段判定抽成与 server.js 同构的实现并真跑一遍，
 * 同时用源码断言锁住「必须用 task.agent，不能写裸 agentId」。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

/** 与 server.js 同构的判定（改动时必须同步，源码断言会提醒） */
const INCOMPLETE_SELF_REPORT = /(无法(产出|生成|完成)[^\n]{0,10}(交付|报告|用例|结果)|不能(产出|生成)|请(先)?(提供|补充)(完整的?)?需求(文档|原文)?后再)/;
/** 局部说明限定语：命中时自述词说的是某个方法/环节，不是整份 */
const SCOPE_LIMITED = /(本方法|该方法|此方法|规则集|规则未能|未能映射|缺少入参|无接口参数|参数名缺失|这条|该条|部分用例|部分场景|某些场景)/;

function judgeSubstance(result, agent) {
  const raw = String(result || '');
  const head = raw.slice(0, 1200);
  if (!INCOMPLETE_SELF_REPORT.test(head) || SCOPE_LIMITED.test(head)) return { triggered: false };
  const caseRows = (raw.match(/^\|\s*[A-Za-z][\w-]*-\d+\s*\|/gm) || []).length;
  const isRequirementReport = agent === 'test-requirement-analyzer'
    || /需求分析报告/.test(raw.slice(0, 400));
  const reqRows = (raw.match(/^\|\s*(?:FR|NFR|API|REQ)-\d{1,4}\s*\|/gm) || []).length;
  const hasReportSections = /功能需求清单|非功能需求|接口需求|需求追溯/.test(raw);
  const hasSubstance = isRequirementReport ? (reqRows >= 1 || hasReportSections) : caseRows >= 5;
  return { triggered: !hasSubstance, isRequirementReport, reqRows, caseRows };
}

test('判定函数不引用未声明变量（生产 d0a814d8 的崩溃点）', () => {
  // 任何 agent 值都不能抛 ReferenceError
  for (const agent of ['test-case-generator', 'test-requirement-analyzer', 'api-executor', undefined]) {
    assert.doesNotThrow(() => judgeSubstance('本轮无法产出交付报告', agent),
      `agent=${agent} 时判定抛异常`);
  }
});

test('源码锁：必须用 task.agent，不能写裸 agentId', () => {
  assert.ok(SERVER.includes("const isRequirementReport = task.agent === 'test-requirement-analyzer'"),
    '判定没使用 task.agent（写裸 agentId 会 ReferenceError）');
  // 防止再次写回裸 agentId 的形式
  assert.doesNotMatch(SERVER, /const isRequirementReport = agentId ===/,
    '仍在用裸 agentId，该变量在 executeTaskWithReview 作用域里不存在');
});

test('需求分析的自述无法产出：有 FR 行/报告章节就放行进审核', () => {
  // 诚实标注原文缺失 + 有报告结构 → 不该判失败
  // 注意：自述词必须在开头 1200 字内（真实模型也是开头就声明「无法产出」）
  const report = [
    '## 结论：部分输入无法生成完整的交付报告，但已完成现有分析',
    '',
    '# 需求分析报告',
    '### 功能需求清单',
    '| FR-001 | 登录 | 可登录 |',
    '### 非功能需求',
    '| NFR-001 | 性能 | x |',
  ].join('\n');
  const r = judgeSubstance(report, 'test-requirement-analyzer');
  assert.equal(r.isRequirementReport, true, '没识别成需求分析报告');
  assert.equal(r.triggered, false, '有实质产出的需求分析被判失败');
});

test('自述词只在开头 1200 字内生效（正文深处提到不算）', () => {
  const long = `${'# 需求分析报告\n'.padEnd(1300, '内容占位\n')}本轮无法产出交付报告`;
  const r = judgeSubstance(long, 'test-requirement-analyzer');
  assert.equal(r.triggered, false, '正文深处的自述词被误当成开头声明');
});

test('局部说明不判整份失败（生产 d0a814d8 的真身）', () => {
  // 这是那份交付物开头的原话：说的是「因果图法这一种方法」产不出，
  // 并且给出了替代覆盖（场景法 + 等价类），不是整份给不出来
  const real = [
    '# 中国移动云盘「算力大作战」活动 V1.0.0 测试用例集',
    '> 因果图法说明：本次传入的原因/结果虽带业务名称，但规则集最终未能映射到真实入参',
    '> （原文无接口参数名），无法产出可判定用例。多条件组合场景改由场景法 + 等价类覆盖',
    '> （TC-105～TC-108、TC-186～TC-187）。',
    '',
    ...Array.from({ length: 10 }, (_, i) => `| TC-${String(i + 1).padStart(3, '0')} | 模块 | 名称 | ② 数据 / 等价类划分法 | 正常 | p | a=1 | 1. 调用 | 返回 200 | 高 | FR-1 |`),
  ].join('\n');
  const r = judgeSubstance(real, 'test-case-generator');
  assert.equal(r.triggered, false, '把「某个方法产不出」误判成整份失败');
});

test('真·整份失败仍然要判（局部限定不能变成免死金牌）', () => {
  for (const s of [
    '本轮无法产出交付报告，因为没有拿到需求原文。',
    '无法生成完整用例，请提供需求文档后再提交。',
    '受限于输入缺失，无法产出可判定的测试用例结果。',
  ]) {
    assert.equal(judgeSubstance(s, 'test-case-generator').triggered, true, `未被判失败：${s}`);
  }
});

test('需求分析的自述无法产出：既无 FR 行也无报告章节 → 判失败', () => {
  const empty = '本轮无法产出交付报告，因为没有拿到需求原文。';
  const r = judgeSubstance(empty, 'test-requirement-analyzer');
  assert.equal(r.triggered, true, '空壳说明应判失败');
});

test('用例类：靠 TC 行数判断，≥5 行算有实质产出', () => {
  const mk = (n) => [
    '本轮部分内容无法生成完整的报告',
    '# 测试用例集',
    ...Array.from({ length: n }, (_, i) => `| TC-${String(i + 1).padStart(3, '0')} | 模块 | 名称 | ② 数据 / 等价类划分法 | 正常 | p | a=1 | 1. 调用 | 组织 200 | 高 | FR-1 |`),
  ].join('\n');
  assert.equal(judgeSubstance(mk(5), 'test-case-generator').triggered, false, '5 条应放行');
  assert.equal(judgeSubstance(mk(3), 'test-case-generator').triggered, true, '3 条应判失败');
});

test('正常交付物（不触发自述词）不进入该判定', () => {
  const normal = '# 测试用例集\n## 项目信息\n| TC-001 | ... |';
  assert.equal(judgeSubstance(normal, 'test-case-generator').triggered, false);
});
