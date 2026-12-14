/**
 * 2026-12-04 系统性梳理后的回归测试
 *
 * 覆盖本轮修复的、会导致「交付物错误 / 用户看不到结果 / 门禁误杀」的缺陷：
 *   1. 交付物物化被正文里的代码块切碎（报告只剩一个 json 片段）
 *   2. 系统生成的 DC/九维行把追溯率拉成永久不达标
 *   3. 九维数据/安全探针共用同一份输入 → 同输入相反预期
 *   4. 系统派生前置条件被判占位、且补丁表没有前置条件列
 *   5. 规则门禁 blocker 直接丢弃整份报告
 *   6. 自述缺失误杀小需求报告
 *   7. inconclusive 被广播成 passed
 *   8. 前端 409 把意图确认当任务锁
 *   9. 上游注入硬切 / 只筛 completed 不筛审核结论
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, '..');
const SERVER = fs.readFileSync(path.join(backendDir, 'server.js'), 'utf8');
const GATE = fs.readFileSync(path.join(backendDir, 'lib/case-quality-gate.js'), 'utf8');
const RULES = fs.readFileSync(path.join(backendDir, 'lib/quality-rules.js'), 'utf8');
const TIMELINE = fs.readFileSync(path.join(backendDir, 'database/task-timeline-dao.js'), 'utf8');
const MAIN_TS = fs.readFileSync(path.join(backendDir, '../frontend/src/stores/main.ts'), 'utf8');
const DIM_CASES = fs.readFileSync(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/dimension-cases.js'), 'utf8');

let pass = 0, fail = 0;
const pending = [];
function t(name, fn) {
  // 支持异步用例：先收进队列，末尾统一 await（同步用例也走同一队列，保持输出顺序）
  pending.push((async () => {
    try { await fn(); pass++; console.log(`  ✅ ${name}`); }
    catch (e) { fail++; console.log(`  ❌ ${name} :: ${e.message}`); }
  })());
}

console.log('\n=== 交付物物化 ===');

t('报告/用例类智能体走「整份正文即交付物」', () => {
  const setDecl = SERVER.match(/const markdownPrimaryAgents = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(setDecl, '缺少 markdownPrimaryAgents');
  for (const a of ['test-requirement-analyzer', 'test-case-generator', 'test-scheme-generator']) {
    assert.ok(setDecl[1].includes(`'${a}'`), `白名单缺少 ${a}`);
  }
});

t('整份 md fence 包裹会被剥壳（避免内层 json 提前闭合）', () => {
  assert.ok(/function stripWholeDocFence/.test(SERVER), '缺少 stripWholeDocFence');
  assert.ok(/stripWholeDocFence\(task\.result/.test(SERVER), '成功分支未剥壳');
  assert.ok(/stripWholeDocFence\(rawResult\)/.test(SERVER), '失败分支未剥壳');
});

console.log('\n=== 追溯率 / 九维 ===');

t('系统生成行不参与追溯率分母', () => {
  assert.ok(/SYSTEM_GENERATED_ID_RE/.test(GATE), '缺少系统行识别');
  assert.ok(/isSystemGeneratedCase\(c\)/.test(GATE), '追溯检查未排除系统行');
  assert.ok(/only-system-cases/.test(GATE), '缺「全是系统行」的跳过分支');
});

t('九维探针输入按维度/语义区分（不再共用合法值）', () => {
  assert.ok(/abnormalInputFor/.test(DIM_CASES), '缺少按探针构造输入');
  // 2026-12-14：探针改为分组合并后变量名从 p 变成 x.probe，
  // 断言宽松成「必须把 dim.key 传进去」——这才是要守的行为（按维度区分输入）
  assert.ok(/abnormalInputFor\([^)]*,\s*dim\.key\)/.test(DIM_CASES), '调用时未传维度');
  // 安全维必须在前、且先判审计再判脱敏（否则 SD-005 与 SD-003 输入撞车）
  const secBlock = DIM_CASES.slice(DIM_CASES.indexOf("if (dimKey === 'security')"));
  const auditIdx = secBlock.indexOf('/审计|日志|痕迹/');
  const maskIdx = secBlock.indexOf('/脱敏|明文|敏感/');
  assert.ok(auditIdx > 0 && maskIdx > auditIdx, '安全维匹配顺序错误（审计必须在脱敏之前）');
});

t('九维必测点缺口可被确定性补齐（不只补缺层级）', () => {
  assert.ok(/missingProbesByMark/.test(SERVER), '缺少 missingProbes 索引');
  assert.ok(/missProbes\.has\(String\(probeKey\)\)/.test(SERVER), '补齐未使用必测点缺口');
});

console.log('\n=== 前置条件 ===');

t('派生前置条件带具体取值，不再写「已准备 X 基线数据」', () => {
  assert.ok(/pickFieldExample/.test(SERVER), '缺少字段示例值');
  assert.ok(/已准备 \$\{f\}=\$\{sample\} 的有效测试数据/.test(SERVER), '前置未落到具体值');
  assert.ok(!/已准备 \$\{f\} 的合法基线数据/.test(SERVER), '仍在用被判占位的写法');
});

t('外科修复支持前置条件列', () => {
  assert.ok(/'precondition'\]/.test(GATE), 'splice 未包含 precondition');
  assert.ok(/m\.precondition = ci/.test(GATE), 'mapPatchHeader 未识别前置条件列');
  assert.ok(/needsPreconditionFix/.test(GATE), '外科提示词未处理前置条件');
});

console.log('\n=== 门禁与审核 ===');

t('规则门禁 blocker 不再丢弃整份交付物', () => {
  assert.ok(!/return \{\s*success: false,\s*error: `交付物未通过确定性检查/.test(SERVER),
    '仍在 blocker 时 return success:false');
  assert.ok(/已强标注后交付并进入审核/.test(SERVER), '缺少强标注交付路径');
});

t('需求编号列名同义容忍（需求ID/编号/需求标识）', () => {
  assert.ok(/'需求ID'/.test(RULES) && /'需求标识'/.test(RULES), '列名仍只认「需求编号」');
});

t('总数校正提前到门禁检查之前', () => {
  const firstGate = SERVER.indexOf('gateReport = checkCaseQuality(text, {');
  const preFix = SERVER.indexOf('门禁前按实际');
  assert.ok(preFix > 0 && preFix < firstGate, '总数校正仍晚于门禁检查');
});

t('自述缺失按智能体分流，不误杀需求分析', () => {
  assert.ok(/reqRows >= 1 \|\| hasReportSections/.test(SERVER), '需求分析类缺实质判据');
  assert.ok(/hasSubstance/.test(SERVER), '缺统一实质产出判定');
});

t('inconclusive 不再被广播成 passed', () => {
  assert.ok(/const broadcastVerdict = \(lastVerdict && lastVerdict\.verdict\)/.test(SERVER), '广播仍硬编码 passed');
  assert.ok(/inconclusive/.test(MAIN_TS), '前端未识别 inconclusive');
  assert.ok(/t\.reviewPassed = false|task\.reviewPassed = !inconclusive/.test(MAIN_TS), '前端未把 inconclusive 标记为未审核');
});

t('审核输入对交付物本身也做截断并告知省略区间', () => {
  assert.ok(/OUTPUT_FOR_REVIEW/.test(SERVER), '缺少交付物审核上限');
  // 模板里是字面 `${outputForReview}${outputTruncSection}`，正则需转义 $ 与 {
  assert.ok(/\$\{outputForReview\}\$\{outputTruncSection\}/.test(SERVER), '未使用截断后的交付物');
});

console.log('\n=== 前置条件区分场景（任务 27ee928e） ===');

t('前置不同的对照用例不判「同一输入相反预期」', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const cases = [
    { id: 'TC-047', input: 'phone=8f3a6c1d9b0e4f27a5c8d1e2b3f40618、clawUid=CU6002、sign=9f8e7d6c5b4a39281706f5e4d3c2b1a0',
      precondition: '入访 IP=10.20.30.11（白名单内）', expected: 'resultcode="103000"，解绑成功' },
    { id: 'TC-048', input: 'phone=8f3a6c1d9b0e4f27a5c8d1e2b3f40618、clawUid=CU6002、sign=9f8e7d6c5b4a39281706f5e4d3c2b1a0',
      precondition: '调用方 IP=10.20.30.40（不在 white_ip 白名单）', expected: 'resultcode="130059"，IP白名单校验失败' },
  ];
  const r = g.checkSameInputConflictingExpectation(cases);
  assert.equal(r.violations.length, 0, `合法对照用例被判冲突：${JSON.stringify(r.violations)}`);
});

t('前置相同的真冲突仍然检出', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const cases = [
    { id: 'X-001', input: 'phone=13800138000, clawUid=CU1', precondition: '已登录；账号有效', expected: 'resultcode=103000 成功' },
    { id: 'X-002', input: 'phone=13800138000, clawUid=CU1', precondition: '已登录；账号有效', expected: '返回 4xx 拒绝' },
  ];
  const r = g.checkSameInputConflictingExpectation(cases);
  assert.equal(r.violations.length, 1, '真冲突被放过');
});

t('兼容性正交用例：接口因子给接口断言，浏览器因子才给 UI 断言', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const m = require(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/design-methods.js'));
  const api = m.genOrthogonal({
    factors: { 客户端: ['Chrome', 'Firefox'], 版本: ['最新版', '上一版'] },
    fieldEndpointMap: { clawUid: { method: 'POST', path: '/custody/preAuth' } },
    hasUI: true,
    requirementText: '有授权页，也有 /custody/preAuth 接口；需兼容 Chrome/Firefox 最新版与上一版',
  });
  for (const c of api.cases) {
    assert.ok(!/页面(?:加载|渲染)|元素可见|按钮可见|控制台无\s*JS/.test(c.expected),
      `接口兼容性用例仍写 UI 断言：${c.expected.slice(0, 60)}`);
  }
  const ui = m.genOrthogonal({
    factors: { 浏览器: ['Chrome', 'Safari'], 分辨率: ['1920x1080', '1366x768'] },
    fieldEndpointMap: { x: { method: 'GET', path: '/a' } },
    hasUI: true,
    requirementText: '有页面；需兼容 Chrome/Safari 与 1920x1080、1366x768 分辨率',
  });
  assert.ok(/页面(?:加载|渲染)|元素可见/.test(ui.cases[0].expected), '浏览器渲染用例丢了 UI 断言');
});

console.log('\n=== 文档级门禁误杀（任务 2744d2bc） ===');

t('数量口径：不同单位的并列数量不判矛盾', async () => {
  const g = await import('../lib/case-quality-gate.js');
  assert.equal(g.checkQuantityConsistency('按 5 个并行组组织，共 126 条用例').length, 0,
    '「5 个并行组」与「126 条用例」被当成同一总数');
  assert.ok(g.checkQuantityConsistency('FR-017 写明 13 个返回码，实际列举 103000 至 110044 共 14 个').length >= 1,
    '同单位的真矛盾未被检出');
});

t('覆盖表：字段并列（phone/loginName/mobile）不被当成接口路径', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const orig = [
    '| 需求编号 | 需求名称 | 需求描述 |',
    '|---|---|---|',
    '| NFR-003 | 安全 | 报文中 phone/loginName/password/mobile 均为密文 |',
    '| NFR-004 | 签名 | 别的需求 |',
  ].join('\n');
  const cases = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-019 | M1 | 明文检查 | ⑤ 安全 / 错误推测法 | 异常 | 前置 | x=1 | 1. 以明文 loginName 调用 POST /custody/smsSend | 报文含密文 | 中 | NFR-003 |',
    '\n### 覆盖分析\n',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| NFR-003 | TC-019 | 已覆盖 |',
  ].join('\n');
  const r = g.checkCoverageTableIntegrity(cases, orig);
  assert.equal(r.violations.length, 0, `字段并列被误判成接口：${JSON.stringify(r.violations)}`);
});

t('覆盖表：真的漏测接口仍要检出', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const orig = [
    '| 需求编号 | 需求名称 | 需求描述 |',
    '|---|---|---|',
    '| FR-020 | 用户信息 | 调用 /custody/getUserInfo 返回用户信息 |',
    '| FR-021 | 其他 | 别的东西 |',
  ].join('\n');
  const cases = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | M1 | 某用例 | ② 数据 / 等价类划分法 | 正常 | 前置 | a=1 | 1. 调用 POST /other/path | 返回 200 | 中 | FR-020 |',
    '\n### 覆盖分析\n',
    '| 需求编号 | 覆盖用例 | 覆盖状态 |',
    '|---|---|---|',
    '| FR-020 | TC-001 | 已覆盖 |',
  ].join('\n');
  const r = g.checkCoverageTableIntegrity(cases, orig);
  assert.ok(r.violations.length >= 1, '漏测接口未被检出');
});

console.log('\n=== 成功码抽取（任务 44345f3b） ===');

t('「成功码」不能跨句/跨列表抓数字', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const rc = require(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/requirement-context.js'));
  // 真实原文：「前 1000 次全部正常返回成功码；第 1001 次被限流拒绝」
  const text = '预期：前 1000 次全部正常返回成功码；第 1001 次被限流拒绝（超限码待确认）';
  const got = rc.extractSuccessCode(text);
  assert.ok(!got || got.code !== '1001', `把「第 1001 次」当成成功码：${JSON.stringify(got)}`);
});

t('正常写法的成功码仍能抽出', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const rc = require(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/requirement-context.js'));
  assert.equal(rc.extractSuccessCode('成功码：103000')?.code, '103000');
  assert.equal(rc.extractSuccessCode('解密失败返回非成功码（103308）'), null, '否定用法未被排除');
});

console.log('\n=== 门禁未过项可见性（任务 c80c0a69） ===');

t('checkDeliverable 返回全部 24 项 *Pass 判定', async () => {
  const g = await import('../lib/case-quality-gate.js');
  // 注意：单元格里不能有真实换行，否则整行被拆成两行、表格解析不出数据行
  const row1 = '| TC-001 | M1 | 某用例 | ② 数据 / 等价类划分法 | 正常 | 前置 | a=1 | 1. 准备 2. 执行 3. 核对 | 返回 200 且 resultcode=103000 | 中 | FR-001 |';
  const row2 = row1.replace(/TC-001/, 'TC-002');
  const cases = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    row1, row2,
  ].join('\n');
  const rep = g.checkDeliverable(cases, { originalInput: 'FR-001 某需求' });
  assert.equal(rep.applicable, true, `最小样本未进入检查：${rep.reason}`);
  const expected = ['usabilityPass','dimensionPass','quantityPass','inventionPass','constraintPass',
    'declaredTotalPass','traceabilityPass','assertionPass','dbObjectPass','endpointCodePass',
    'dataConsistencyPass','responseFieldPass','formatSelfPass','codeConsistencyPass',
    'boundaryDistinctPass','preflightPass','templateResiduePass','fieldNamesPass',
    'endpointExistsPass','sameInputPass','assertionKindPass','credentialsPass',
    'signFormatPass','coverageIntegrityPass'];
  const missing = expected.filter((k) => !(k in rep));
  assert.equal(missing.length, 0, `判定层读不到这些项，文案只能说「门禁未通过」：${missing.join(',')}`);
});

t('残缺重复串「领取领取」可确定性折叠，合法叠用不动', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const bad = '状态迁移-待领取→已完成(点击待领取领取奖励)';
  assert.ok(!/领取领取/.test(g.applyRepeatedTokenRepair(bad).text), '「领取领取」未被折叠');
  const legit = '一步一个脚印，一次一点点，一起看看';
  assert.equal(g.applyRepeatedTokenRepair(legit).text, legit, '合法叠用被误改');
});

console.log('\n=== 非业务 URL 不得被当成接口（任务 c80c0a69） ===');

t('飞书文档链接、App 深链、本地路径不被抽成业务接口', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const rc = require(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/requirement-context.js'));
  const text = [
    '参考文档：https://xxx.feishu.cn/docx/KPEAd1m9uoJ5bnxOPRLciHSbnff 必填 feishu blockId blockType doc_app_id',
    '安卓 IOS 客户端内直接跳：mcloud://main/navigationColumn?params=eyJjb2x1bW5JZCI6IDEwNTl9',
    '附件路径 /Users/zhaochengqing/WorkBuddy/x.docx 参数 platform params',
  ].join('\n');
  const ctx = rc.deriveRequirementContext(text);
  const fields = Object.keys(ctx.fieldEndpointMap || {});
  const badFields = fields.filter((f) => /^(feishu|blockId|blockType|doc_app_id|platform|params)$/i.test(f));
  assert.equal(badFields.length, 0, `文档平台/本地路径字段被当成业务字段：${badFields.join(',')}`);
  const badPaths = Object.values(ctx.fieldEndpointMap || {}).filter((v) => /^\/(docx|Users|main)\b/.test(v.path));
  assert.equal(badPaths.length, 0, `非业务路径被当成接口：${JSON.stringify(badPaths)}`);
});

t('真实业务接口仍能被抽出', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const rc = require(path.join(backendDir, '../qclaw-skills/9dem-executor/backend/requirement-context.js'));
  const text = 'POST /custody/smsSend 必填 loginName, mobile, sign\nGET /custody/getUserInfo 参数 accessToken';
  const ctx = rc.deriveRequirementContext(text);
  const paths = (ctx.endpoints || []).map((e) => e.path);
  assert.ok(paths.includes('/custody/smsSend'), `真实接口没抽到：${paths.join(',')}`);
  assert.equal(ctx.fieldEndpointMap?.loginName?.path, '/custody/smsSend', '字段未归到所属接口');
});

console.log('\n=== 入口与上下文 ===');

t('前端 409 先判意图确认，不再被改写成任务锁', () => {
  const catchIdx = MAIN_TS.indexOf("code: 'TASK_CONFLICT', message: errMsg, status: 409");
  assert.ok(catchIdx > 0);
  const before = MAIN_TS.slice(Math.max(0, catchIdx - 500), catchIdx);
  assert.ok(/error\?\.code === 'INTENT_CONFIRM_REQUIRED'[\s\S]{0,40}throw error/.test(before),
    '意图确认未在任务锁之前原样抛出');
});

t('上游注入不硬切前 60000 字，改为结构压缩', () => {
  assert.ok(!/const budget = 60000;\s*const body = report\.length > budget/.test(SERVER), '仍是字符硬切');
  assert.ok(/compactToBudget\(report, \{ maxTokens: Math\.floor\(budgetChars \/ 1\.5\) \}\)/.test(SERVER),
    '未走结构压缩');
});

t('审核未通过的上游报告不作为基准注入', () => {
  assert.ok(/t\.reviewPassed === false && \(t\.reviewVerdict === 'failed' \|\| t\.reviewVerdict === 'veto'\)/.test(SERVER),
    '未排除审核失败的上游报告');
});

t('「继续优化」的需求原文不再先 slice 再判超长', () => {
  assert.ok(!/const prevRequirement = String\(prev\.input \|\| ''\)\.slice\(0, 20000\)/.test(SERVER),
    'prevRequirement 仍在先切片（压缩分支恒为死代码）');
  assert.ok(/prevRequirementForPrompt/.test(SERVER), '缺按预算压缩后的注入变量');
});

console.log('\n=== SSE / 时间线 ===');
t('广播剔除前端不读的超大字段（keeps input/result）', () => {
  // 2026-12-10：清单新增 __willReview（内部状态机标记，不该外泄到任何 payload）
  assert.ok(/BROADCAST_TASK_OMIT = new Set\(\['skillExecutions', 'originalInput', 'chat_history', '__willReview'\]\)/.test(SERVER),
    '剥离清单不正确（input/result 必须保留）');
  assert.ok(/message = \{ \.\.\.message, task: toBroadcastTask\(message\.task\) \}/.test(SERVER), '广播未应用瘦身');
  // task_created 会被前端 unshift 进任务列表，input 不能剥
  assert.ok(!/BROADCAST_TASK_OMIT[\s\S]{0,80}'input'/.test(SERVER), 'input 被误剥（任务列表会丢输入）');
  // result 是面板渲染正文的来源，同样不能剥
  assert.ok(!/BROADCAST_TASK_OMIT[\s\S]{0,80}'result'/.test(SERVER), 'result 被误剥（面板会空白）');
});

t('时间线超长事件切片落盘并可拼回', () => {
  assert.ok(/_chunkIndex/.test(TIMELINE) && /_chunkTotal/.test(TIMELINE), '缺少切片元数据');
  assert.ok(/pendingChunks/.test(TIMELINE), '读取端未拼回切片');
  assert.ok(/#chunk\$\{i\}/.test(TIMELINE), '切片未按 type#chunk 落盘');
});

t('前端对超大完成事件有兜底（出错也要出交付物提示）', () => {
  assert.ok(/ensureTaskDeliverable\(fallbackId/.test(MAIN_TS), 'onmessage 出错未兜底拉交付物');
  assert.ok(/轮询上限用尽，任务/.test(MAIN_TS), '轮询耗尽无可见提示');
  assert.ok(/maxAttempts = 960/.test(MAIN_TS), '轮询上限仍不足 40 分钟');
});

console.log('\n=== 同输入冲突（真实数据） ===');

t('长度边界用例修完输入仍与有效用例不同（避免自造同输入冲突）', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const long = 'A'.repeat(600);
  const boundary = g.repairPlaceholderInput(`phone="${long}"`, '等价类-phone-长度过长 | 边界');
  const normal = g.repairPlaceholderInput(`phone="${long}"`, '等价类-phone-有效取值 | 正常');
  assert.ok(boundary.repaired && normal.repaired, '两条都应触发修复');
  assert.notEqual(boundary.input, normal.input, '边界用例与有效用例被修成了同一输入');
  assert.ok(boundary.input.length > 30, '边界用例没保住长度');
});

t('「HTTP 400」算失败侧，「不得返回 5xx」不算（避免假冲突/漏判）', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const cases = [
    { id: 'A-001', input: 'lotteryTimes=101', expected: 'HTTP 400；响应体 code≠0 且 message 含「超出范围」' },
    { id: 'A-002', input: 'lotteryTimes=101', expected: 'HTTP 状态码 400；响应体 code 非 0；参数校验失败' },
  ];
  const r = g.checkSameInputConflictingExpectation(cases);
  assert.equal(r.violations.length, 0, `同判失败的两条被判成冲突：${JSON.stringify(r.violations)}`);

  const okCases = [
    { id: 'B-001', input: 'rank=5, pageNum=2', expected: '返回 200 且不得返回 5xx' },
    { id: 'B-002', input: 'rank=5, pageNum=2', expected: 'HTTP 400，参数越界' },
  ];
  const r2 = g.checkSameInputConflictingExpectation(okCases);
  assert.equal(r2.violations.length, 1, '一成功一失败没被判出冲突');
});

t('「无特定输入」这类说明不参与同输入分组', async () => {
  const g = await import('../lib/case-quality-gate.js');
  const cases = [
    { id: 'PD-001', input: '无特定输入（按执行步骤构造条件）', expected: '每一步接口均返回成功状态' },
    { id: 'PD-003', input: '无特定输入（按执行步骤构造条件）', expected: '接口返回 403，越权被拒绝' },
  ];
  const r = g.checkSameInputConflictingExpectation(cases);
  assert.equal(r.violations.length, 0, '系统说明串被当成真实输入');
});

await Promise.all(pending);
console.log(`\n回归测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
