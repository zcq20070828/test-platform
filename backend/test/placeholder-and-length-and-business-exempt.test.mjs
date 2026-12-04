/**
 * 三项修复（2026-12-03）
 *
 * 用户要求：「继续修。模型理解能力如果是业务方面的原因造成的，那就豁免吧」。
 *
 * 四份真实文档（两份原始需求 + 两份测试需求）跑下来，剩下的 major 集中在：
 *   ① 单字母占位输入（authType="A"、phone="A"）—— 确定性可修
 *   ② 标称长度与实际输入不符（称 129 字符实 74、称 65 实 64）—— 确定性可修
 *   ③ 业务理解差异（排行榜 1000 名当字段范围、档位奖励串任务）—— 按用户要求豁免
 *
 * 本文件锁住这三项。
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
const VERDICT = read('backend', 'lib', 'review-verdict.js');
const VIEW = read('frontend', 'src', 'views', 'TasksView.vue');
const { inspectCase, buildSurgicalRepairPrompt, checkAssertionKindMismatch, checkSameInputConflictingExpectation, checkPlaintextCredentials, inspectAssertion } = await import(
  path.resolve(ROOT, 'backend', 'lib', 'case-quality-gate.js')
);

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

const ctx = { requireDimension: true };
const mk = (id, name, input, layer = '正常') => ({
  id, name, input, layer,
  dimension: '② 数据 / 等价类划分法',
  precondition: '被测接口已部署且可访问',
  steps: `1. 调用 POST /api/activity/apply 传 ${input}`,
  expected: '返回 resultcode=103000 且 data.uid 非空',
});

console.log('=== 单字母占位 / 标称长度 / 业务豁免 单元测试 ===');

// ---- ① 单字母占位 ----

t('语义字段被赋单字符值 → 判不可用', () => {
  for (const [id, name, input] of [
    ['DC-001', '等价类-authType-有效取值', 'authType="A"'],
    ['DC-002', '等价类-phone-格式合法', 'phone="A"'],
    ['DC-003', '等价类-verificationCode-取值', 'verificationCode="A"'],
  ]) {
    const r = inspectCase(mk(id, name, input), ctx);
    assert.ok(!r.usable, `${name} 未被判不可用`);
    assert.ok(r.reasons.includes('placeholderInput'), `${name} 原因不对：${r.reasons}`);
  }
});

t('单字符本身就是合法语义的字段不误杀（flag="Y"）', () => {
  const r = inspectCase(mk('DC-010', '等价类-flag-取值', 'flag="Y"'), ctx);
  assert.ok(r.usable, `flag="Y" 被误判：${r.reasons}`);
});

t('占位输入行会进外科式待修清单，且待修列含「输入数据」', () => {
  const cases = [mk('DC-001', '等价类-authType-有效取值', 'authType="A"')];
  const rep = {
    applicable: true,
    cases: cases.map((c) => ({ ...inspectCase(c, ctx), caseRef: c })),
  };
  const prompt = buildSurgicalRepairPrompt(rep, { maxItems: 10 });
  assert.ok(/输入数据/.test(prompt), '待修列没提「输入数据」');
  // 补丁表必须带输入数据列，否则模型给了值也替换不上
  assert.ok(/\| 用例编号 \| 维度 \| 层级 \| 输入数据 \| 预期结果 \| 执行步骤 \|/.test(prompt),
    '补丁表头缺「输入数据」列');
  assert.ok(/禁止用单字符占位/.test(prompt), '修复规则没禁止单字符占位');
});

// ---- ② 标称长度不符 ----

t('用例名称称 N 字符、输入实际不符 → 判不可用', () => {
  const r = inspectCase(
    mk('DC-042', '边界值-remark-maxLength+1(129字符)', `remark="${'a'.repeat(74)}"`, '边界'),
    ctx,
  );
  assert.ok(!r.usable, '标称 129 实 74 却判可用');
  assert.ok(r.reasons.includes('declaredLengthMismatch'), `原因不对：${r.reasons}`);
});

t('名称与输入长度一致 → 不误杀', () => {
  const r = inspectCase(
    mk('DC-043', '边界值-remark-maxLength(128字符)', `remark="${'a'.repeat(128)}"`, '边界'),
    ctx,
  );
  assert.ok(r.usable, `128 字符对上了却判不可用：${r.reasons}`);
});

// ---- ③ 业务理解豁免 ----

t('review-verdict 保留 business 档，不降级成 major', () => {
  assert.ok(/severity: \['blocker', 'major', 'minor', 'exempt', 'business'\]/.test(VERDICT),
    'business 不在白名单里，会被强制降成 major');
  assert.ok(/business: issues\.filter\(\(i\) => i\.severity === 'business'\)\.length/.test(VERDICT),
    '没有统计 business 条数');
  // blocker/major 计数必须排除 business（不能把它算进密度）
  assert.ok(/major: issues\.filter\(\(i\) => i\.severity === 'major'\)\.length/.test(VERDICT),
    'major 计数口径被改动了');
});

t('审核提示词有「业务理解类豁免」规则，且划清了边界', () => {
  assert.ok(/业务理解类问题的处理规则/.test(SERVER), '没有业务豁免规则');
  // 源码里反引号是转义的（模板字符串内）
  assert.ok(/severity=\\?`business\\?`/.test(SERVER), '没告诉审核员用 business 档');
  // 必须列明哪些不能豁免，否则会被滥用
  assert.ok(/以下情形不得归为 business/.test(SERVER), '没列「不得豁免」清单');
  assert.ok(/与原文\*\*明确写死\*\*的定义冲突/.test(SERVER), '没排除「与明确定义冲突」');
  assert.ok(/编造原文不存在的接口\/字段\/码值\/文案/.test(SERVER), '没排除编造');
  assert.ok(/同一输入给出相反的预期/.test(SERVER), '没排除自相矛盾');
  // 判据一句话总结
  assert.ok(/「原文有明确答案、交付物写错了」是缺陷/.test(SERVER), '没有一句话判据');
});

t('前端把 business 显示为「业务理解差异」而不是内部值', () => {
  assert.ok(/note\.severity === 'business' \? '业务理解差异'/.test(VIEW),
    '前端直接暴露 business 内部值');
});


// ---- 泛指占位账号（「账号 A」）与总数分项矛盾 ----

t('「账号 A 登录活动页」这类泛指代号判不可用', () => {
  const cases = [
    { id: 'TC-006', name: '任务完成', dimension: '③ 流程 / 场景法', layer: '正常',
      precondition: '活动已上线', input: '任务=开启备份',
      steps: '1. 已登录账号 A 进入活动页 2. 完成任务并返回',
      expected: '按钮由【待领取】变【已完成】' },
    { id: 'TC-009', name: '用户对比', dimension: '① 用户 / 等价类划分法', layer: '正常',
      precondition: '两类账号各一', input: '移动用户 A、异网用户 B',
      steps: '1. 分别登录查询 2. 对比结果', expected: '两类结果不同' },
  ];
  for (const c of cases) {
    const r = inspectCase(c, ctx);
    assert.ok(!r.usable, c.id + ' 未判不可用');
    assert.ok(r.reasons.includes('placeholderAccount'), c.id + ' 原因不对：' + r.reasons);
  }
});

t('「账号A类」「用户B端」这类分类表述不被判为占位账号', () => {
  const c = { id: 'TC-020', name: '分类', dimension: '① 用户 / 等价类划分法', layer: '正常',
    precondition: '已登录', input: '账号A类用户',
    steps: '1. 用账号A类用户登录 2. 查看可见范围',
    expected: '可见全部任务且入口文案为「全部任务」' };
  const r = inspectCase(c, ctx);
  // 只关心是否被「占位账号」误判；断言强弱是另一条检查，与本次改动无关
  assert.ok(!r.reasons.includes('placeholderAccount'), '账号A类被判占位账号：' + r.reasons);
});

t('reconcileDeclaredTotal 容忍 **加粗** 插在词与冒号之间', () => {
  // 实测 177453d5：「本次**总计**:198 个（去重后；由 TC 组 142 + DIM 组 42 + DC 组 14 构成）」
  // 原正则要求「总计」后直接是冒号，加粗符号 ** 插在中间就匹配不到，
  // 于是总数三处矛盾（198 / 283 / 196）一直修不掉。
  const idx = SERVER.indexOf('function reconcileDeclaredTotal');
  assert.ok(idx > 0, '找不到 reconcileDeclaredTotal');
  const block = SERVER.slice(idx, idx + 1400);
  assert.ok(/\[\*\\s\]/.test(block), '没有容忍加粗符号与空白');
});

t('提示词禁止「账号 A/B」泛指代号', () => {
  assert.ok(/禁止用「账号 A」「用户 B」这类泛指代号/.test(SERVER), '提示词没禁止泛指代号');
  assert.ok(/可直接使用的标识/.test(SERVER), '没要求给出可直接使用的标识');
});

// ---- 四类新检测（2026-12-03）----

t('「已准备合法基线数据」这种换马甲的套话也判占位', () => {
  const bad = { id: 'DC-001', name: 'x', dimension: '② 数据 / 等价类划分法', layer: '正常',
    precondition: '被测接口已部署且可访问；已准备合法基线数据',
    input: 'clawUid="CU6001"', steps: '1. 调用 POST /api/x', expected: '返回 resultcode=103000' };
  assert.ok(inspectCase(bad, ctx).reasons.includes('placeholderPrecondition'),
    '「已准备合法基线数据」没被判占位');
  // 给了具体标识就不判
  const good = { ...bad, precondition: '已准备 clawUid=CU6001 的绑定记录（bind_status=1）' };
  assert.ok(!inspectCase(good, ctx).reasons.includes('placeholderPrecondition'),
    '给了具体 clawUid 仍被判占位');
});

t('整行是「—」的排版占位判不可用', () => {
  const c = { id: 'TC-122A', name: '—', dimension: '② 数据 / 等价类划分法', layer: '正常',
    precondition: '已登录', input: '—', steps: '1. 操作', expected: '—' };
  const r = inspectCase(c, ctx);
  assert.ok(r.reasons.includes('placeholderRow'), '整行占位没被判：' + r.reasons);
});

t('接口用例的预期只写 UI 语义 → 判错配（25 条实测来源）', () => {
  const c = { id: 'DC-047', name: '正交-接口', dimension: '② 数据 / 正交试验法', layer: '正常',
    precondition: '已准备合法基线数据 clawUid=CU1', input: 'interfaceVersion=1.0, platformType=139, authType=0',
    steps: '1. 构造输入 interfaceVersion=1.0, platformType=139 2. 调用接口',
    expected: 'interfaceVersion=1.0 组合下页面加载返回 200 且关键元素可见，接口无 5xx' };
  const r = checkAssertionKindMismatch([c]);
  assert.ok(r.overLimit, 'UI 断言错配没被判');
  assert.ok(/页面\/元素/.test(r.violations[0].detail), '问题描述没点明');
});

t('纯接口断言不误判（有 HTTP 码但无 UI 词）', () => {
  const c = { id: 'TC-001', name: 'x', dimension: '② 数据 / 等价类划分法', layer: '正常',
    precondition: '已准备 clawUid=CU1', input: 'clawUid="CU1", sign="S1"',
    steps: '1. 调用 POST /custody/preAuth', expected: '返回 HTTP 200 且 resultcode=103000，data.uid 非空' };
  assert.ok(!checkAssertionKindMismatch([c]).overLimit, '纯接口断言被误判');
});

t('同输入相反预期判冲突（clawUid="" 成功 vs 拒绝）', () => {
  const cases = [
    { id: 'DC-017', input: 'clawUid=""', expected: '拒绝，返回 resultcode=103101' },
    { id: 'DC-071', input: 'clawUid=""', expected: '返回 resultcode=103000 成功' },
    { id: 'TC-001', input: 'clawUid="CU1"', expected: '返回 103000' },
  ];
  const r = checkSameInputConflictingExpectation(cases);
  assert.ok(r.overLimit, '同输入相反预期没被判');
  assert.ok(/DC-017|DC-071/.test(r.violations[0].detail), '没点出冲突的用例号');
});

t('同输入同结论（码值不同但都是成功侧）不误判', () => {
  const cases = [
    { id: 'A-1', input: 'clawUid=""', expected: '返回 103000 成功' },
    { id: 'A-2', input: 'clawUid=""', expected: '返回 103001，成功返回授权页' },
  ];
  assert.ok(!checkSameInputConflictingExpectation(cases).overLimit, '两个成功码被误判为冲突');
});

t('明文 ClientSecret 判不合格，打码/占位不误判', () => {
  const bad = '| ClientSecret | AbCd1234EfGh5678IjKl9012 |';
  assert.ok(checkPlaintextCredentials(bad).overLimit, '真凭据没被判');
  assert.ok(!checkPlaintextCredentials('| ClientSecret | AbCd****9012 |').overLimit, '打码的误判');
  assert.ok(!checkPlaintextCredentials('| ClientSecret | <your-client-secret> |').overLimit, '占位误判');
  assert.ok(!checkPlaintextCredentials('ClientSecret 前 16 位用作 AES 密钥').overLimit, '说明文字误判');
});

t('两个业务码用「或」并列判二义', () => {
  const r = inspectAssertion('返回 103001+authPageUrl 或 103000+creditToken');
  assert.ok(!r.verifiable, '双成功码并列没判弱');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
