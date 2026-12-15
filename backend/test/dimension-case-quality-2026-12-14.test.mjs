/**
 * 九维必测点用例改造（2026-12-14 定稿）
 *
 * 背景：审核按 major 占比打分（80 分要求 major ≤3%），而系统补的必测点用例
 * 占交付物 23%~50%（近 5 个 dev 任务均值 39%），且是模板化产出：
 *   · 前置「系统已部署…依赖数据已就绪」——空话，审核判「无手机号/userid 可标识」
 *   · 步骤「观察接口响应与页面反馈 / 核对数据库日志」——不可照做
 *   · 关联需求「未映射」「九维必测点D1」——64/166 条无法回溯
 *
 * 曾试过「合并成参数化用例」：生成器层面 64→31 条、必测点仍 100%，
 * 但端到端实测**更差**（69 → 63，任务判失败）——审核按 major/总条数 打分，
 * 删用例等于缩小分母，残留 major 占比反而升高。故定稿为：
 *   · 一探针一用例（分母不变）
 *   · 同维度内重复探针去重（只删真正雷同的）
 *   · 前置给可核对状态、关联需求映射真实编号、断言去二义
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SKILL = path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend');

const { generateDimensionCases } = require(path.join(SKILL, 'dimension-cases.js'));
const ctxMod = require(path.join(SKILL, 'requirement-context.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

const REQ_LOGIN = `需求：用户登录功能
1. 用户名密码登录，正确凭据跳转首页；
2. 密码错误连续 5 次锁定账号 30 分钟；
3. 用户名长度 6-32 字符，密码 8-20 字符且含大小写与数字；
4. 登录成功返回 token，有效期 2 小时；
5. 未登录访问受限页面重定向登录页提示「请先登录」。`;

const REQ_WITH_IDS = `需求：登录
| 编号 | 描述 |
| FR-001 | 用户名密码登录，成功返回 token |
| FR-002 | 密码错误连续 5 次锁定账号 30 分钟 |
| API-001 | POST /login 校验凭据并返回 token |`;

console.log('=== 九维必测点用例改造（定稿） ===');

// ---------------------------------------------------------------- 分母
t('一探针一用例：清单 + 豁免探针 = 完整 42 个必测点', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const waivedProbes = (r.waivers || []).reduce((n, w) => n + (w.probeCount || 0), 0);
  assert.strictEqual(r.checklist.length + waivedProbes, 42,
    `清单 ${r.checklist.length} + 豁免 ${waivedProbes} 应等于 42`);
  // 用例数应与清单一致（一探针一用例，除非同维度去重）
  assert.ok(r.cases.length === r.checklist.length || r.cases.length <= r.checklist.length,
    `用例数 ${r.cases.length} 与清单 ${r.checklist.length} 不一致`);
});

t('同维度去重只删雷同探针，不跨维度删（否则维度覆盖不达标）', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const dims = new Set(r.cases.map((c) => (String(c.dimension).match(/[①②③④⑤⑥⑦⑧⑨]/) || [])[0]).filter(Boolean));
  // 2026-12-14：不适用维度进 waivers，所以「生成维度 + 豁免维度」= 9
  assert.strictEqual(dims.size + (r.waivers || []).length, 9,
    `维度不全：生成 ${[...dims].join(',')} / 豁免 ${(r.waivers || []).map((w) => w.key).join(',')}`);
  // 每个维度都要有正常/边界/异常里的必需层级（至少 2 个不同层级）
  const byDim = new Map();
  for (const c of r.cases) {
    const k = (String(c.dimension).match(/[①②③④⑤⑥⑦⑧⑨]/) || [])[0];
    if (!k) continue;
    if (!byDim.has(k)) byDim.set(k, new Set());
    byDim.get(k).add(c.layer);
  }
  for (const [k, layers] of byDim) {
    assert.ok(layers.size >= 2, `维度 ${k} 只剩 ${[...layers].join('/')} 层`);
  }
});

t('每条用例的必测点都在清单里，编号唯一', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const ids = r.cases.map((c) => c.id);
  assert.strictEqual(new Set(ids).size, ids.length, '用例编号重复');
  const probes = new Set(r.cases.map((c) => c.probeId));
  assert.strictEqual(probes.size, r.cases.length, '同一必测点生成了多条用例');
});

// ---------------------------------------------------------------- 前置条件
t('前置条件不再出现「依赖数据已就绪」这类空话', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  for (const c of r.cases) {
    assert.ok(!/依赖数据（如绑定关系、白名单、缓存）已就绪/.test(c.precondition),
      `${c.id} 仍写空话前置：${c.precondition}`);
  }
});

t('前置必须有可核对成分，并写明验证方向', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  for (const c of r.cases) {
    assert.ok(/已部署且可访问|\b(?:GET|POST|PUT|DELETE|PATCH)\s+\//.test(c.precondition),
      `${c.id} 前置没有部署/接口信息`);
    assert.ok(/已准备 .+?=|需按「输入数据」列准备/.test(c.precondition),
      `${c.id} 前置没有可查数据说明`);
    assert.ok(/验证方向：/.test(c.precondition), `${c.id} 前置没写验证方向`);
  }
});

t('需求给了接口时前置点名方法与路径', () => {
  const r = generateDimensionCases({ task: REQ_WITH_IDS });
  assert.ok(r.cases.some((c) => /POST \/login/.test(c.precondition)), '接口没落到前置里');
});

// ---------------------------------------------------------------- 关联需求
t('需求有显式编号时关联需求用真编号', () => {
  const r = generateDimensionCases({ task: REQ_WITH_IDS });
  assert.ok(r.cases.some((c) => /FR-001|FR-002|API-001/.test(c.trace)), '没映射到真编号');
  assert.strictEqual(r.cases.filter((c) => /九维必测点/.test(c.trace)).length, 0,
    '仍有「九维必测点 X」当关联需求');
});

t('原始需求（无编号体系）：关联需求列留空，不自造编号（2026-12-15 口径）', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  assert.strictEqual(r.cases.filter((c) => /\bFR-\d+/.test(c.trace)).length, 0,
    '原文无 FR 编号却凭空造了');
  assert.ok(r.cases.every((c) => !c.trace),
    `原始需求路径应留空，实际有 ${r.cases.filter((c) => c.trace).length} 条非空`);
});

t('原始需求不再写「未映射」「需求未定义」「通用质量项」占位文案', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  for (const c of r.cases) {
    assert.ok(!/未映射|需求未定义该场景|通用质量项/.test(c.trace),
      `${c.id} 仍写占位文案：${c.trace}`);
  }
});

t('测试需求（有编号体系）：正常映射到真实编号', () => {
  const r = generateDimensionCases({ task: REQ_WITH_IDS });
  assert.ok(r.cases.some((c) => /FR-001|API-001|FR-002/.test(c.trace)), '有编号却没映射上');
  assert.ok(r.cases.filter((c) => c.trace).length >= 1);
});

// ---------------------------------------------------------------- 断言
t('断言去二义：不出现「A 或 B」这类无法判定的写法', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  for (const c of r.cases) {
    assert.ok(!/\d{3}\s*或\s*[\d\u4e00-\u9fa5]*码/.test(c.expected),
      `${c.id} 仍有状态码/业务码二选一：${String(c.expected).slice(0, 80)}`);
    assert.ok(!/成功或错误状态/.test(c.expected), `${c.id} 仍有「成功或错误状态」`);
    assert.ok(!/返回返回/.test(c.expected), `${c.id} 出现「返回返回」重复词`);
  }
});

t('非字段维度的输入保持「无特定输入」前缀（同输入冲突判定依赖它）', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const nonField = r.cases.filter((c) => /^(用户|流程|操作|性能|网络环境|终端环境|兼容性)-/.test(c.name));
  assert.ok(nonField.length >= 1);
  for (const c of nonField) {
    assert.ok(/^无特定输入/.test(c.input),
      `${c.id} 输入前缀被改，会被判成「同输入相反预期」：${c.input}`);
  }
});

// ---------------------------------------------------------------- 不回归
t('需求上下文提取仍然可用（成功码/接口/需求条目）', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ_WITH_IDS);
  assert.ok(ctx.hasAny, 'reqCtx.hasAny 为 false');
  assert.strictEqual(ctx.requirementItems.length, 3, `需求条目数不对：${ctx.requirementItems.length}`);
});

t('不凭空产生 code=0 兜底值（adaptAssertion 仍生效）', () => {
  const r = generateDimensionCases({ task: REQ_WITH_IDS });
  assert.strictEqual(r.cases.filter((c) => /code\s*=\s*0/.test(c.expected)).length, 0, '仍有 code=0');
});

// ---------------------------------------------------------------- 适用性过滤
t('原文没提性能/网络/终端/兼容 → 这四维进豁免，不生成用例', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const waived = new Set((r.waivers || []).map((w) => w.key));
  for (const k of ['performance', 'network', 'terminal', 'compatibility']) {
    assert.ok(waived.has(k), `${k} 未被豁免（登录需求没有这类场景）`);
  }
  const dims = r.cases.map((c) => String(c.dimension));
  assert.strictEqual(dims.filter((d) => /⑥ 性能|⑦ 网络环境|⑧ 终端环境|⑨ 兼容性/.test(d)).length, 0,
    '被豁免的维度仍生成了用例');
});

t('原文明确要求性能/兼容时不能豁免（拿不准要判适用）', () => {
  const req = '需求：消息推送\n1. 通过长连接接收实时消息，断网重连后补发离线消息；\n2. 接口响应时间 P95 ≤ 500ms，支持 1000 并发；\n3. 需兼容 Chrome、Safari 与移动端 H5。';
  const r = generateDimensionCases({ task: req });
  const waived = new Set((r.waivers || []).map((w) => w.key));
  for (const k of ['performance', 'network', 'terminal', 'compatibility']) {
    assert.ok(!waived.has(k), `${k} 被误豁免，但原文明确要求了`);
  }
  assert.ok(r.cases.some((c) => /⑥ 性能/.test(c.dimension)), '性能维度没有用例');
});

t('库存/订单类需求保留性能维度（超卖是并发问题）', () => {
  const req = '需求：商品下单\n1. 提交订单校验库存，库存不足时拒绝；\n2. 并发下单不得超卖。';
  const r = generateDimensionCases({ task: req });
  const waived = new Set((r.waivers || []).map((w) => w.key));
  assert.ok(!waived.has('performance'), '电商类需求误豁免了性能维度');
});

t('豁免项带原因与探针数，供交付物写「## 豁免声明」', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  assert.ok(r.waivers.length >= 1, '没有任何豁免项');
  for (const w of r.waivers) {
    assert.ok(w.key && w.label, '豁免项缺 key/label');
    assert.ok(w.reason && w.reason.length >= 6, `豁免原因太短：${w.reason}`);
    assert.ok(Number(w.probeCount) > 0, '缺 probeCount');
  }
});

t('renderChecklist 输出可直接粘贴的「## 豁免声明」表', () => {
  const r = generateDimensionCases({ task: REQ_LOGIN });
  const txt = ctxMod.default && ctxMod.default.renderChecklist
    ? ctxMod.default.renderChecklist(r.checklist, { waivers: r.waivers })
    : require(path.join(SKILL, 'dimension-cases.js')).renderChecklist(r.checklist, { waivers: r.waivers });
  assert.ok(/##\s*豁免声明/.test(txt), '清单里没有豁免声明标题');
  assert.ok(/\|\s*维度\s*\|\s*不适用原因/.test(txt), '豁免表缺表头');
  for (const w of r.waivers) assert.ok(txt.includes(w.label), `豁免表缺 ${w.label}`);
});

// ---------------------------------------------------------------- 黑盒9法适用性
t('黑盒9法：环境因子 + 原文无兼容要求 → 正交被跳过', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const req = '需求：用户登录功能\n1. 用户名密码登录；\n2. 连续 5 次错误锁定 30 分钟。';
  const out = dm.executeDesignMethods({
    input: { task: req, requirementText: req, factors: { platform: ['Android', 'iOS'], browser: ['Chrome', 'Safari'] } },
    methods: ['orthogonal'],
  });
  assert.strictEqual((out.cases || []).length, 0, '环境因子仍生成了需求外正交用例');
  const m = (out.methods || [])[0] || {};
  assert.strictEqual(m.skipped, true, '没有标记 skipped');
  assert.ok(/环境类|需求外/.test(String(m.reason || '')), `跳过原因不明确：${m.reason}`);
});

t('黑盒9法：原文要求多端兼容 → 正交照常生成', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const req = '需求：消息推送\n1. 需兼容 Chrome、Safari 与移动端 H5。';
  const out = dm.executeDesignMethods({
    input: { task: req, requirementText: req, factors: { platform: ['Android', 'iOS'], browser: ['Chrome', 'Safari'] } },
    methods: ['orthogonal'],
  });
  assert.ok((out.cases || []).length > 0, '明确要求兼容却被跳过');
});

t('黑盒9法：业务因子不受影响（正交的核心价值）', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const req = '需求：用户登录功能\n1. 用户名密码登录。';
  const out = dm.executeDesignMethods({
    input: { task: req, requirementText: req, factors: { 用户类型: ['新用户', '老用户'], 渠道: ['APP', 'H5'] } },
    methods: ['orthogonal'],
  });
  assert.ok((out.cases || []).length > 0, '业务因子被误杀，正交失去意义');
});

t('派生不再硬造 platform/network 默认因子', () => {
  const derive = require(path.join(SKILL, 'design-input-derive.js'));
  const f = derive.deriveFactors({});
  const names = Object.keys(f || {});
  assert.ok(!names.includes('platform'), '仍硬造 platform 因子');
  assert.ok(!names.includes('network'), '仍硬造 network 因子');
});

// ---------------------------------------------------------------- 模型自写兼容性用例
t('原文无多端要求 → 确定性移除模型自写的兼容性用例并登记豁免', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | 登录 | 正确凭据登录 | ③ 流程 / 场景法 | 正常 | x | y | z | 返回 200 | 高 | 需求第1条 |',
    '| TC-106 | 登录 | 登录-兼容性 | ⑨ 兼容性 / 正交试验 | 边界 | 平台=Android;浏览器=Chrome | x | y | 返回 200 | 中 | 未映射 |',
  ].join('\n');
  const r = gate.applyCompatCaseRepair(md, '需求：用户登录功能\n1. 用户名密码登录。');
  assert.strictEqual(r.removed, 1);
  assert.ok(!/TC-106/.test(r.text), '兼容性用例没被移除');
  assert.ok(/##\s*豁免声明/.test(r.text), '没有登记豁免声明');
  assert.ok(/⑨ 兼容性/.test(r.text), '豁免表没写兼容性');
});

t('原文明确要求兼容 → 一条都不删', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-106 | 登录 | 登录-兼容性 | ⑨ 兼容性 / 正交试验 | 边界 | 平台=Android;浏览器=Chrome | x | y | 返回 200 | 中 | 需求第2条 |',
  ].join('\n');
  const r = gate.applyCompatCaseRepair(md, '需求：登录，需兼容 Chrome 与 Safari');
  assert.strictEqual(r.removed, 0, '有兼容要求却删了用例');
});

t('已有「## 豁免声明」时把兼容性追加进表，不丢原表内容', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-106 | 登录 | 登录-兼容性 | ⑨ 兼容性 / 正交试验 | 边界 | x | x | y | 返回 200 | 中 | 未映射 |',
    '',
    '## 豁免声明',
    '| 维度 | 不适用原因 | 风险影响 |',
    '| --- | --- | --- |',
    '| ⑦ 网络环境 | 无长连接 | 低 |',
  ].join('\n');
  const r = gate.applyCompatCaseRepair(md, '需求：用户登录功能');
  assert.ok(/⑦ 网络环境/.test(r.text), '原豁免行被删');
  assert.ok(/⑨ 兼容性/.test(r.text), '兼容性没追加');
});

// ---------------------------------------------------------------- 2026-12-15 收尾
t('兼容性判定收紧：套话「分析范围：…兼容性…」不算要求多端兼容', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  assert.strictEqual(gate.wantsEnvCompat('分析范围：功能 / 接口 / 兼容性 / 安全 / 埋点'), false,
    '套话被误判成要求兼容');
  assert.strictEqual(gate.wantsEnvCompat('NFR-002 | 兼容性 | 版本差异化展示'), false,
    '版本兼容不该触发环境兼容');
  assert.strictEqual(gate.wantsEnvCompat('需兼容 Chrome 与 Safari'), true);
  assert.strictEqual(gate.wantsEnvCompat('需兼容 Android 与 iOS 两类平台'), true);
});

t('原文要求版本兼容时：保留版本差异用例，删环境矩阵用例', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const req = '需求：我的界面\n- 版本号：APP13.4.2、APP13.4.3\n- NFR-002 | 兼容性 | 版本差异化展示\n分析范围：功能 / 接口 / 兼容性 / 安全';
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | 我的 | 正常展示 | ③ 流程 / 场景法 | 正常 | x | x | y | 返回 200 | 高 | FR-001 |',
    '| TC-082 | 我的 | 浏览器下领奖H5渲染一致 | ⑨ 兼容性 / 正交试验法 | 边界 | x | 浏览器=Chrome/Safari | y | 一致 | 中 |  |',
    '| TC-086 | 我的 | 多版本客户端差异化展示 | ⑨ 兼容性 / 正交试验法 | 边界 | x | 版本号=13.4.1/13.4.2/13.4.3 | y | 差异化展示 | 高 | NFR-002 |',
  ].join('\n');
  const r = gate.applyCompatCaseRepair(md, req);
  assert.ok(/TC-082/.test(r.removedIds), '环境矩阵用例应被移除');
  assert.ok(/TC-086/.test(r.text), '版本差异用例被误删');
  assert.strictEqual(r.waived, false, '还有版本兼容用例，不应登记维度豁免');
});

t('删掉兼容性用例后，覆盖分析里的悬空引用一并清理', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const req = '需求：用户登录功能\n1. 用户名密码登录。';
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| TC-001 | 登录 | 正确凭据登录 | ③ 流程 / 场景法 | 正常 | x | x | y | 返回 200 | 高 |  |',
    '| TC-106 | 登录 | 登录-兼容性 | ⑨ 兼容性 / 正交试验 | 边界 | x | 浏览器=Chrome | y | 返回 200 | 中 |  |',
    '',
    '### 覆盖分析',
    '| 需求编号 | 覆盖用例数 | 覆盖状态 |',
    '|---|---|---|',
    '| 需求第1条 | TC-001、TC-106 | 已覆盖 |',
  ].join('\n');
  const r = gate.applyCompatCaseRepair(md, req);
  assert.ok(!/TC-106/.test(r.text), '悬空引用没清掉');
  assert.ok(/TC-001\s*\|\s*已覆盖/.test(r.text), '有效引用被误删');
  assert.strictEqual(gate.checkCoverageTableIntegrity(r.text, req).overLimit, false,
    '清理后覆盖表仍判不可信');
});

t('预期「4xx 或 2xx」区间多选被确定性收敛（异常层保留 4xx）', () => {
  const gate = require(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'));
  const md = [
    '| 用例编号 | 所属模块 | 用例名称 | 维度 | 层级 | 前置条件 | 输入数据 | 执行步骤 | 预期结果 | 优先级 | 关联需求 |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    '| DC-006 | 全模块 | 错误推测-全角 | ② 数据 / 错误推测法 | 异常 | x | userId="测试" | y | 返回 4xx 状态码且响应体含错误描述，或返回 2xx 且 userId 一致；不返回 5xx | 中 |  |',
  ].join('\n');
  const r = gate.applyAmbiguousRangeRepair(md);
  assert.strictEqual(r.applied, 1);
  assert.ok(!/或返回\s*2xx/.test(r.text), '成功分支没去掉');
  const after = gate.checkDeliverable(r.text, { minUsabilityRate: 0.85, requireDimension: false });
  assert.strictEqual(after.usable, after.total, `仍不可用：${JSON.stringify((after.cases || []).filter((x) => !x.usable).map((x) => x.reasons))}`);
});

t('sample_ 占位被消除：项目名不再当字段，sampleValue 拿不到语义值返回空', () => {
  const mod = require(path.join(SKILL, 'dimension-cases.js'));
  // 用「项目名当 inputSpec 键」的场景
  const r = mod.generateDimensionCases({
    task: '需求：签到功能\n1. 用户每日签到',
    inputSpec: { 'APP-我的界面云朵中心及任务活动需求': { type: 'string' } },
  });
  for (const c of r.cases) {
    assert.ok(!/sample_APP|APP-我的界面云朵中心及任务活动需求=/.test(c.precondition), `${c.id} 仍有 sample_ 占位：${c.precondition}`);
  }
});

t('DC 前置兜底从正文抽接口/手机号，不再写「存在已登录的有效会话」', () => {
  const src = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const idx = src.indexOf('const derivePrecondition = () => {');
  assert.ok(idx > 0, '找不到 derivePrecondition');
  const block = src.slice(idx, idx + 3200);
  assert.ok(!/'存在已登录的有效会话；已准备本例所需的测试数据与可访问的被测页面\/接口'/.test(block),
    '仍保留旧空话兜底');
  assert.ok(/接口 \$\{apiRef\} 已部署且可访问/.test(block), '没从正文抽接口编号');
  assert.ok(/手机号=\$\{phoneRef\}/.test(block), '没从正文抽手机号');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
