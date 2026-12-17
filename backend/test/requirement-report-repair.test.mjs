/**
 * 需求分析报告确定性自修复 + 门禁新规则（2026-12-17）
 *
 * 背景：dev 连续 3 个需求分析任务（95c044db / f7f69b76 / 298e391c）审核稳定 74~79 分，
 * 三个审核员反复扣在同一批结构问题：
 *   1) 接口表没有「关联功能需求」列，API 未映射 FR（major traceability）
 *   2) 追溯矩阵把 API 合并一行、漏 NFR 行（major traceability）
 *   3) 可测试性整列未勾选空框 / NFR 表缺可测试性列（placeholder/format）
 * 且重试修复只支持用例行，需求报告每轮都「落不到具体用例行」空跑。
 *
 * 本测试锁：确定性修复能把这类机械问题在审核前修好 + 规则门禁能守住 +
 * 非用例交付物审核结论文案不再误写「门禁客观检查未通过」。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const { applyRequirementReportRepair } = await import(path.join(ROOT, 'backend', 'lib', 'requirement-report-repair.js'));
const { checkWithRules, getRulesFor } = await import(path.join(ROOT, 'backend', 'lib', 'quality-rules.js'));
const { decideReviewVerdictByDensity } = await import(path.join(ROOT, 'backend', 'lib', 'review-verdict.js'));
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log('  ✅ ' + name); }
  catch (e) { fail += 1; console.log('  ❌ ' + name + ' :: ' + e.message); }
}

function sampleReport() {
  return [
    '# 示例系统 需求分析报告',
    '',
    '### 功能需求清单',
    '| 需求编号 | 需求名称 | 需求描述 | 验收标准 | 优先级 | 所属模块 | 可测试性 |',
    '|---------|---------|---------|---------|--------|---------|---------|',
    '| FR-001 | 词条列表展示 | 展示敏感词条列表，按更新时间倒序分页 | 前置：登录后台。操作：打开列表。预期：展示敏感词条列表，按更新时间倒序分页 | 高 | 词条管理 | □是 □否 |',
    '| FR-002 | 删除词条 | 支持单条删除与批量删除词条 | 前置：存在词条。操作：点击删除。预期：词条从列表消失 | 中 | 词条管理 | ☑否 □是 |',
    '',
    '### 非功能需求清单',
    '| 需求编号 | 需求类型 | 需求描述 | 验收标准 | 优先级 | 所属模块 |',
    '|---------|---------|---------|---------|--------|---------|',
    '| NFR-001 | 性能 | 导入大文件不阻塞前端 | 前置：选择大文件。操作：导入。预期：前端不阻塞，导入完成给出成功条数提示 | 中 | 词条管理 |',
    '',
    '### 接口需求清单',
    '| 接口编号 | 接口名称 | 请求方式 | 接口地址 | 请求参数 | 响应字段 | 返回码/业务码 | 鉴权方式 |',
    '|---------|---------|---------|---------|---------|---------|-------------|---------|',
    '| API-001 | 词条列表查询 | 原文未定义 | 原文未定义 | 所属词库、分页参数 | 敏感词内容、所属词库、更新时间 | 原文未定义 | 原文未定义 |',
    '| API-002 | 词条删除（单条 / 批量） | 原文未定义 | 原文未定义 | 词条标识、词条标识集合 | 删除结果 | 原文未定义 | 原文未定义 |',
    '',
    '### 需求追溯矩阵',
    '| 需求编号 | 测试方案 | 测试用例 | 覆盖状态 |',
    '|---------|---------|---------|---------|',
    '| FR-001 | 待规划 | 待分配 | □已覆盖 □未覆盖 |',
    '| FR-002 | 待规划 | 待分配 | □已覆盖 □未覆盖 |',
    '| API-001 ~ API-002 | 待规划 | 待分配 | □已覆盖 □未覆盖 |',
  ].join('\n');
}

console.log('=== 需求分析报告确定性自修复 ===');

t('★ 修复后：接口表补「关联功能需求」列且每个接口都有映射', () => {
  const r = applyRequirementReportRepair(sampleReport());
  assert.ok(r.changes.apiFrColumn === 1, `应有 1 张接口表补列，实际 ${r.changes.apiFrColumn}`);
  assert.ok(r.changes.apiFrFilled >= 2, `应填充至少 2 个接口映射，实际 ${r.changes.apiFrFilled}`);
  assert.ok(/\|\s*接口编号\s*\|.*关联功能需求/.test(r.text), '接口表仍未增加关联功能需求列');
  const apiRows = r.text.split('\n').filter((l) => /^\|\s*API-\d+/.test(l) && l.includes('FR-'));
  assert.ok(apiRows.length >= 2, '接口行没有映射出 FR 编号');
});

t('★ 修复后：可测试性列全部明确勾选，NFR 表补出可测试性/关联功能需求列', () => {
  const r = applyRequirementReportRepair(sampleReport());
  assert.ok(r.changes.nfrTestabilityCols === 1, 'NFR 表没有补可测试性列');
  assert.ok(r.changes.nfrFrColumn === 1, 'NFR 表没有补关联功能需求列');
  // NFR 表头应包含所属模块 + 关联功能需求 + 可测试性
  const nfrHeader = r.text.split('\n').find((l) => /^\|\s*需求编号\s*\|.*需求类型/.test(l));
  assert.ok(nfrHeader && nfrHeader.includes('可测试性'), 'NFR 表头缺可测试性列');
  assert.ok(nfrHeader.includes('关联功能需求'), 'NFR 表头缺关联功能需求列');
  // 所有带可测试性的行不能有未勾选空框
  const bad = r.text.split('\n').filter((l) => /^\|\s*(FR|NFR)-\d+/.test(l) && /\|\s*□是\s*□否\s*\|/.test(l));
  assert.strictEqual(bad.length, 0, `仍有未勾选空框：\n${bad.join('\n')}`);
  const fr2 = r.text.split('\n').find((l) => l.startsWith('| FR-002'));
  assert.ok(fr2 && /☑是/.test(fr2), '原「☑否」但验收标准可判定的 FR 未翻回「☑是」');
});

t('标「是」但验收标准写「验收标准：原文未提供」→ 确定性翻成「否」', () => {
  const md = [
    '### 非功能需求清单',
    '| 需求编号 | 需求类型 | 需求描述 | 验收标准 | 优先级 | 所属模块 | 可测试性 |',
    '|---------|---------|---------|---------|--------|---------|---------|',
    '| NFR-001 | 性能 | 响应时间 | 验收标准：原文未提供（性能指标未定义，待确认 CL-001） | 中 | 全局 | ☑是 □否 |',
  ].join('\n');
  const r = applyRequirementReportRepair(md);
  const row = r.text.split('\n').find((l) => l.startsWith('| NFR-001'));
  assert.ok(row && /☑否/.test(row), `未翻成否：${row}`);
});

t('★ 修复后：追溯矩阵逐条列全（FR+NFR+API 无合并行、覆盖状态写本阶段不适用）', () => {
  const r = applyRequirementReportRepair(sampleReport());
  const matrixLines = [];
  let inMatrix = false;
  for (const line of r.text.split('\n')) {
    if (/^###\s*需求追溯矩阵/.test(line)) { inMatrix = true; continue; }
    if (/^###?\s/.test(line) && inMatrix) break;
    if (inMatrix && /^\|\s*(FR|NFR|API)-/.test(line)) matrixLines.push(line);
  }
  const ids = matrixLines.map((l) => l.split('|')[1].trim());
  assert.deepStrictEqual(ids, ['FR-001', 'FR-002', 'NFR-001', 'API-001', 'API-002'],
    `矩阵行应为 FR/NFR/API 逐条，实际 ${ids.join(', ')}`);
  assert.ok(!r.text.includes('API-001 ~ API-002'), '合并的 API 行没有被展开/清除');
  for (const l of matrixLines) {
    assert.ok(/需求分析阶段不适用/.test(l), `矩阵行覆盖状态未写本阶段不适用：${l}`);
    assert.ok(!/待规划|待分配/.test(l), `矩阵行仍写含糊占位：${l}`);
  }
});

t('修复幂等：第二次跑 changes.total=0', () => {
  const r1 = applyRequirementReportRepair(sampleReport());
  const r2 = applyRequirementReportRepair(r1.text);
  assert.strictEqual(r2.changes.total, 0, `第二次仍有改动 ${JSON.stringify(r2.changes)}`);
});

console.log('\n-- 规则门禁新规则 --');

t('★ 四个新规则已挂到 test-requirement-analyzer', () => {
  const ids = getRulesFor('test-requirement-analyzer').map((r) => r.id);
  for (const id of ['apiFrMapping', 'nfrFrMapping', 'traceabilityComplete', 'testabilityChecked']) {
    assert.ok(ids.includes(id), `缺规则 ${id}`);
  }
});

t('★ 修复前规则门禁能判出四项缺陷，修复后通过', () => {
  const raw = checkWithRules('test-requirement-analyzer', sampleReport(), {});
  const failedIds = raw.cases.filter((c) => !c.usable).map((c) => c.id);
  assert.ok(failedIds.includes('apiFrMapping'), `未判出 apiFrMapping：${failedIds.join(',')}`);
  assert.ok(failedIds.includes('nfrFrMapping'), '未判出 nfrFrMapping');
  assert.ok(failedIds.includes('traceabilityComplete'), '未判出 traceabilityComplete');
  assert.ok(failedIds.includes('testabilityChecked'), '未判出 testabilityChecked');
  const fixed = applyRequirementReportRepair(sampleReport());
  const after = checkWithRules('test-requirement-analyzer', fixed.text, {});
  const still = after.cases.filter((c) => !c.usable).map((c) => c.id);
  for (const id of ['apiFrMapping', 'nfrFrMapping', 'traceabilityComplete', 'testabilityChecked']) {
    assert.ok(!still.includes(id), `修复后仍不通过 ${id}`);
  }
  assert.strictEqual(after.pass, true, `修复后规则门禁仍未通过：${still.join(',')}`);
});

t('修复接进了 spawnAgentSession（规则门禁之前）', () => {
  assert.ok(/import \{ applyRequirementReportRepair \} from '\.\/lib\/requirement-report-repair\.js'/.test(SERVER),
    'server.js 未引入 applyRequirementReportRepair');
  const iRepair = SERVER.indexOf('applyRequirementReportRepair(text)');
  const iRuleGate = SERVER.indexOf("if (RULE_GATE_AGENTS.has(agentId) && getAgentQualityRules(agentId))");
  assert.ok(iRepair > 0 && iRuleGate > 0 && iRepair < iRuleGate,
    '确定性修复必须在规则门禁与审核之前执行');
});

console.log('\n-- 提示词与非用例门禁文案 --');

t('★ 需求分析提示词要求接口关联FR / 逐条矩阵 / 可测试性明确勾选 / NFR同口径', () => {
  const start = SERVER.indexOf("'test-requirement-analyzer': `你是测试中台");
  const end = SERVER.indexOf("\n  'test-scheme-generator':", start);
  const block = SERVER.slice(start, end > start ? end : start + 6000);
  assert.ok(/\| 接口编号 \|.*\| 关联功能需求 \|/.test(block), '接口表模板缺关联功能需求列');
  assert.ok(/关联功能需求.*必填|「关联功能需求」列必填/.test(block), '缺关联功能需求列规则说明');
  assert.ok(/\| 需求编号 \| 需求类型 \| 需求描述 \| 验收标准 \| 优先级 \| 所属模块 \| 关联功能需求 \| 可测试性 \|/.test(block),
    'NFR 表模板缺所属模块/关联功能需求/可测试性列');
  assert.ok(/每一条各占一行|禁止把 API-001~API-009/.test(block), '追溯矩阵未要求逐条列全');
  assert.ok(/☑是 □否/.test(block), '缺可测试性勾选要求');
  assert.ok(/禁止原样保留.*□是 □否/.test(block), '缺「禁止空框」约束');
});

t('★ 非用例交付物审核文案不再写「门禁客观检查未通过」', () => {
  const results = [
    { score: 78, veto: false, parseOk: true, scoreOk: true },
    { score: 79, veto: false, parseOk: true, scoreOk: true },
    { score: 77, veto: false, parseOk: true, scoreOk: true },
  ];
  const v = decideReviewVerdictByDensity(results, {
    threshold: 69,
    gatePassed: false,
    gateApplicable: false,
  });
  assert.strictEqual(v.passed, true);
  assert.ok(!/门禁客观检查未通过/.test(v.reason), `非用例交付物文案仍误写门禁：${v.reason}`);
  assert.ok(/审核中位数 78/.test(v.reason), `文案缺中位数：${v.reason}`);
  // 默认（用例交付物）行为不变
  const v2 = decideReviewVerdictByDensity(results, { threshold: 69, gatePassed: false });
  assert.ok(/门禁客观检查未通过/.test(v2.reason), '用例交付物文案被误改');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
