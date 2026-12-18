/**
 * 九维必测点用例要落到需求上下文（2026-11-26）
 *
 * 真实故障：任务 7fd39497（托管系统需求）交付物 229 行，其中 **200 行**
 * 来自 9dem_executor 的 dimensionCases 模板，不是模型写的。审核判 36 分 + 一票否决，
 * 理由逐条对得上：
 *   · 「全表成功码写 code=0，与需求唯一成功码 103000 冲突」——101 行
 *   · 「步骤不可照做」——196 行都是「触发对应操作并观察接口响应与页面反馈」
 *   · 「0~255 长度与 C1~C16 因果规则均为需求外编造」
 * 审核原话点破了根因：「系统检查仅核结构」。
 *
 * 根因在探针断言里：42 个探针有 32 个写死了 HTTP 状态码/业务码，
 * 连「长度需在 6-32 位之间」这种具体区间都是编的。模板对任何需求都一样，
 * 所以必然与真实需求冲突。
 *
 * 修法：把需求原文提取成上下文（成功码/错误码/接口/状态/字段约束），
 * 用它替换断言与步骤里的硬编码；**查不到就降级成中性表述，绝不填默认值**。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.join(here, '..');
const SKILL = path.join(BACKEND, '..', 'qclaw-skills', '9dem-executor', 'backend');

const ctxMod = require(path.join(SKILL, 'requirement-context.js'));
const casesMod = require(path.join(SKILL, 'dimension-cases.js'));

let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`  ❌ ${name} :: ${e.message}`);
  }
}

console.log('=== 九维必测点接需求上下文 单元测试 ===');

// 托管系统需求的关键片段（摘自真实任务 7fd39497 的输入）
const REQ = `
## 一、项目信息
| 项目名称 | 托管系统技术方案 |

## 二、功能需求清单
| FR-001 | 预凭证接口（/custody/preAuth） | 必填 clawUid、skillId、devId、sign | ①无绑定记录：resultCode="103000"、data.authPageUrl 非空 |
| FR-002 | 凭证校验接口（/custody/validate） | 必填 creditToken、sign | ①有效 creditToken：resultcode="103000" |
| FR-006 | 短信下发接口（/custody/smsSend） | 必填 loginName、sign | ①成功：resultcode="103000"、resultDesc="成功" ②手机号不合法：原文码表 103308 |
| FR-005 | 凭证解绑接口（/custody/unbinding） | 按 clawUid 检索 uid_binding | ①入访 IP 不在白名单：原文 130059 ②成功：resultcode="103000" |

返回码表 14 行：103000＝成功；103308＝手机号不合法；130059＝IP白名单校验失败；105121＝时间格式错误
`;

// 同上需求的精简版：只保留「字段归属于哪个接口」必需的几行。
// 用于验证字段→接口反查，避免被长文本里的其他接口抢走匹配。
const REQ_BY_ENDPOINT = `
| FR-001 | 预凭证接口（/custody/preAuth） | 必填 clawUid、skillId、sign |
| FR-002 | 凭证校验接口（/custody/validate） | 必填 creditToken、type |
| FR-006 | 短信下发接口（/custody/smsSend） | 必填 loginName、sign |
`;

t('成功码从需求提取到 103000（而不是默认 0）', () => {
  const c = ctxMod.extractSuccessCode(REQ);
  assert.ok(c, '未提取到成功码');
  assert.strictEqual(c.code, '103000', `提取到 ${c.code}`);
});

t('错误码从码表提取（排除 HTTP 状态码）', () => {
  const codes = ctxMod.extractErrorCodes(REQ);
  assert.ok(codes.includes('103308'), `缺 103308，实际 ${codes.join(',')}`);
  assert.ok(codes.includes('130059'), `缺 130059`);
  assert.ok(!codes.includes('200'), 'HTTP 200 被误当业务错误码');
});

t('接口定义提取（含方法缺失时）', () => {
  const eps = ctxMod.extractEndpoints(REQ);
  const paths = eps.map((e) => e.path);
  assert.ok(paths.includes('/custody/preAuth'), `缺 preAuth，实际 ${paths.join(',')}`);
  assert.ok(paths.includes('/custody/smsSend'), `缺 smsSend`);
});

t('需求没写成功码时不编造（返回 null）', () => {
  const c = ctxMod.extractSuccessCode('用户登录后可以提交工单，填写标题和描述。');
  assert.strictEqual(c, null, '没有依据却返回了成功码');
});

t('code=0 被换成需求真值（真实故障形态）', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const out = casesMod.adaptAssertion('接口返回 HTTP 200，响应体 code=0，数据库新增 1 条记录', ctx);
  assert.ok(!/code\s*=\s*0/.test(out), `仍含 code=0：${out}`);
  assert.ok(out.includes('103000'), `未换成真值：${out}`);
});

t('需求无成功码时 code=0 降级为中性表述（不填默认值）', () => {
  const ctx = ctxMod.deriveRequirementContext('一个没有定义任何返回码的需求文档，只描述业务流程。');
  const out = casesMod.adaptAssertion('核心操作返回业务成功码 code=0', ctx);
  assert.ok(!/code\s*=\s*0/.test(out), `仍含 code=0：${out}`);
  assert.ok(!/\b0\b/.test(out.replace(/[^\d]/g, '|')), '降级后仍出现裸 0');
  assert.ok(/业务成功码/.test(out), `未保留语义：${out}`);
});

t('「长度需在 6-32 位之间」在需求无此区间时被降级（真实编造）', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const out = casesMod.adaptAssertion(
    '最小长度与最大长度返回 200；最小长度-1 与最大长度+1 返回 400，提示「长度需在 6-32 位之间」',
    ctx,
  );
  assert.ok(!/6-32/.test(out), `6-32 残留：${out}`);
  assert.ok(/以需求为准/.test(out), `未降级：${out}`);
});

t('需求真写了区间则保留', () => {
  const ctx = ctxMod.deriveRequirementContext('密码字段 6-32 位，超出提示「长度需在 6-32 位之间」。');
  const out = casesMod.adaptAssertion('返回 400，提示「长度需在 6-32 位之间」', ctx);
  assert.ok(/6-32/.test(out), `有依据的区间被误删：${out}`);
});

t('「触发对应操作」落到真实接口（审核原话：步骤不可照做）', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const probe = { title: '合法登录态下的主流程可用', action: '访问该功能主页并完成一次核心操作' };
  const steps = '1. 访问该功能主页\n2. 触发对应操作并观察接口响应与页面反馈\n3. 核对落库';
  const out = casesMod.adaptSteps(steps, probe, ctx, '托管系统');
  assert.ok(!/触发对应操作/.test(out), `仍是空话：${out}`);
  assert.ok(/\/custody\//.test(out), `未落到真实接口：${out}`);
});

t('需求无接口定义时步骤也不留空话', () => {
  const ctx = ctxMod.deriveRequirementContext('纯业务流程需求，没有任何接口路径描述。');
  const probe = { title: 'x', action: 'y' };
  const out = casesMod.adaptSteps('2. 触发对应操作并观察接口响应与页面反馈', probe, ctx, '工单系统');
  assert.ok(!/触发对应操作/.test(out), `仍残留：${out}`);
});

t('写死的终态「已完成」在需求无状态机时降级', () => {
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const out = casesMod.adaptAssertion('流程结束时状态变为「已完成」，数据库状态字段值为 completed', ctx);
  assert.ok(!/已完成/.test(out), `终态仍写死：${out}`);
  assert.ok(!/completed/.test(out), `completed 仍写死：${out}`);
});

t('需求真有状态机时用需求的状态值', () => {
  const ctx = ctxMod.deriveRequirementContext('工单提交后为待处理，客服领取后变为处理中，处理完成变为已解决。');
  assert.ok(ctx.stateValues.length >= 2, `未提取到状态机，实际 ${JSON.stringify(ctx.stateValues)}`);
  const out = casesMod.adaptAssertion('流程结束时状态变为「已完成」', ctx);
  assert.ok(!/已完成/.test(out), `未替换：${out}`);
});

t('状态值提取不吃流程叙述噪声（两轮都踩过）', () => {
  // 第一轮：业务服务端→IDaaS 被当成状态
  // 第二轮：「约束…状态 重放判定」被当成状态
  const noisy = '业务服务端→IDaaS 调用；timestamp 防重放：重放请求拒绝 状态 重放判定（待 CL-018）';
  const vals = ctxMod.extractStateValues(noisy);
  assert.ok(!vals.includes('业务服务端'), `把角色当状态：${vals.join(',')}`);
  assert.ok(!vals.includes('重放判定'), `把约束名词当状态：${vals.join(',')}`);
});

t('generateDimensionCases 全量不再产出 code=0（真实故障形态）', () => {
  const gen = casesMod.generateDimensionCases({ task: REQ, module: '托管系统' });
  assert.ok(gen.cases.length > 0, '没生成用例');
  const bad = gen.cases.filter((c) => /code\s*=\s*0/.test(c.expected));
  assert.strictEqual(bad.length, 0, `${bad.length} 条仍含 code=0`);
  const withReal = gen.cases.filter((c) => c.expected.includes('103000'));
  assert.ok(withReal.length > 0, '没有任何断言用上需求的成功码');
});

t('generateDimensionCases 步骤不再出现「触发对应操作」', () => {
  const gen = casesMod.generateDimensionCases({ task: REQ, module: '托管系统' });
  const bad = gen.cases.filter((c) => /触发对应操作/.test(c.steps));
  assert.strictEqual(bad.length, 0, `${bad.length} 条仍是空话步骤`);
  const withEp = gen.cases.filter((c) => /\/custody\//.test(c.steps));
  assert.ok(withEp.length > 0, '步骤未落到真实接口');
});

t('不传需求上下文时也不崩（降级路径）', () => {
  const gen = casesMod.generateDimensionCases({ task: '', module: '某系统' });
  assert.ok(Array.isArray(gen.cases), '返回值不是数组');
  assert.ok(gen.cases.length > 0, '没有兜底生成');
});

t('被测对象名不吃文档包裹标记', () => {
  const gen = casesMod.generateDimensionCases({
    task: '【用户上传的文档内容】\n=== 附件: 托管系统需求分析报告.docx ===\n# 需求分析报告',
  });
  assert.ok(!/用户上传的文档内容/.test(gen.stats.target), `把标记当成了被测对象：${gen.stats.target}`);
});

t('服务端在调用 9dem-executor 前注入需求上下文（即使模型自带也要覆盖）', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/if \(skillId === '9dem-executor'\) \{/.test(server),
    '未在 9dem-executor 调用前注入 requirementContext');
  // 2026-12-17：模型自带精简 requirementContext 时曾绕过服务端注入，
  // 导致维度适用性只拿到模型的一句 task 概述、错误豁免 ⑤ 安全
  assert.ok(!/skillId === '9dem-executor' && !a\.requirementContext/.test(server),
    '仍允许模型自带 requirementContext 绕过服务端权威上下文');
  assert.ok(/a\.requirementContext = \{ \.\.\.modelCtx, \.\.\.ctx \}/.test(server),
    '服务端上下文未覆盖/合并不完整');
  assert.ok(/deriveRequirementContext/.test(server), '未调用提取器');
  assert.ok(/ctxMod\.default \|\| ctxMod/.test(server), 'CJS 模块未从 default 取函数');
});

t('执行器把 requirementContext 透传给生成器', () => {
  const invoker = fs.readFileSync(path.join(SKILL, '9dem-invoker.js'), 'utf8');
  assert.ok(/requirementContext/.test(invoker), 'invoker 未接收 requirementContext');
  assert.ok(/generateDimensionCases\(\{[\s\S]{0,400}requirementContext/.test(invoker),
    '未把它传给 generateDimensionCases');
});

// ── 第二条根因：design.cases 落地路径 ──
//
// 只改 dimensionCases 是不够的。实测第二轮任务 3e22b7ce 才发现：
// 交付物里 79 处 code=0 和 196 处「触发对应操作」来自**另一条路** ——
// 服务端 buildDesignCasesMarkdown 把 design.cases 落成 DC-### 行时，
// steps 为空就补那句空话，strengthenAssertion 补的判定条件里写死 code=0。
t('strengthenAssertion 不再硬编码 code=0', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  // 只看代码行，注释里记录「这里曾经硬编码 code=0」是应该保留的
  const code = server
    .split('\n')
    .filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l))
    .join('\n');
  assert.ok(!/业务成功码 code=0/.test(code), '仍硬编码「业务成功码 code=0」');
  assert.ok(!/业务失败码 code≠0/.test(code), '仍硬编码「业务失败码 code≠0」');
  assert.ok(/successHint/.test(code), '未按需求上下文生成成功码提示');
});

t('strengthenAssertion 用需求真值（行为验证）', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = server.indexOf('function strengthenAssertion(');
  assert.ok(start > 0, '找不到 strengthenAssertion');
  const body = server.slice(start, start + 2600);
  assert.ok(/reqCtx\.successCode|reqCtx && reqCtx\.successCode/.test(body), '未读 successCode');
  assert.ok(/业务成功码/.test(body), '降级路径缺失');
});

t('buildDesignCasesMarkdown 接收并透传需求上下文', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/function buildDesignCasesMarkdown\(text, designCases, stats, reqCtx = null\)/.test(server),
    '签名未接 reqCtx');
  assert.ok(/strengthenAssertion\(expected, c, rowCtx, reqCtx\)/.test(server), '未透传给 strengthenAssertion');
  assert.ok(/buildDesignCasesMarkdown\(text, toolDesignCases, toolDesignStats, toolRequirementContext\)/.test(server),
    '调用点未传上下文');
});

t('落地时的空步骤不再写「触发对应操作」', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = server.indexOf('function buildDesignCasesMarkdown(');
  // 用语义结束标记而不是固定字符数：函数里新增逻辑（2026-12-02 加前置条件派生）
  // 会把后半段推出固定窗口，造成假失败。
  const end = server.indexOf('\nfunction buildDimensionCasesMarkdown', start);
  const body = server.slice(start, end > start ? end : start + 9000);
  // 2026-12-04：callHint 增加 expected 参数——步骤与断言必须同语义
  // （UI 断言不能给「调用接口」步骤，否则系统自造「接口/UI 断言错配」）
  assert.ok(/callHint\(caseText, c\.endpoint, c\.expected\)/.test(body), `未按用例文本+接口归属+断言语义生成步骤`);
  assert.ok(!/\n3\. 触发对应操作并观察接口响应与页面反馈/.test(body),
    '空步骤兜底仍是「触发对应操作」');
});

// 第三条根因：183 条用例的步骤一律写 preAuth，而用例名说的是别的接口。
// 九维探针标题是通用描述，只按探针语义匹配会全部落到 endpoints[0]。
t('步骤接口要按用例点名的字段反查（不是一律 preAuth）', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const ctx = ctxMod.deriveRequirementContext(REQ);
  assert.ok(Object.keys(ctx.fieldEndpointMap || {}).length > 0, '未提取字段→接口映射');
  const pick = (name) => casesMod.pickEndpointForCase(name, ctx.endpoints, null, ctx.fieldEndpointMap);
  const validate = pick('等价类-creditToken-长度合法');
  const sms = pick('等价类-loginName-长度合法');
  assert.ok(validate && /validate/.test(validate.path), `creditToken 未归到 validate：${validate && validate.path}`);
  assert.ok(sms && /smsSend/.test(sms.path), `loginName 未归到 smsSend：${sms && sms.path}`);
  assert.notStrictEqual(validate.path, sms.path, '两个字段被归到同一接口');
});

t('service 端的落地也做字段反查', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = server.indexOf('const pickEpFor =');
  assert.ok(start > 0, '找不到 pickEpFor');
  const body = server.slice(start, start + 1200);
  assert.ok(/fieldEndpointMap/.test(body), '未用字段→接口映射反查');
});

// ── 第四条根因：把接口路径/请求头集合当成可测字段 ──
//
// 实测任务 26a56e33：模型传的 inputSpec 里混进了 `/custody/validate` 与
// `commonHeaders`，生成出「等价类-/custody/validate-长度合法」这种用例，
// 输入是 `/custody/validate=""`。执行者不知道该怎么改一个 URL 路径的"长度"。
// 183 条用例全不可执行，审核判 6 个 blocker 一票否决。
t('接口路径 / 请求头集合 / 说明文字不被当成字段', () => {
  const invoker = require(path.join(SKILL, '9dem-invoker.js'));
  const r = invoker.filterRealFields({
    '/custody/validate': { type: 'string' },
    commonHeaders: { type: 'string' },
    '接口要素完整度（按要素计数）': { type: 'string' },
    '可用性分区': { type: 'string' },
    clientId: { type: 'string' },
  });
  assert.deepStrictEqual(Object.keys(r.spec), ['clientId'], `保留错了：${Object.keys(r.spec).join(',')}`);
  assert.ok(r.removed.length >= 4, `剔除太少：${r.removed.length}`);
});

t('design-methods 的 normalizeSpec 也过滤（两个入口都要挡）', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: {
        '/custody/validate': { type: 'string' },
        commonHeaders: { type: 'string' },
        clientId: { type: 'string' },
      },
    },
  });
  const names = out.cases.map((c) => String(c.name));
  assert.ok(!names.some((n) => n.includes('/custody')), '路径仍被当字段生成了用例');
  assert.ok(!names.some((n) => n.includes('commonHeaders')), '请求头集合仍被当字段');
  assert.ok(names.some((n) => n.includes('clientId')), '真字段被误删');
});

// 第五条：`0<=len(/custody/validate)<=undefined` 漏进交付物。
// undefined 来自 maxLength 取不到值，而它的兜底 255 又是编造的行业默认值。
t('maxLength 未定义时不编造 255，也不留 undefined', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({ input: { inputSpec: { clientId: { type: 'string' } } } });
  const blob = JSON.stringify(out.cases);
  assert.ok(!/undefined/.test(blob), '交付物里仍有 undefined');
  assert.ok(!/\b255\b/.test(blob), '仍编造了 255 长度上限');
  // 没有长度定义就不该生成长度边界用例，只留一条「有效取值」
  const lenCases = out.cases.filter((c) => /长度|边界值-.*Length|minLength|maxLength/.test(String(c.name)));
  assert.strictEqual(lenCases.length, 0, `无长度定义却生成了 ${lenCases.length} 条长度类用例`);
  assert.ok(out.cases.length > 0, '一条都没生成，过度删减');
});

t('需求真写了长度时仍生成边界用例', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({ input: { inputSpec: { sign: { type: 'string', minLength: 1, maxLength: 32 } } } });
  const lenCases = out.cases.filter((c) => /长度|Length/.test(String(c.name)));
  assert.ok(lenCases.length >= 2, `有长度定义却只生成 ${lenCases.length} 条长度用例`);
  assert.ok(!/undefined/.test(JSON.stringify(out.cases)), '有长度定义仍出 undefined');
});

// ── 第六/第七条：改名与改值互相打脸 ──
//
// 实测任务 6963d2b1（修完前五条之后）：审核判 27 条 major，其中两大簇
// 都是我引入或未覆盖的：
//   ① 「错误推测-clawUid-空值」输入却是 clawUid="a" ——
//      repairPlaceholderInput 把 `""` 当占位符换成了语义值；
//   ② 约 30 条「传空串」断言「≠103000」，对合法值必然失败。
t('空值用例的输入必须保持为空', () => {
  const { repairPlaceholderInput } = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  assert.strictEqual(repairPlaceholderInput('clawUid=""', '错误推测-clawUid-空值').input, 'clawUid=""',
    '空串被"修复"成了非空值');
  assert.strictEqual(repairPlaceholderInput('clientId=""', '').input, 'clientId=""',
    '空串被当占位符替换');
});

t('长度边界用例仍按位数修正（别为了保空值把这条也废了）', () => {
  const { repairPlaceholderInput } = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = repairPlaceholderInput(`password="${'A'.repeat(31)}"`, '边界值-密码31位');
  assert.ok(r.repaired, '长度边界未修正');
  assert.strictEqual(r.input.match(/"([^"]*)"/)[1].length, 31, '修正后长度不对');
});

t('无长度定义时不生成「超长输入」用例（没有基准就无所谓超长）', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({ input: { inputSpec: { clawUid: { type: 'string' } } } });
  const over = out.cases.filter((c) => /超长/.test(String(c.name)));
  assert.strictEqual(over.length, 0, `无上限定义却生成 ${over.length} 条超长用例`);
  // 空值用例必须还在（那是有意义的）
  assert.ok(out.cases.some((c) => /空值/.test(String(c.name))), '空值用例被误删');
});

t('有长度定义时超长用例仍生成且长度合理', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({ input: { inputSpec: { sign: { type: 'string', maxLength: 32 } } } });
  const over = out.cases.filter((c) => /超长/.test(String(c.name)));
  assert.ok(over.length >= 1, '有上限却没生成超长用例');
  const len = over[0].input.match(/"([^"]*)"/)[1].length;
  assert.ok(len > 32, `超长值只有 ${len} 字符，不超过上限 32`);
});

t('需求上下文在工具调用时就缓存（落地早于门禁循环）', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/let toolRequirementContext = null/.test(server), '没有缓存变量');
  assert.ok(/toolRequirementContext = a\.requirementContext/.test(server), '工具调用时未保存上下文');
});

t('design-methods 的正交断言不再写死 code=0', () => {
  const src = fs.readFileSync(path.join(SKILL, 'design-methods.js'), 'utf8');
  assert.ok(!/响应体 code=0/.test(src), 'design-methods 仍写死 code=0');
});

// ── 第八条：用例的接口归属要记在用例上，不能留给下游猜 ──
//
// 实测任务 539f4597：审核判「模块标 accessCodeValidate，步骤调 smsValidate」
// 「用例名与步骤接口错配」。根因是 inputSpec 是扁平的，8 个接口共用一份字段，
// 下游只能按名字猜。改成生成时就按字段归属打标。
t('用例自带接口归属（按字段归属打标）', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const ctx = ctxMod.deriveRequirementContext(REQ_BY_ENDPOINT);
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: {
        clawUid: { type: 'string' },
        creditToken: { type: 'string' },
        loginName: { type: 'string' },
      },
      fieldEndpointMap: ctx.fieldEndpointMap,
    },
  });
  const epOf = (field) => {
    const c = out.cases.find((x) => String(x.input || '').startsWith(field));
    return c && c.endpoint ? c.endpoint.path : '';
  };
  assert.ok(/preAuth/.test(epOf('clawUid')), `clawUid 未归到 preAuth：${epOf('clawUid')}`);
  assert.ok(/validate/.test(epOf('creditToken')), `creditToken 未归到 validate：${epOf('creditToken')}`);
  assert.ok(/smsSend/.test(epOf('loginName')), `loginName 未归到 smsSend：${epOf('loginName')}`);
});

t('执行器把 fieldEndpointMap 传进设计方法', () => {
  const invoker = fs.readFileSync(path.join(SKILL, '9dem-invoker.js'), 'utf8');
  assert.ok(/merged\.fieldEndpointMap = requirementContext\.fieldEndpointMap/.test(invoker),
    '未把字段→接口映射传下去');
});

t('服务端落地时优先用用例自带的接口归属', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = server.indexOf('const pickEpFor =');
  const body = server.slice(start, start + 700);
  assert.ok(/caseEndpoint/.test(body), '未优先使用用例自带的 endpoint');
});

// ── 第九条：维度列只写维度、没写方法 ──
//
// 实测任务 539f4597：7 条用例维度列只写「② 数据」，门禁判 missingMethod
// 计入不可用（可用率 97.7%），审核判 major。方法和层级一样是机械信息，
// 按行文字能确定性推出来，不该让模型返工这一列。
t('维度列缺方法时按行文字自动补', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const text = [
    '| 用例编号 | 用例名称 | 维度 | 层级 | 输入数据 | 执行步骤 | 预期结果 |',
    '|---|---|---|---|---|---|---|',
    '| TC-001 | 等价类-clawUid-合法 | ② 数据 | 正常 | clawUid="a" | 1.调用 | 返回 200 |',
    '| TC-002 | 边界值-clawUid-max | ② 数据 | 边界 | clawUid="A" | 1.调用 | 返回 400 |',
    '| TC-003 | 随便一条 | ② 数据 | 异常 | x | 1.调用 | 拒绝 |',
    '| TC-004 | 已有方法 | ② 数据 / 场景法 | 正常 | x | 1.调用 | ok |',
  ].join('\n');
  const r = gate.applyDimensionMethodRepair(text);
  assert.strictEqual(r.rowsRepaired, 3, `补了 ${r.rowsRepaired} 行（应为 3）`);
  assert.ok(/② 数据 \/ 等价类划分法/.test(r.text), '等价类用例未补出等价类划分法');
  assert.ok(/② 数据 \/ 边界值分析法/.test(r.text), '边界用例未补出边界值分析法');
  assert.ok(/② 数据 \/ 错误推测法/.test(r.text), '异常层未兜底为错误推测法');
  assert.ok((r.text.match(/② 数据 \/ 场景法/g) || []).length === 1, '已有方法被改动了');
});

t('补方法后 missingMethod 清零（真实交付物形态）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const text = [
    '| 用例编号 | 用例名称 | 维度 | 层级 | 输入数据 | 执行步骤 | 预期结果 |',
    '|---|---|---|---|---|---|---|',
    '| TC-001 | 等价类-a-合法 | ② 数据 | 正常 | a="x" | 1.调用 /api/x | 返回 200 |',
  ].join('\n');
  const before = gate.checkDeliverable(text, { originalInput: '' });
  const fixed = gate.applyDimensionMethodRepair(text);
  const after = gate.checkDeliverable(fixed.text, { originalInput: '' });
  const mm = (rep) => (rep.cases || []).filter((c) => c.reasons.includes('missingMethod')).length;
  assert.ok(mm(before) > 0 || before.applicable === false, '样例没触发 missingMethod，测试无意义');
  assert.strictEqual(mm(after), 0, '补完仍有 missingMethod');
});

t('服务端在门禁前调用方法补齐', () => {
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/applyCaseDimensionMethodRepair\(text\)/.test(server), '未在门禁前补方法');
});

// ★★ 端到端执行工具本身（2026-11-26 血泪教训）
//
// 上面所有测试都是「读源码 + 匹配字符串」，所以漏掉了一个必崩的 bug：
// 9dem-invoker 里 requirementContext 声明在设计方法之后，被之前的代码引用，
// 每次调用都抛 `Cannot access 'requirementContext' before initialization`。
// 工具返回 error → 模型反复重试 → 600s 超时，连续 4 个任务全失败，
// 而「全量回归通过」给了完全错误的信心。
//
// 判据：任何对 invoker 的改动，都必须真的跑一次 invoke()，断言 success !== false。
t('★★ invoke() 真的能跑通（TDZ / 依赖缺失都会在这里炸）', async () => {
  const invoker = require(path.join(SKILL, '9dem-invoker.js'));
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const out = await invoker.invoke({
    task: REQ,
    module: '托管系统',
    includeDimensionCases: true,
    includeDesignCases: true,
    requirementContext: ctx,
  });
  assert.notStrictEqual(out.success, false, `invoke 返回失败：${out.error || out.hint || '(无错误信息)'}`);
  assert.ok(out.error === undefined, `invoke 抛了错误：${out.error}`);
  assert.ok(Array.isArray(out.dimensionCases) && out.dimensionCases.length > 0,
    `dimensionCases 为空（${out.dimensionCases?.length}）`);
});

t('★★ 带 requirementContext 与不带都能跑通', async () => {
  const invoker = require(path.join(SKILL, '9dem-invoker.js'));
  for (const label of ['不带上下文', '带上下文']) {
    const params = { task: REQ_BY_ENDPOINT, module: '托管系统', includeDimensionCases: true, includeDesignCases: true };
    if (label === '带上下文') params.requirementContext = ctxMod.deriveRequirementContext(REQ_BY_ENDPOINT);
    const out = await invoker.invoke(params);
    assert.strictEqual(out.success !== false, true, `${label} 时 invoke 失败：${out.error}`);
  }
});

t('★★ 工具输出里没有 code=0 / 255 / undefined', async () => {
  const invoker = require(path.join(SKILL, '9dem-invoker.js'));
  const ctx = ctxMod.deriveRequirementContext(REQ);
  const out = await invoker.invoke({
    task: REQ, module: '托管系统', includeDimensionCases: true, includeDesignCases: true, requirementContext: ctx,
  });
  const all = [...(out.design?.cases || []), ...(out.dimensionCases || [])];
  assert.ok(all.length > 0, '没有生成任何用例');
  const blob = JSON.stringify(all);
  const code0 = all.filter((c) => /code\s*=\s*0/.test(String(c.expected))).length;
  assert.strictEqual(code0, 0, `${code0} 条断言仍含 code=0`);
  assert.ok(!/\bundefined\b/.test(blob), '输出里仍有 undefined');
});


// ── 第十~十二条：探针自带的「电商/通用 Web」场景假设 ──
//
// 实测任务 7028b200（被测对象是托管系统 / IDaaS 后端接口）：
// 交付物里 27 条九维用例讲的是库存超卖、SSE 长连接、身份证脱敏、租户越权，
// 需求里一个字都没有 —— 42 个探针是按通用 Web 电商写的。
// 审核判「需求外内容」并要求删除或改写。
const API_REQ = `
托管系统接口需求。POST /custody/preAuth 必填 clawUid、sign，成功 resultcode="103000"。
POST /custody/validate 必填 creditToken。POST /custody/smsSend 必填 loginName。
手机号需脱敏展示。
`;

t('接口型需求不产出电商/长连接/租户等异域场景', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const gen = casesMod.generateDimensionCases({ task: API_REQ, module: '托管系统' });
  const blob = gen.cases.map((c) => `${c.name} ${c.steps} ${c.expected} ${c.precondition}`).join('\n');
  const foreign = {
    '库存/超卖': /库存|超卖/g,
    'SSE/EventSource': /SSE|EventSource/g,
    '租户': /租户/g,
    '支付/订单状态': /待支付|已支付|已取消|订单号/g,
  };
  for (const [label, re] of Object.entries(foreign)) {
    const hits = blob.match(re) || [];
    assert.strictEqual(hits.length, 0, `仍含异域场景「${label}」${hits.length} 处：${hits.slice(0, 3).join(',')}`);
  }
});

t('需求没有的敏感字段不被写进断言（身份证）', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const gen = casesMod.generateDimensionCases({ task: API_REQ, module: '托管系统' });
  const blob = gen.cases.map((c) => `${c.steps} ${c.expected}`).join('\n');
  assert.ok(!/身份证/.test(blob), '需求只有手机号，却出现身份证');
  assert.ok(/手机号/.test(blob), '需求里的手机号反而没了');
});

t('接口型需求不产出「页面/按钮/控制台」断言', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  assert.strictEqual(ctxLocal.detectHasUI(API_REQ), false, '接口需求被判成有 UI');
  assert.strictEqual(ctxLocal.detectHasUI('用户点击登录按钮，在表单输入手机号后提交'), true,
    '含点击/按钮的需求被判成无 UI');
});

t('正交用例对接口系统不断言页面元素可见', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'enum', values: ['x', 'y'] }, b: { type: 'enum', values: ['p', 'q'] } },
      factors: { 平台: ['Android', 'iOS'], 网络: ['WiFi', '4G'] },
      hasUI: false,
      // 2026-12-14：环境因子只有在原文要求多端兼容时才生成正交用例
      requirementText: '需兼容 Android 与 iOS，覆盖 WiFi 与 4G 网络场景',
    },
  });
  const orth = out.cases.filter((c) => c.method === 'orthogonal');
  assert.ok(orth.length > 0, '没有生成正交用例');
  const uiAssert = orth.filter((c) => /页面|按钮|控制台/.test(String(c.expected)));
  assert.strictEqual(uiAssert.length, 0, `${uiAssert.length} 条正交断言仍在讲页面/按钮`);
});

// ── 第十三条：同一句预期里既有失败码又有成功码 ──
//
// 实测任务 7028b200：预期写「动作:130032 traceId不能为空」，
// 层级标「正常」，isReject 关键词一个都没命中，于是被追加
// 「返回 HTTP 200 或业务成功码 103000」——审核判「自相矛盾，无法判定」。
t('预期已写明失败码时不再追加成功码（防回归）', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/statesFailure/.test(src), '未识别「已写明失败结论」');
  assert.ok(/statedFailureCodes/.test(src), '未按需求错误码识别失败结论');
  assert.ok(/const isReject = [\s\S]{0,200}statesFailure/.test(src), 'isReject 未纳入 statesFailure');
});


// ── 第十四条：工具调用参数被流式截断 ──
//
// 实测事故（任务 fd5379cc）：日志 `[ToolLoop] 9dem_executor 执行失败:
// Expected ',' or '}' after property value in JSON at position 381`。
// 模型流式输出的 arguments 半截，直接 JSON.parse 抛错 → 工具失败 →
// 模型重试 → 反复 600s 超时。现在补 parseToolArguments（补引号/括号 + 丢尾段两策略）。
t('工具参数流式截断可修复，保住已流出内容', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const s0 = src.indexOf('function parseToolArguments(');
  const e0 = src.indexOf('async function spawnAgentSession(', s0);
  assert.ok(s0 > 0 && e0 > s0, '找不到 parseToolArguments');
  const fn = new Function(`${src.slice(s0, e0)}\nreturn parseToolArguments;`)();
  const ok = (raw) => {
    const r = fn(raw);
    assert.ok(r.ok, `无法修复：${raw}（${r.reason}）`);
    return r.value;
  };
  assert.deepStrictEqual(ok('{"task":"abc"}'), { task: 'abc' });
  assert.deepStrictEqual(ok('{"task":"abc'), { task: 'abc' }, '截断的字符串应补引号，不能丢掉 task');
  assert.deepStrictEqual(ok('{"task":"abc","inputSpec":{"clawUid":"x"'),
    { task: 'abc', inputSpec: { clawUid: 'x' } }, '嵌套对象截断未修复');
  assert.deepStrictEqual(ok('{"task":"abc",'), { task: 'abc' }, '尾部逗号未处理');
  const bad = fn('not json at all');
  assert.strictEqual(bad.ok, false, '完全非 JSON 应判失败，不能硬猜');
});

t('工具循环用 parseToolArguments 而不是裸 JSON.parse', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(!/JSON\.parse\(\(tc\.function && tc\.function\.arguments\)/.test(src),
    '仍有裸 JSON.parse 解析工具参数');
  assert.ok(/parseToolArguments\(tc\.function && tc\.function\.arguments\)/.test(src),
    '未改用 parseToolArguments');
});


// ── 第十五/十六条：因果图与判定表 ──
//
// 实测交付物里这两类用例长这样：
//   input  = C1=true & C2=true
//   expect = 产生结果:成功
// C1/C2 是原因编号，「成功」是效果名 —— 执行的人不知道改哪个字段、断言哪个码。
// 审核判「用抽象符号，未落到真实请求字段，未承接原文返回码」。
t('因果图/判定表断言落到真实字段与真实码值', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'string' }, b: { type: 'string' } },
      causes: [{ id: 'C1', name: 'a 非空' }, { id: 'C2', name: 'b 非空' }],
      effects: [{ id: 'E1', name: '成功' }],
      rules: [
        { id: 'R1', conditions: { C1: true, C2: true }, actions: { 成功: true } },
        { id: 'R2', conditions: { C1: true, C2: false }, actions: { 拒绝: true } },
      ],
      successCode: { code: '103000', field: 'resultcode' },
    },
  });
  const ce = out.cases.filter((c) => c.method === 'causeEffect');
  assert.ok(ce.length > 0, '没生成因果图用例');
  // 输入必须含原因名称（真实字段），不能只有 C1
  assert.ok(ce.every((c) => /a 非空|b 非空/.test(c.input)), '输入仍是纯 C1/C2 符号');
  // 成功分支要绑定真实成功码
  const ok = ce.find((c) => /成功/.test(c.expected));
  assert.ok(ok && /103000/.test(ok.expected), `成功断言没绑码值：${ok && ok.expected}`);
  // 失败分支要给出可判定判据
  const bad = ce.find((c) => /拒绝/.test(c.expected));
  assert.ok(bad && /不等于成功码\s*103000/.test(bad.expected), `失败断言不可判定：${bad && bad.expected}`);
});

t('因果图与判定表同规则只保留一套', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'string' }, b: { type: 'string' } },
      causes: [{ id: 'C1', name: 'a 非空' }, { id: 'C2', name: 'b 非空' }],
      effects: [{ id: 'E1', name: '成功' }],
      rules: [
        { id: 'R1', conditions: { C1: true, C2: true }, actions: { 成功: true } },
        { id: 'R2', conditions: { C1: true, C2: false }, actions: { 拒绝: true } },
      ],
      successCode: { code: '103000', field: 'resultcode' },
    },
  });
  const ce = out.cases.filter((c) => c.method === 'causeEffect');
  const dt = out.cases.filter((c) => c.method === 'decisionTable');
  // 判定表只应剩「所有条件均不满足」这类无规则指纹的兜底用例
  const dtRules = dt.filter((c) => c.ruleSig);
  assert.strictEqual(dtRules.length, 0, `判定表仍保留 ${dtRules.length} 条与因果图重复的规则`);
  assert.ok(ce.length > 0, '因果图被误删');
  // 统计口径必须自洽
  const st = out.stats;
  assert.ok(st.ruleDuplicatesRemoved >= 2, `规则级去重计数不对：${st.ruleDuplicatesRemoved}`);
  assert.ok(st.totalCasesBeforeDedupe - st.duplicatesRemoved >= st.uniqueCases,
    '去重前后数字不自洽');
});


// ── 第十七条：需求分析侧四条自洽性规则 ──
//
// 近 21 天需求分析交付物 42 条 major 里，requirement 11 / logic 10 / fact 7
// 集中在四类问题。四个规则都必须挂在 test-requirement-analyzer 上，
// 且不能因为只用 extractTableRows 拿到残缺行而恒真/恒假（第一版 8/8 全误判）。
t('需求分析四条自洽规则已挂载且不污染其他智能体', () => {
  const qr = require(path.join(BACKEND, 'lib', 'quality-rules.js'));
  const ids = qr.getRulesFor('test-requirement-analyzer').map((r) => r.id);
  for (const id of ['testabilityNoOpenCl', 'noSelfEndorsement', 'noPlaceholderRows', 'requirementCountMatches']) {
    assert.ok(ids.includes(id), `需求分析规则集缺 ${id}`);
  }
  const scheme = (qr.getRulesFor('test-scheme-generator') || []).map((r) => r.id);
  assert.ok(!scheme.includes('testabilityNoOpenCl'), '规则错挂到 test-scheme-generator');
});

t('可测性口径矛盾能被判出（判「是」却挂未闭合 CL）', () => {
  const qr = require(path.join(BACKEND, 'lib', 'quality-rules.js'));
  const rule = qr.getRulesFor('test-requirement-analyzer').find((r) => r.id === 'testabilityNoOpenCl');
  const bad = [
    '| 需求编号 | 需求名称 | 验收标准 | 可测试性 |',
    '|---|---|---|---|',
    '| FR-008 | 校验 | 并入 CL-012 跟踪修复（未闭合） | 是 |',
  ].join('\n');
  const good = [
    '| 需求编号 | 需求名称 | 验收标准 | 可测试性 |',
    '|---|---|---|---|',
    '| FR-001 | 校验 | 返回 resultcode=103000 | 是 |',
  ].join('\n');
  assert.strictEqual(rule.check(bad), false, '「是」+未闭合 CL 未判出');
  assert.strictEqual(rule.check(good), true, '正常行被误判');
});

t('自我背书能被判出', () => {
  const qr = require(path.join(BACKEND, 'lib', 'quality-rules.js'));
  const rule = qr.getRulesFor('test-requirement-analyzer').find((r) => r.id === 'noSelfEndorsement');
  assert.strictEqual(rule.check('本阶段准入条件已满足，矛盾消除，零依据条目：0 条'), false, '自我背书未判出');
  assert.strictEqual(rule.check('本报告列出 19 条功能需求与 14 个返回码。'), true, '正常报告被误判');
});

t('整行占位能被判出（且不误杀正常行）', () => {
  const qr = require(path.join(BACKEND, 'lib', 'quality-rules.js'));
  const rule = qr.getRulesFor('test-requirement-analyzer').find((r) => r.id === 'noPlaceholderRows');
  const rows = ['| 需求编号 | 需求名称 | 需求描述 |', '|---|---|---|'];
  for (let i = 1; i <= 10; i += 1) rows.push(`| FR-00${i} | 未知 | 未知 |`);
  assert.strictEqual(rule.check(rows.join('\n')), false, '大面积占位未判出');
  const ok = ['| 需求编号 | 需求名称 | 需求描述 |', '|---|---|---|'];
  for (let i = 1; i <= 10; i += 1) ok.push(`| FR-00${i} | 需求${i} | 应返回 resultcode=103000 |`);
  assert.strictEqual(rule.check(ok.join('\n')), true, '正常表被误判为占位');
});

t('声明条目数与实际条数不符能被判出', () => {
  const qr = require(path.join(BACKEND, 'lib', 'quality-rules.js'));
  const rule = qr.getRulesFor('test-requirement-analyzer').find((r) => r.id === 'requirementCountMatches');
  const rows = ['共 53 条需求', '', '| 需求编号 | 需求名称 |', '|---|---|'];
  for (let i = 1; i <= 10; i += 1) rows.push(`| FR-00${i} | 需求${i} |`);
  assert.strictEqual(rule.check(rows.join('\n')), false, '声明 53 / 实际 10 未判出');
});


// 模型常把 cause.name 直接写成编号（name='C1'），渲染出 `C1（C1）=true` ——
// 仍是占位标签。审核在任务 069e7a7d 里判了 29 条这类问题。
t('原因名称等于编号时不再产出「C1（C1）」', () => {
  // 部分有名称、部分没有：没有的那条只输出编号，不能出现 X（X）
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'string' } },
      causes: [{ id: 'C1', name: 'clawUid 非空' }, { id: 'C3', name: 'C3' }],
      effects: [{ id: 'E1', name: '成功' }],
      rules: [{ id: 'R1', conditions: { C1: true, C3: true }, actions: { 成功: true } }],
      successCode: { code: '103000', field: 'resultcode' },
    },
  });
  const ce = out.cases.filter((c) => c.method === 'causeEffect')[0];
  assert.ok(ce, '没生成因果图用例');
  assert.ok(!/C3（C3）/.test(ce.input), `仍是占位标签：${ce.input}`);
  assert.ok(/clawUid 非空（C1）/.test(ce.input), `有名称的没落上：${ce.input}`);
});

// 预期已写明成功码时不能再追加失败判据 —— 即使层级被标成「异常」。
// 实测任务 069e7a7d：约 30 条「同一格既写返回 103000 又写 resultcode≠103000」。
t('预期断言成功码时不再追加失败判据（防层级误标）', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  assert.ok(/assertsSuccessCode/.test(src), '未识别「预期已断言成功码」');
  assert.ok(/const isReject = assertsSuccessCode\s*\n?\s*\? false/.test(src),
    'isReject 未优先看「是否断言了成功码」');
});


// ── 第十八~二十条：c0bf9eff 的 4 个 blocker 对应缺陷 ──
//
// 实测任务 c0bf9eff（托管系统）审核判 4 个 blocker：
//   ① 45 条接口用例统一套用 code=0/401/403/409/DUPLICATE_SUBMIT/派奖扣减
//   ② authType（需求只定义 0/1/2）、expireTime 被当成 0~100 数值域
//   ③ 编造管理员/只读角色、越权、审计表
//   ④ 弱网骨架屏/切后台/标签页/缩放等 UI 内容（需求明确不做 UI 适配）
t('数值字段无范围时不编造 0~100', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({ input: { inputSpec: {
    authType: { type: 'number' },
    expireTime: { type: 'number' },
  } } });
  const fake = out.cases.filter((c) => /=100|=99|=50\b/.test(String(c.input)));
  assert.strictEqual(fake.length, 0, `仍编造 0~100 取值域：${fake.slice(0, 3).map((c) => c.input).join(' / ')}`);
  const bounded = dm.executeDesignMethods({ input: { inputSpec: { amount: { type: 'number', min: 1, max: 1000 } } } });
  assert.ok(bounded.cases.filter((c) => /边界值-amount/.test(String(c.name))).length > 0, '有范围的字段反而没生成边界用例');
});

t('接口用例模板落在需求码体系上（不再 code=0/409/派奖）', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = src.indexOf('function buildApiTestCaseRows(');
  const end = src.indexOf('function buildApiTestCasesMarkdown(', start);
  // 剥掉注释再判：注释里记录了「原来写死 code=0」的历史，不能算违规
  const body = src.slice(start, end)
    .split('\n')
    .filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l))
    .join('\n');
  assert.ok(/reqCtx/.test(body), '接口用例模板没有接需求上下文');
  assert.ok(!/code=0/.test(body), '仍写死 code=0');
  assert.ok(!/DUPLICATE_SUBMIT/.test(body), '仍写死 DUPLICATE_SUBMIT');
  assert.ok(!/派奖|扣减/.test(body), '仍写死派奖/扣减');
  assert.ok(/不等于成功码/.test(body), '失败判据不是可判定写法');
});

t('无角色体系时不产出管理员/只读/租户', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const gen = casesMod.generateDimensionCases({ task: API_REQ, module: '托管系统' });
  const blob = gen.cases.map((c) => `${c.name} ${c.steps} ${c.expected}`).join('\n');
  for (const re of [/管理员/, /只读/, /租户/]) {
    assert.ok(!re.test(blob), `仍出现 ${re} 角色体系内容`);
  }
});

t('无状态机时不产出 cancelled/状态变更记录表', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const gen = casesMod.generateDimensionCases({ task: API_REQ, module: '托管系统' });
  const blob = gen.cases.map((c) => `${c.steps} ${c.expected}`).join('\n');
  assert.ok(!/cancelled/.test(blob), '仍出现 cancelled');
  assert.ok(!/状态变更记录表/.test(blob), '仍出现状态变更记录表');
});

t('有状态机的需求仍保留其状态词（不回归）', () => {
  const casesMod = require(path.join(SKILL, 'dimension-cases.js'));
  const gen = casesMod.generateDimensionCases({
    task: '用户提交工单后为待处理，客服领取后变为处理中，处理完成变为已解决。',
    module: '工单系统',
  });
  const blob = gen.cases.map((c) => `${c.steps} ${c.expected}`).join('\n');
  assert.ok(/已解决/.test(blob), '真实状态机被误删');
  assert.ok(!/cancelled/.test(blob), '英文状态常量泄漏进断言');
});


// 实测任务 2edd19c4：系统回填的 45 条 IT-API 模板与模型自写的契约版**同编号并存**，
// 审核判 4 条 duplicate「执行者无法判定采用哪套」。
t('接口用例回填按编号去重，不与模型已有用例并存', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = src.indexOf('function buildApiTestCaseRows(');
  const end = src.indexOf('function buildApiTestCasesMarkdown(', start);
  const body = src.slice(start, end);
  assert.ok(/existingIds/.test(body), '没有按编号去重');
  assert.ok(/IT-\$\{row\.apiId\}-\$\{row\.suffix\}/.test(body), '去重键不是用例编号');
});

// 同一份任务：正文 240 / 接口章 285 / 系统检查 294，三处口径冲突。
t('声明总数按实际条数校正', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const start = src.indexOf('function reconcileDeclaredTotal(');
  const end = src.indexOf('function buildApiTestCasesMarkdown(', start);
  const fn = new Function(`${src.slice(start, end)}\nreturn reconcileDeclaredTotal;`)();
  const text = '- 总计：240 个（去重后）\n- 合计 285 条用例\n- 返回码 14 个';
  const r = fn(text, 294);
  assert.ok(r.patched >= 2, `只改了 ${r.patched} 处`);
  assert.ok(/294/.test(r.text), '总计未校正');
  assert.ok(!/240/.test(r.text), `旧总数残留：${r.text}`);
  assert.ok(!/285/.test(r.text), `旧合计残留：${r.text}`);
  assert.ok(/返回码 14 个/.test(r.text), '误改了业务计数');
});


// ── 第二十一条：接口级成功码 ──
//
// 实测审核：「preAuth 首次未绑定期望 resultcode=103000，FR-001 应为 103001」。
// 同一系统不同接口/分支的成功码可以不同，全局码套不对。
t('从需求提取接口级返回码', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  const map = ctxLocal.extractEndpointCodes([
    '| FR-001 | 预凭证—未绑定 | POST /custody/preAuth | ①无绑定记录 → resultcode="103001" |',
    '| FR-005 | 短信下发 | POST /custody/smsSend | ①合法密文 → resultcode="103000" |',
  ].join('\n'));
  assert.deepStrictEqual(map['/custody/preAuth'], ['103001'], `preAuth 取错：${JSON.stringify(map['/custody/preAuth'])}`);
  assert.deepStrictEqual(map['/custody/smsSend'], ['103000']);
});

t('接口码值校验：专属码错配判出，系统级通用码不误伤', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const ctx = {
    endpointCodes: {
      '/custody/preAuth': ['103001'],
      '/custody/smsSend': ['103000'],
      '/custody/getUserInfo': ['103000'],
      '/custody/unbinding': ['103000'],
    },
  };
  const cases = [
    { id: 'TC-1', layer: '正常', steps: '1.调用 POST /custody/preAuth', expected: 'resultcode=103000' },
    { id: 'TC-2', layer: '正常', steps: '1.调用 POST /custody/preAuth', expected: 'resultcode=103001' },
    { id: 'TC-3', layer: '正常', steps: '1.调用 POST /custody/smsSend', expected: 'resultcode=103001' },
    { id: 'TC-4', layer: '异常', steps: '1.调用 POST /custody/preAuth', expected: 'resultcode=130082' },
  ];
  const r = gate.checkEndpointSuccessCodes(cases, ctx);
  const ids = r.violations.map((v) => v.id);
  assert.ok(!ids.includes('TC-1'), '系统级通用码 103000 被误判');
  assert.ok(!ids.includes('TC-2'), '正确码被误判');
  assert.ok(ids.includes('TC-3'), '专属码错配未判出');
  assert.ok(!ids.includes('TC-4'), '异常层用例不该判');
  assert.strictEqual(r.overLimit, true, '有违规却没触发拦截');
});

t('门禁 pass 已包含接口码值校验，且调用点传入需求上下文', () => {
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(/endpointCodePass/.test(gate), '未接入 pass');
  assert.ok(/dbObjectPass && endpointCodePass/.test(gate), 'pass 判定缺接口码值项');
  const server = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const hits = (server.match(/reqContext: toolRequirementContext,/g) || []).length;
  assert.ok(hits >= 5, `门禁调用点只有 ${hits} 处传了需求上下文`);
});


// 第一版把任意 4~8 位数字都当码比对，5 份真实交付物报出 40+ 条几乎全是误报：
//   8080（端口）、3600000（毫秒时间戳）、130082（错误码，异常场景本来就该断言）。
t('接口码值校验不误伤端口/时间戳/错误码', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const ctx = { endpointCodes: {
    '/custody/preAuth': ['103001'],
    '/custody/smsSend': ['103000'],
    '/custody/getUserInfo': ['103000'],
    '/custody/unbinding': ['103000'],
  } };
  const cases = [
    { id: 'P1', layer: '正常', steps: '调用 /custody/preAuth', expected: 'resultcode=103000' },      // 通用码
    { id: 'P2', layer: '正常', steps: '调用 /custody/smsSend', expected: '端口 8080 可达' },          // 端口
    { id: 'P3', layer: '正常', steps: '调用 /custody/preAuth', expected: 'expireTime=3600000' },      // 时间戳
    { id: 'P4', layer: '正常', steps: '调用 /custody/preAuth', expected: 'resultcode=130082' },       // 错误码
    { id: 'P5', layer: '正常', steps: '调用 /custody/smsSend', expected: 'resultcode=103001' },       // 真错配
  ];
  const ids = gate.checkEndpointSuccessCodes(cases, ctx).violations.map((v) => v.id);
  assert.deepStrictEqual(ids, ['P5'], `误报/漏报：${ids.join(',')}`);
});


// 实测任务 1ab07e4c：「解密失败返回**非成功码**（103308 或待定码）」
// 里的「成功码」被「非」否定，正则却抓到 103308，
// 导致全局成功码被判成解密失败码，约 40 条自动补强的断言正负颠倒。
t('否定用法「非成功码（103308）」不被当成成功码', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  const text = [
    '① 合法入参且无绑定记录 → resultCode=103000、desc="成功"',
    '② 解密失败返回非成功码（103308 或待定码）',
    '③ 签名错误 → 返回 103101（码表定义）',
  ].join('\n');
  const sc = ctxLocal.extractSuccessCode(text);
  assert.ok(sc, '没有提取到成功码');
  assert.strictEqual(sc.code, '103000', `取错成功码：${sc.code}`);
});

t('分不出成功/失败时不猜（返回 null 走中性表述）', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  const sc = ctxLocal.extractSuccessCode('接口返回 103308。接口返回 103101。接口返回 130082。');
  assert.strictEqual(sc, null, `低置信度时仍给了码：${sc && sc.code}`);
});


// 实测任务 db8bf86b 审核判最多的一类：
//   「前置条件写 clawUid=CU1001，执行步骤却用 C1001」
//   「前置为 clawUid=CU6001，步骤却传 CU5003」
// 每句单独看都通顺，只能交叉比对发现 —— 这类用例照做必然失败。
t('前置条件与执行步骤的数据不一致能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const synth = [
    { id: 'A1', precondition: 'clawUid=CU1001 已绑定', input: 'clawUid=CU1001', steps: '1.调用 /x 传 clawUid=CU1001' },
    { id: 'A2', precondition: 'clawUid=CU6001 已绑定', input: 'clawUid=CU5003', steps: '1.调用 /x 传 clawUid=CU5003' },
    { id: 'A3', precondition: '已登录', input: 'a="x"', steps: '1.调用 /x' },
  ];
  const r = gate.checkCaseDataConsistency(synth);
  const ids = r.violations.map((v) => v.id);
  assert.deepStrictEqual(ids, ['A2'], `误报/漏报：${ids.join(',')}`);
  assert.ok(/clawuid/.test(r.violations[0].detail), '未指出冲突字段');
  assert.strictEqual(r.overLimit, true, '不一致却未触发');
});

t('三处一致时不误判（多数据集用例也要放行）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const ok = [
    { id: 'B1', precondition: 'clawUid=CU1001/CU1002 已绑定', input: 'clawUid=CU1001', steps: '传 clawUid=CU1001' },
    { id: 'B2', precondition: '无需特定数据', input: 'flag=true', steps: '调用 /x' },
  ];
  const r = gate.checkCaseDataConsistency(ok);
  assert.strictEqual(r.violations.length, 0, `误判：${r.violations.map((v) => v.detail).join(';')}`);
});

t('数据一致性已纳入门禁 pass', () => {
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(/dataConsistencyPass/.test(gate), '未接入 pass');
  assert.ok(/endpointCodePass\s*\n?\s*&& dataConsistencyPass/.test(gate), 'pass 判定缺一致性项');
});


// 实测任务 db8bf86b 审核判：
//   「TC-059/TC-060 断言 /custody/validate 返回 data.authType/platformType/uuid，
//     而需求该接口响应仅 mobile/uid/skillId/bindStatus/bindTime」
// 这是编造接口契约，执行时该字段根本不存在，断言必然失败。
t('从需求提取接口声明的响应字段', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  const map = ctxLocal.extractEndpointResponseFields([
    '| FR-013 | 凭证校验 | /custody/validate：以 creditToken 校验，返回 mobile、uid、skillId、bindStatus、bindTime |',
    '| FR-004 | 授权页信息 | /custody/getAuthUrlInfo：返回 authUrlInfo；auth 模式下额外返回 maskPhone 掩码 |',
  ].join('\n'));
  assert.deepStrictEqual((map['/custody/validate'] || []).sort(),
    ['bindStatus', 'bindTime', 'mobile', 'skillId', 'uid'], `validate 出参取错：${JSON.stringify(map['/custody/validate'])}`);
  assert.ok((map['/custody/getAuthUrlInfo'] || []).includes('maskPhone'), 'maskPhone 未提取（单个字段写法）');
});

t('断言需求未定义的响应字段能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const ctx = { endpointResponseFields: { '/custody/validate': ['mobile', 'uid', 'skillId', 'bindStatus', 'bindTime'] } };
  const cases = [
    { id: 'R1', steps: '调用 /custody/validate', expected: 'data.mobile 非空且 data.uid 非空' },
    { id: 'R2', steps: '调用 /custody/validate', expected: 'data.authType=1 且 data.platformType="139"' },
    { id: 'R3', steps: '调用 /custody/validate', expected: 'resultcode=103000 且 data.desc="成功"' },
  ];
  const r = gate.checkResponseFieldContract(cases, ctx);
  assert.deepStrictEqual(r.violations.map((v) => v.id), ['R2'], `误报/漏报：${r.violations.map((v) => v.id).join(',')}`);
});

t('无出参清单时不判（信息不足不猜）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkResponseFieldContract(
    [{ id: 'X', steps: '调用 /x', expected: 'data.anything 非空' }], {});
  assert.strictEqual(r.overLimit, false, '没有出参清单却判违规');
  assert.ok(r.skipped, '未标记跳过原因');
});

t('响应字段契约已纳入门禁 pass', () => {
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(/responseFieldPass/.test(gate), '未接入 pass');
  assert.ok(/dataConsistencyPass && responseFieldPass/.test(gate), 'pass 判定缺响应字段项');
});


// 实测任务 db8bf86b 审核判：
//   「写『17 位当前毫秒时间戳（如 1740460800000）』实为 13 位，
//     与自定的 17 位 yyyyMMddHHmmssSSS 基线矛盾」
// 用例自己声明格式、自己给的样例却不符，属自相矛盾。
t('声明 N 位时间戳却用 13 位毫秒能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const cases = [
    { id: 'G1', input: 'timestamp=20261201102030123', steps: '传 17 位时间戳=20261201102030123', expected: '成功' },
    { id: 'G2', input: 'timestamp=1740460800000', steps: '取 17 位当前毫秒时间戳（如 1740460800000）', expected: '成功' },
  ];
  const r = gate.checkDeclaredFormatSelfConsistency(cases);
  assert.deepStrictEqual(r.violations.map((v) => v.id), ['G2'], `误报/漏报：${r.violations.map((v) => v.id).join(',')}`);
});

t('sign 声明 MD5 但样例不是 32 位能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkDeclaredFormatSelfConsistency([
    { id: 'F1', input: 'sign=abc123', steps: 'sign 为 MD5（32 位）', expected: '签名正确' },
    { id: 'F2', input: `sign=${'a'.repeat(32)}`, steps: 'sign 为 MD5（32 位）', expected: '签名正确' },
  ]);
  assert.deepStrictEqual(r.violations.map((v) => v.id), ['F1'], `误报/漏报：${r.violations.map((v) => v.id).join(',')}`);
});

t('不误伤「密钥前 16 位」这类非样例声明', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkDeclaredFormatSelfConsistency([
    { id: 'K1', input: '手机号 13800138000', steps: 'sign 取 ClientSecret 前 16 位', expected: '签名正确' },
    { id: 'K2', input: 'resultcode=103000', steps: '查 10 位返回码', expected: '成功' },
  ]);
  assert.strictEqual(r.violations.length, 0, `误报：${r.violations.map((v) => v.detail).join(';')}`);
});

t('格式自洽已纳入门禁 pass', () => {
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(/formatSelfPass/.test(gate), '未接入 pass');
  assert.ok(/responseFieldPass && formatSelfPass/.test(gate), 'pass 判定缺格式自洽项');
});


// 实测任务 db8bf86b 审核判：
//   「preAuth 同一成功场景两套预期：TC-001 组期望 103001，TC-088 期望 103000」
// 单条看都合理，整份看矛盾 —— 同一场景两套期望，必然有一套误报缺陷。
t('同一接口正常层出现两套成功码能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const cases = [
    { id: 'C1', layer: '正常', steps: '调用 /custody/preAuth', expected: 'resultcode=103001' },
    { id: 'C2', layer: '正常', steps: '调用 /custody/preAuth', expected: 'resultcode=103000' },
    { id: 'C3', layer: '正常', steps: '调用 /custody/preAuth', expected: 'resultcode 不等于 103000' },  // 否定写法不参与
    { id: 'C4', layer: '正常', steps: '调用 /custody/smsSend', expected: 'resultcode=103000' },        // 不同接口
  ];
  const r = gate.checkCodeConsistencyPerEndpoint(cases);
  assert.strictEqual(r.violations.length, 1, `违规数不对：${r.violations.length}`);
  assert.ok(/preAuth/.test(r.violations[0].detail), '未定位到 preAuth');
  assert.ok(/103001/.test(r.violations[0].detail) && /103000/.test(r.violations[0].detail), '未列出两套码');
});

t('异常层多码不误判（不同失败原因本就不同码）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const cases = [
    { id: 'E1', layer: '异常', steps: '调用 /custody/preAuth', expected: 'resultcode=130030' },
    { id: 'E2', layer: '异常', steps: '调用 /custody/preAuth', expected: 'resultcode=103101' },
    { id: 'E3', layer: '异常', steps: '调用 /custody/preAuth', expected: 'resultcode=105121' },
  ];
  const r = gate.checkCodeConsistencyPerEndpoint(cases);
  assert.strictEqual(r.violations.length, 0, `异常层被误判：${r.violations.map((v) => v.detail).join(';')}`);
});

t('成功码一致性已纳入门禁 pass', () => {
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(/codeConsistencyPass/.test(gate), '未接入 pass');
  assert.ok(/formatSelfPass && codeConsistencyPass/.test(gate), 'pass 判定缺码值一致性项');
});


// 实测任务 42c09835 的 blocker：
//   「因果图/判定表用例仅给 C1~C8、E1~E7 符号，无字段映射与取值，
//     输入列不构成报文，无法执行」
// 模型传的 causes/effects 只有 id 没有 name，渲染出来就是纯符号。
t('因果图/判定表只有符号时跳过（不产出不可执行用例）', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'string' } },
      causes: [{ id: 'C1' }, { id: 'C2' }],
      effects: [{ id: 'E1' }],
      rules: [{ id: 'R1', conditions: { C1: true, C2: true }, actions: { E1: true } }],
      successCode: { code: '103000', field: 'resultcode' },
    },
  });
  assert.strictEqual(out.cases.filter((c) => c.method === 'causeEffect').length, 0, '纯符号仍生成因果图用例');
  assert.strictEqual(out.cases.filter((c) => c.method === 'decisionTable').length, 0, '纯符号仍生成判定表用例');
  const m3 = (out.methods || []).find((m) => m.methodKey === 'M3');
  assert.ok(m3 && m3.skipped, '未标记跳过');
  assert.ok(/只有编号没有字段名/.test(String(m3.reason)), `跳过原因不明确：${m3 && m3.reason}`);
});

t('有业务名称时正常生成且落到字段上', () => {
  const dm = require(path.join(SKILL, 'design-methods.js'));
  const out = dm.executeDesignMethods({
    input: {
      inputSpec: { a: { type: 'string' } },
      causes: [{ id: 'C1', name: 'clawUid 非空' }, { id: 'C2', name: 'sign 正确' }],
      effects: [{ id: 'E1', name: '成功' }],
      rules: [{ id: 'R1', conditions: { C1: true, C2: true }, actions: { E1: true } }],
      successCode: { code: '103000', field: 'resultcode' },
    },
  });
  const ce = out.cases.filter((c) => c.method === 'causeEffect');
  assert.ok(ce.length > 0, '有名称却一条都没生成');
  assert.ok(/clawUid 非空/.test(ce[0].input), `未落到字段名：${ce[0].input}`);
});

// 实测任务 42c09835：「统计称总计150条(TC108+DC42)，实际278条」
t('带分项括号的统计也要校正', () => {
  const src = fs.readFileSync(path.join(BACKEND, 'server.js'), 'utf8');
  const s0 = src.indexOf('function reconcileDeclaredTotal(');
  const e0 = src.indexOf('function buildApiTestCasesMarkdown(', s0);
  const fn = new Function(`${src.slice(s0, e0)}\nreturn reconcileDeclaredTotal;`)();
  const r1 = fn('- 总计150条(TC108+DC42)', 278);
  assert.ok(/278/.test(r1.text), `带分项未校正：${r1.text}`);
  assert.ok(!/108/.test(r1.text), `旧分项残留：${r1.text}`);
  const r2 = fn('- 返回码 14 个', 278);
  assert.ok(/14/.test(r2.text), '误改业务计数');
});


// 实测任务 7c520ec3 审核判的三类真实缺陷，都属「确定性可判但当时漏了」。

t('输入数据与执行步骤不一致能被判出（原来只比前置 vs 步骤）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const a64 = 'a'.repeat(64);
  const cases = [
    { id: 'TC-006', precondition: '系统已部署', input: `clawUid="${a64}"`, steps: `传 clawUid="${'b'.repeat(64)}"` },
    { id: 'TC-009', precondition: '系统已部署', input: `描述="${'邮'.repeat(8)}"`, steps: `传描述="${'s'.repeat(8)}"` },
    { id: 'OK-1', precondition: 'clawUid=CU1001 已绑定', input: 'clawUid=CU1001', steps: '传 clawUid=CU1001' },
  ];
  const r = gate.checkCaseDataConsistency(cases);
  const ids = r.violations.map((v) => v.id).sort();
  assert.deepStrictEqual(ids, ['TC-006', 'TC-009'], `误报/漏报：${ids.join(',')}`);
  assert.ok(!ids.includes('OK-1'), '三处一致的用例被误判');
});

t('纯字母/中文的长串取值也参与比对（原来只认含数字的）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkCaseDataConsistency([
    { id: 'L1', input: `clawUid="${'x'.repeat(20)}"`, steps: `传 clawUid="${'y'.repeat(20)}"` },
  ]);
  assert.strictEqual(r.violations.length, 1, '纯字母长度串没被比对');
});

// 「clawUid maxLength(64) 与 maxLength+1(65) 输入完全相同，边界未真正构造」
t('边界档位给出同一输入能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const a64 = 'a'.repeat(64);
  const r = gate.checkBoundaryInputsDistinct([
    { id: 'DC-041', name: '边界值-clawUid-maxLength(64字符)', input: `clawUid="${a64}"` },
    { id: 'DC-042', name: '边界值-clawUid-maxLength+1(65字符)', input: `clawUid="${a64}"` },
  ]);
  assert.strictEqual(r.violations.length, 1, '同值边界未判出');
  assert.ok(/maxLength/.test(r.violations[0].detail), '未指出具体档位');
});

t('交替分支按长优先（maxLength+1 不能被截成 maxLength）', () => {
  // 这条是上面那个检查曾静默空转的根因：交替顺序错了 → 两档归一档 → groups=0
  const gate = fs.readFileSync(path.join(BACKEND, 'lib', 'case-quality-gate.js'), 'utf8');
  const m = gate.match(/const TIER = '((?:[^']|\\.)*)'/);
  assert.ok(m, '找不到 TIER 定义');
  const tier = m[1];
  assert.ok(tier.indexOf('maxLength\\+1') < tier.indexOf('|maxLength|'),
    `交替顺序错误：${tier.slice(0, 80)}`);
});

t('不同档位真给不同值时放行', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkBoundaryInputsDistinct([
    { id: 'OK-1', name: '边界值-sign-maxLength(32字符)', input: `sign="${'x'.repeat(32)}"` },
    { id: 'OK-2', name: '边界值-sign-maxLength+1(33字符)', input: `sign="${'x'.repeat(33)}"` },
  ]);
  assert.strictEqual(r.violations.length, 0, `误判：${r.violations.map((v) => v.detail).join(';')}`);
});

t('「空值」与「minLength-1」同为空的语义重叠不算缺陷', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkBoundaryInputsDistinct([
    { id: 'E1', name: '边界值-clawUid-minLength-1(0字符)', input: 'clawUid=""' },
    { id: 'E2', name: '边界值-clawUid-空值', input: 'clawUid=""' },
  ]);
  assert.strictEqual(r.violations.length, 0, '空值语义重叠被误判');
});

// 「约 40 条字段长度用例统一调用 OPTIONS /custody/getAuthUrlInfo」
t('对 OPTIONS/HEAD 预检断言业务结果能被判出', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkNoPreflightEndpoints([
    { id: 'DC-001', steps: '1.调用 OPTIONS /custody/getAuthUrlInfo 2.核对业务码' },
    { id: 'DC-002', steps: '1.调用 HEAD /custody/unbinding 2.核对' },
    { id: 'OK-1', steps: '1.调用 POST /custody/preAuth 2.核对' },
  ]);
  assert.deepStrictEqual(r.violations.map((v) => v.id).sort(), ['DC-001', 'DC-002'], '预检接口未判出');
});

t('接口提取不再收 OPTIONS/HEAD', () => {
  const ctxLocal = require(path.join(SKILL, 'requirement-context.js'));
  const eps = ctxLocal.extractEndpoints('OPTIONS /custody/getAuthUrlInfo\nPOST /custody/preAuth');
  const methods = eps.map((e) => e.method);
  assert.ok(!methods.includes('OPTIONS'), `OPTIONS 仍被当接口：${methods.join(',')}`);
  assert.ok(methods.includes('POST'), '正常方法被误删');
});

// 口令边界用例的样例是字母数字混合：`"Abc12345678901234567"(20 位)`
// 实际就是 20 个字符（3 字母 + 17 位数字）。只截数字段会算成 17 位，
// 把一条完全正确的边界用例判成「声明 20 位实为 17 位」（2026-12-10 自测 D）。
t('引号内的字母数字样例按整串算长度（口令边界）', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkDeclaredFormatSelfConsistency([
    { id: 'B1', input: 'password="Abc12345"(8 位) 与 "Abc12345678901234567"(20 位)', steps: '密码填 20 位值', expected: '长度校验通过' },
    { id: 'B2', input: 'password="Abc1234"(7 位) 与 "Abc123456789012345678"(21 位)', steps: '密码填 21 位值', expected: '提示长度错误' },
  ]);
  assert.deepStrictEqual(r.violations.map((v) => v.id), [], `误报：${r.violations.map((v) => v.detail).join(';')}`);
});

t('引号内整串位数确实不符时仍要判', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkDeclaredFormatSelfConsistency([
    { id: 'B3', input: 'password="Abcdefghij123456789"(20 位)', steps: '密码填 20 位值', expected: '长度校验通过' },
  ]);
  assert.deepStrictEqual(r.violations.map((v) => v.id), ['B3'], '漏判');
});

t('算法名后面的（N 位）不当成样例值', () => {
  const gate = require(path.join(BACKEND, 'lib', 'case-quality-gate.js'));
  const r = gate.checkDeclaredFormatSelfConsistency([
    { id: 'A1', input: 'hash=SHA256', steps: '采用 SHA256（64 位）摘要', expected: '成功' },
    { id: 'A2', input: `sign=${'a'.repeat(32)}`, steps: 'sign 为 MD5（32 位）', expected: '成功' },
  ]);
  assert.deepStrictEqual(r.violations.map((v) => v.id), [], `误报：${r.violations.map((v) => v.detail).join(';')}`);
});

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
