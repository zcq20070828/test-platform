/**
 * 用例基线/门禁修复回归（2026-12-18，任务 d7f810e5）
 *
 * 三个系统侧确定性 bug（与模型无关）：
 *   ① 因果图/判定表预期只写效果编号「产生结果：E1」；
 *      落地补强又把它当正常分支追加「业务成功码 103000」——失败规则被断言成成功；
 *   ② 兼容性用例被自动移除后：覆盖表残留 `079,080` / `~` / 不存在的 TC-072~083，
 *      统计分项合计仍是 84 与总数 126 矛盾，矩阵还声称⑨兼容性覆盖；
 *   ③ 九维探针在接口型需求下仍产出「已在其他设备登录」「{"error":"unauthorized"}」
 *      「10000 条分页导出」「两个标签页…409」等编造场景，且改写后方向判错，
 *      给失败断言追加成功码。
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
const dm = require(path.join(SKILL, 'design-methods.js'));
const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
const ctxMod = require(path.join(SKILL, 'requirement-context.js'));
const gate = await import(path.resolve(ROOT, 'backend', 'lib', 'case-quality-gate.js'));

let passed = 0;
let failed = 0;
function t(name, fn) {
  try { fn(); passed += 1; console.log(`  ✅ ${name}`); }
  catch (e) { failed += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 用例基线/门禁修复回归（d7f810e5）===');

// ---------------- ① 因果图/判定表 ----------------v
const DESIGN_INPUT = {
  causes: [
    { id: 'C1', name: '请求头 clientId 为空' },
    { id: 'C2', name: 'sign 签名校验不通过' },
  ],
  effects: [
    { id: 'E1', name: 'resultcode=130082 clientId 不能为空' },
    { id: 'E2', name: 'resultcode=103101 错误的请求签名' },
  ],
  rules: [
    { id: 'R1', conditions: { C1: true }, actions: { E1: true } },
    { id: 'R2', conditions: { C1: false, C2: true }, actions: { E2: true } },
  ],
  successCode: { code: '103000', field: 'resultcode' },
};

t('因果图预期用 effects[].name 而不是 E1 代号', () => {
  const out = dm.executeDesignMethods({ input: DESIGN_INPUT, methods: ['causeEffect'] });
  const ce = out.cases.filter((c) => c.method === 'causeEffect');
  assert.ok(ce.length > 0, '未生成因果图用例');
  assert.ok(ce.every((c) => !/产生结果：E\d/.test(c.expected)), '预期仍是效果代号 E1/E2');
  const r1 = ce.find((c) => /规则R1（/.test(c.name));
  assert.ok(r1 && /130082/.test(r1.expected), `R1 预期没落到真实错误码：${r1 && r1.expected}`);
  assert.ok(r1 && /clientId 不能为空/.test(r1.expected), `R1 预期没落到效果名称：${r1 && r1.expected}`);
  assert.ok(r1 && !/103000/.test(r1.expected), `失败规则被断言成功码：${r1 && r1.expected}`);
  const flip = ce.find((c) => /反例/.test(c.name));
  assert.ok(flip && /130082/.test(flip.expected), '反例预期仍用 E1 代号');
  assert.ok(flip && !/页面/.test(flip.expected), `反例预期仍写「页面」：${flip && flip.expected}`);
});

t('判定表预期同样用 effects[].name', () => {
  const out = dm.executeDesignMethods({ input: DESIGN_INPUT, methods: ['decisionTable'] });
  const dt = out.cases.filter((c) => c.method === 'decisionTable');
  assert.ok(dt.length > 0, '未生成判定表用例');
  assert.ok(dt.every((c) => !/产生结果：E\d/.test(c.expected)), '判定表预期仍是 E 代号');
  assert.ok(dt.some((c) => /130082/.test(c.expected)), '判定表未落到 130082');
});

t('strengthenAssertion 不再给「产生结果：E1」这类符号追加成功码', () => {
  const start = SERVER.indexOf('function strengthenAssertion(');
  assert.ok(start > 0, '找不到 strengthenAssertion');
  let i = SERVER.indexOf('{', start), depth = 0;
  for (; i < SERVER.length; i += 1) { if (SERVER[i] === '{') depth += 1; else if (SERVER[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } } }
  const fn = new Function(`${SERVER.slice(start, i)}\nreturn strengthenAssertion;`)();
  const reqCtx = { successCode: { code: '103000', field: 'resultcode' }, errorCodes: ['103101'] };
  const out = fn('产生结果：E1', { layer: '正常' }, '因果图-规则R1（请求头 clientId 为空）', reqCtx);
  assert.ok(!/103000/.test(out), `符号预期仍被补成功码：${out}`);
  const out2 = fn('不产生本条结果：响应/页面中不出现「E1」对应的提示或状态变更', { layer: '异常' }, '因果图-规则R1反例', reqCtx);
  assert.ok(!/103000/.test(out2), `反例符号预期被补成功码：${out2}`);
});

t('strengthenAssertion 对真实效果名称的失败预期追加失败判据（非成功码）', () => {
  const start = SERVER.indexOf('function strengthenAssertion(');
  let i = SERVER.indexOf('{', start), depth = 0;
  for (; i < SERVER.length; i += 1) { if (SERVER[i] === '{') depth += 1; else if (SERVER[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } } }
  const fn = new Function(`${SERVER.slice(start, i)}\nreturn strengthenAssertion;`)();
  const reqCtx = { successCode: { code: '103000', field: 'resultcode' }, errorCodes: ['103101'] };
  const out = fn('产生结果：resultcode=130082 clientId 不能为空（可判定：resultcode=130082）', { layer: '正常' }, '', reqCtx);
  assert.ok(/130082/.test(out) && !/103000/.test(out), `真实效果名称仍被改坏：${out}`);
});

// ---------------- ② 兼容性清理 + 统计分项 ----------------
const REMOVED = Array.from({ length: 12 }, (_, i) => `TC-${String(72 + i).padStart(3, '0')}`);

t('dropDanglingCaseRefs 清理范围引用 / 裸编号 / 占位 ~', () => {
  const src = [
    '| FR-009 | 079,080 | 部分覆盖（缺：通证侧实名 URL 字段） |',
    '| NFR-007 | 073,074,075,076,077,078,079,080,081,082,083 | 已覆盖（分流行为已断言） |',
    '| API-001 | TC-001,002,008,072,073,074 | 已覆盖 |',
    '| FR-014 | TC-004,022,073 | 部分覆盖（缺：权限维度） |',
    '| ⑨ 兼容性 | ● | ✅ | ✅ | ✅ | TC-072~TC-083 | 覆盖 |',
    '- ⑨ 兼容性（●）：interfaceVersion 1.0/2.0 分流与接口字段可比性——~，正交试验法',
    '**规划器覆盖缺口处置**：planner 提示的 `compatibility` 缺口已由 ~ 补齐；',
    '- ① 用户（●●）：TC-001~TC-005，场景法',
  ].join('\n');
  const out = gate.dropDanglingCaseRefs(src, REMOVED);
  assert.ok(!/\b0?7[2-9],0?\d{2}\b|07[2-9]|08[0-3]/.test(out.replace(/TC-0(7[2-9]|8[0-3])/g, '')), `裸编号残留：\n${out}`);
  assert.ok(!/TC-072|TC-073|TC-083/.test(out), `被移除编号残留：\n${out}`);
  assert.ok(!/——\s*~|已由\s*~|：\s*~/.test(out), `占位 ~ 残留：\n${out}`);
  assert.ok(/—（相关用例已移除）/.test(out), '被清空的覆盖单元格没有标记');
  assert.ok(/TC-001~TC-005/.test(out), '正常范围引用被误改');
  assert.ok(/TC-004,022\b/.test(out), '保留的编号被误删');
});

t('兼容性移除后矩阵行与豁免声明一致（维度矩阵 + 设计方法矩阵）', () => {
  const src = [
    '| 维度 | 权重 | 正常层 | 边界层 | 异常层 | 对应用例 | 判定 |',
    '|------|------|--------|--------|--------|---------|------|',
    '| ① 用户 | ●● | ✅ | ✅ | ✅ | TC-001~TC-005 | 覆盖 |',
    '| ⑨ 兼容性 | ● | ✅ | ✅ | ✅ | TC-072~TC-083 | 覆盖 |',
    '',
    '| 设计方法 | 适用维度 | 用例数 | 对应用例 | 判定 |',
    '|---------|---------|-------|---------|------|',
    '| 正交试验法 | ⑨ 兼容性 / ② 数据 | 2 | TC-072~TC-073 | 覆盖 |',
    '| 等价类划分法 | ② 数据 / ① 用户 | 3 | TC-006、TC-020 | 覆盖 |',
  ].join('\n');
  const md = `${src}\n\n## 豁免声明\n| 维度 | 不适用原因 | 风险影响 |\n| --- | --- | --- |\n| ⑨ 兼容性 | 原文未要求 | x |\n`;
  const full = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | x | a | ① 用户 / 场景法 | 正常 | x | x | x | x | 高 |  |',
    '| TC-072 | x | 兼容性 | ⑨ 兼容性 / 正交试验法 | 边界 | x | x | x | x | 中 |  |',
    '| TC-073 | x | 兼容性 | ⑨ 兼容性 / 正交试验法 | 边界 | x | x | x | x | 中 |  |',
    '',
    md,
  ].join('\n');
  const r = gate.applyCompatCaseRepair(full, '需求：用户登录功能');
  assert.strictEqual(r.removed, 2, '兼容性用例未移除');
  assert.ok(/豁免（原文未要求兼容性）/.test(r.text), '维度矩阵没标豁免');
  assert.ok(/豁免（用例已移除）/.test(r.text), '设计方法矩阵没标豁免');
  assert.ok(/TC-001~TC-005/.test(r.text), '正常范围被改坏');
});

t('reconcileStatsBreakdown 按实际条数重算分项并去掉自相矛盾的「差额」', () => {
  const start = SERVER.indexOf('function reconcileStatsBreakdown(');
  assert.ok(start > 0, '找不到 reconcileStatsBreakdown');
  let i = SERVER.indexOf('{', start), depth = 0;
  for (; i < SERVER.length; i += 1) { if (SERVER[i] === '{') depth += 1; else if (SERVER[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } } }
  const fn = new Function(`${SERVER.slice(start, i)}\nreturn reconcileStatsBreakdown;`)();
  assert.ok(/reconcileStatsBreakdown\(text, counted\.cases\)/.test(SERVER), 'TotalFix 未接分项重算');
  const text = [
    '- 总计：**84** 个（去重后；差额 4 条为兼容性维度 12 条正交用例超出估算的部分）',
    '- 按设计方法：等价类划分法 3 个 / 场景法 18 个（合计=总数 84）',
    '- 按维度：① 用户 5 / ② 数据 16 / ⑨ 兼容性 12',
    '- 高优先级：26 个',
    '- 中优先级：58 个',
    '- 低优先级：0 个',
    '',
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | x | a | ① 用户 / 场景法 | 正常 | x | x | x | x | 高 |  |',
    '| TC-002 | x | b | ② 数据 / 等价类划分法 | 异常 | x | x | x | x | 中 |  |',
  ].join('\n');
  const cases = gate.parseCaseTable(text).cases;
  const r = fn(text, cases);
  assert.ok(/按设计方法：等价类划分法 1 个 .*场景法 1 个/.test(r.text), `方法分项没重算：${r.text}`);
  assert.ok(/按维度：① 用户 1 \/ ② 数据 1 \/.*⑨ 兼容性 0/.test(r.text), `维度分项没重算：${r.text}`);
  assert.ok(/高优先级：1 个/.test(r.text) && /中优先级：1 个/.test(r.text), '优先级分项没重算');
  assert.ok(!/差额|合计=总数 84/.test(r.text), '矛盾说明仍在');
});

t('覆盖率/追溯：补强后的 DC 行能映射到真实 FR 编号', () => {
  // 只需确认 resolveRequirementTrace 支持按接口路径/码值/公共契约关键词反查
  const start = SERVER.indexOf('function buildRequirementIndex(');
  assert.ok(start > 0, '找不到 buildRequirementIndex');
  assert.ok(/pathHits/.test(SERVER) && /codeHits/.test(SERVER) && /headerKeywords/.test(SERVER),
    '没有接口/码值/请求头关键词反查');
  assert.ok(/const trace = resolveRequirementTrace\(\{ \.\.\.c, input, steps, expected \}, requirementIndex\)/.test(SERVER),
    'trace 没用补强后的字段');
});

// ---------------- ③ 九维探针接口型去编造 ----------------
const REQ = [
  '托管系统技术方案需求分析报告（节选）',
  '| FR-001 | 预凭证接口（/custody/preAuth） | 必填 clawUid、skillId、sign | 成功 resultcode=103000；clientId 为空返回 130082 |',
  '| FR-002 | 凭证校验接口（/custody/validate） | 必填 creditToken、sign | 成功 resultcode=103000 |',
  '| FR-011 | 返回码体系 | 103000 成功、103101 错误的请求签名、130082 clientId 不能为空 |',
  '| FR-019 | 通用请求头与签名规则 | header：clientId、timestamp（yyyyMMddHHmmssSSS）、interfaceVersion、traceId 均必填；sign 为 MD5 |',
  '性能：clientId 限流 1000 次/分钟，并发场景需保证幂等。终端：移动端浏览器与 PC 端需可用；需兼容主流浏览器。网络：弱网与断网重连。',
].join('\n');

t('接口型需求：九维补齐不再产出编造场景（多设备登录/unauthorized/分页导出/标签页 409）', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ);
  ctx.sourceText = REQ.slice(0, 20000);
  const gen = casesMod.generateDimensionCases({
    task: '托管系统技术方案：网络环境与终端环境九维必测点',
    inputSpec: { accessCode: { type: 'string' }, clawUid: { type: 'string' } },
    requirementContext: ctx,
  });
  const blob = gen.cases.map((c) => `${c.id} ${c.name} ${c.steps} ${c.expected}`).join('\n');
  assert.ok(!/已在其他设备登录|登录已过期/.test(blob), '仍含多设备登录/会话超时文案');
  assert.ok(!/unauthorized/.test(blob), '仍含 unauthorized');
  assert.ok(!/分页导出|10000 条数据/.test(blob), '仍含分页导出场景');
  assert.ok(!/两个标签页|冲突提示 409/.test(blob), '仍含标签页/409');
  const sd = gen.cases.find((c) => c.id === 'SD-001');
  assert.ok(sd && !/页面/.test(sd.expected), `SD-001 仍有页面断言：${sd && sd.expected}`);
  const ud5 = gen.cases.find((c) => c.id === 'UD-005');
  assert.ok(ud5 && !/103000/.test(ud5.expected), `UD-005 失败断言被追加成功码：${ud5 && ud5.expected}`);
  const pf3 = gen.cases.find((c) => c.id === 'PF-003');
  assert.ok(pf3 && !/失败时返回错误码/.test(pf3.expected), `PF-003 正向用例被判失败方向：${pf3 && pf3.expected}`);
});

t('形态检测用完整需求原文而不是模型的一句话 task', () => {
  const src = fs.readFileSync(path.join(SKILL, 'dimension-cases.js'), 'utf8');
  assert.ok(/const shapeSrc = applicabilityText \|\| String\(params\.task \|\| ''\)/.test(src),
    '未用完整需求原文做 detectShape');
  assert.ok(/const pActionRaw = deforeignize\(p\.action, lexicalShape\)/.test(src),
    '动作仍走 lexicalOnly（会跳过接口型 UI 改写）');
});

t('方向判定在改写后执行，且不把「不返回 5xx」当失败分支', () => {
  const src = fs.readFileSync(path.join(SKILL, 'dimension-cases.js'), 'utf8');
  assert.ok(/const adaptedAssertion = adaptAssertion\(pAssertion, reqCtx\)/.test(src), '方向未基于改写后断言');
  assert.ok(/const dir = probeExpectationDirection\(adaptedAssertion\)/.test(src), 'dir 仍用旧断言');
  assert.ok(/不返回\|\|\s*不出现\|无\|非/.test(src) || /(?:不返回\|不出现\|无\|非\|不得返回)/.test(src),
    '未剥离否定状态码');
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
