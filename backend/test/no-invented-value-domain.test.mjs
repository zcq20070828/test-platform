/**
 * 生成端不能给字段编造取值域，也不能用通用模板替换真实码体系（2026-12-02）
 *
 * 用户实测两个用例生成任务都被一票否决（`c0bf9eff` / `1927c5d8`）。
 * 三个审核员的理由高度一致，指向两个确定性缺陷：
 *
 *   ① 「45 条接口用例套用 code=0/401/403/INVALID_PARAM/派奖扣减 模板，
 *      与需求 resultcode 体系（103000/103001/103101/130082）完全冲突」
 *   ② 「authType 被编造为 0~100 数值域，需求仅 0/1/2」
 *
 * 两条都出在**平台自己的确定性生成器**上（不是模型自由发挥）：
 *
 *   ① buildApiTestCaseRows 的码值来自 reqCtx（requirements context）。
 *      但 reqCtx 只在 9dem_executor 成功返回后才有值；工具经常不跑或跑挂
 *      （日志实测：`9dem_executor 参数解析失败：参数不是合法 JSON`），
 *      于是 reqCtx=null，整批接口用例退回旧硬编码模板。
 *
 *   ② buildInputSpecFromTask 解析 `字段: 类型` 时，给 number 补了
 *      `min:0,max:100`。需求里 `authType=0/1/2` 是枚举语义，但被当成
 *      有界数值域 → fieldBounds 认可这对边界 → 生成 authType=50/99/100。
 *      （fieldBounds 侧的「默认 0~100」早在 12-01 已删，但 spec 层的默认值还在，
 *      等于从上游又把默认值灌了回去。）
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const SERVER = read('backend', 'server.js');
const INVOKER = read('qclaw-skills', '9dem-executor', 'backend', '9dem-invoker.js');
const DESIGN = read('qclaw-skills', '9dem-executor', 'backend', 'design-methods.js');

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

console.log('=== 生成端不编造取值域 / 不用通用模板 单元测试 ===');

// ---- ① authType 不能被默认成 0~100 ----

t('buildInputSpecFromTask 不再给 number 补 min:0/max:100', () => {
  const idx = INVOKER.indexOf('const lines = (task');
  assert.ok(idx > 0, '找不到字段解析段');
  const block = INVOKER.slice(idx, idx + 1200);
  assert.ok(!/min:\s*0\s*,\s*max:\s*100/.test(block),
    '仍在给 number 字段补 0~100 默认域');
  assert.ok(!/maxLength:\s*255/.test(block), '仍在给 string 字段补 255 默认长度');
  assert.ok(!/values:\s*\['value1'/.test(block), '仍在给 enum 字段补假枚举值');
  assert.ok(/spec\[name\] = \{ type \}/.test(block), '应只记录类型、不留默认取值域');
});

t('authType 无显式范围时不生成 50/99/100 这类编造值（端到端）', async () => {
  const mod = await import(
    path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js')
  );
  // 注意签名：字段规格要放在 input.inputSpec（不是顶层 inputSpec）
  const out = mod.executeDesignMethods({ input: { inputSpec: { authType: { type: 'number' } } } });
  const cases = out?.cases || [];
  // 只禁「凭空的数值域取值」；null/注入载荷/重复提交这类异常用例是合理的
  const bad = cases.filter((c) => /authType\s*=\s*(50|99|100|\d{2,})/.test(JSON.stringify(c)));
  assert.strictEqual(bad.length, 0,
    `仍生成了 ${bad.length} 条 authType 编造值用例：${JSON.stringify(bad.slice(0, 2).map((c) => c.name))}`);
});

t('给了显式范围时才生成边界用例（不能为了修 bug 把正常能力砍掉）', async () => {
  const mod = await import(
    path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js')
  );
  const out = mod.executeDesignMethods({
    input: { inputSpec: { score: { type: 'number', min: 0, max: 100 } } },
  });
  const cases = out?.cases || [];
  assert.ok(cases.length > 0, '显式给了 min/max 却不生成用例，能力被砍掉了');
  const text = JSON.stringify(cases);
  assert.ok(/score/.test(text), '用例没落在 score 字段上');
  // 有界时才该出现越界用例（-1 / 101）
  assert.ok(/101|-1/.test(text), '显式给了 0~100 却没生成越界边界用例');
});

t('接口用例生成不再硬编码 code=0/401/403 模板', () => {
  const idx = SERVER.indexOf('function buildApiTestCaseRows');
  assert.ok(idx > 0, '找不到 buildApiTestCaseRows');
  const end = SERVER.indexOf('/**', idx + 100);
  const body = SERVER.slice(idx, end > idx ? end : idx + 6000);
  // 只允许出现在注释里，不允许出现在模板字符串
  const codeLines = body.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'));
  const joined = codeLines.join('\n');
  assert.ok(!/code=0/.test(joined), '模板里仍有 code=0');
  assert.ok(!/401 或 403/.test(joined), '模板里仍有 401 或 403');
  assert.ok(!/unauthorized/.test(joined), '模板里仍有 unauthorized');
  assert.ok(!/INVALID_PARAM/.test(joined), '模板里仍有 INVALID_PARAM');
});

t('需求上下文缺失时自行提取，不让「工具是否成功」决定码体系', () => {
  // toolRequirementContext 只在 9dem 成功后赋值；工具常不跑或参数解析失败
  const idx = SERVER.indexOf('const extra = buildApiTestCasesMarkdown(apis, text');
  assert.ok(idx > 0, '找不到接口用例补齐调用点');
  const before = SERVER.slice(Math.max(0, idx - 2600), idx);
  assert.ok(/if \(!apiReqCtx\)/.test(before), '没有「上下文缺失就自提」的分支');
  assert.ok(/deriveRequirementContext/.test(before), '没有调用上下文提取');
  assert.ok(/buildApiTestCasesMarkdown\(apis, text, apiReqCtx\)/.test(SERVER),
    '调用点没用统一后的 apiReqCtx');
});

t('有上下文时接口用例落在需求真码上（端到端）', async () => {
  // 用真实需求片段驱动，验证成功码来自原文而非模板
  const mod = await import(
    path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'requirement-context.js')
  );
  const api = mod.default || mod;
  // 成功码提取要求正文里有语义线索（成功/返回等），且原文长度要够
  const src = '托管系统接口文档。'.repeat(6)
    + '接口 /custody/preAuth，请求头携带 clientId、timestamp、sign 签名。'
    + '调用成功后返回 resultcode=103000。签名错误返回 103101。clientId 不存在返回 103119。';
  const ctx = api.deriveRequirementContext(src);
  assert.ok(ctx && ctx.hasAny, '上下文提取失败');
  assert.strictEqual(String(ctx.successCode?.code), '103000',
    `成功码提取错误：${JSON.stringify(ctx.successCode)}`);
});

// ---- 修复循环该走外科式还是全文重写 ----

t('行级问题（步骤/断言/占位）优先走外科式，不拖去全文重写', () => {
  // 实测任务 070f465b：164 条里 82 条是行级问题（占位步骤 39 + 步骤不可执行 43），
  // 但模板残留也命中 hasFabricationIssue → 只跑了全文重写，
  // 两次都因缩水 29%/25% 被拒 → 三轮检查可用率卡在 44.5% 一分没动。
  assert.ok(/const SURGICAL_REASONS = new Set\(\[/.test(SERVER), '没有行级问题归类');
  for (const r of ['weakAssertion', 'badSteps', 'placeholderSteps', 'placeholderPrecondition']) {
    assert.ok(SERVER.includes("'" + r + "'"), 'SURGICAL_REASONS 漏了 ' + r);
  }
  assert.ok(/const hasSurgicalTargets = surgicalTargets\.length > 0/.test(SERVER),
    '没有统计可外科修复的目标数');
  // 模板残留只有在「没有行级目标」时才单独触发全文重写
  assert.ok(/templateResiduePass === false && !hasSurgicalTargets/.test(SERVER),
    '模板残留仍会无条件触发全文重写，把行级问题一起拖走');
});

t('提示词禁止模板占位步骤（否则模型一直这么写）', () => {
  assert.ok(/「执行步骤」必须写具体的操作对象与数据/.test(SERVER), '提示词没要求步骤具体化');
  assert.ok(/按输入数据构造条件/.test(SERVER) && /禁止/.test(SERVER),
    '提示词没点名禁止「按输入数据构造条件」这类占位');
  assert.ok(/前置条件.*同样不能写.*系统已部署/s.test(SERVER), '没约束前置条件');
});

// ---- DC 基线的关联需求列必须承接真实编号 ----

t('DC 用例的「关联需求」列承接原文真实编号，不自造', () => {
  // 实测 19138c11：108 条 DC 用例的该列全填「有效等价类 xxx」，没有一条 FR 编号，
  // 审核判 traceability major「历史问题未修复」。
  assert.ok(/function buildRequirementIndex/.test(SERVER), '没有需求编号索引');
  assert.ok(/function resolveRequirementTrace/.test(SERVER), '没有编号映射函数');
  assert.ok(SERVER.includes('buildRequirementIndex(reqCtx && reqCtx.sourceText'),
    '没从原文建索引');
  assert.ok(/const trace = resolveRequirementTrace\(\{ \.\.\.c, input, steps, expected \}, requirementIndex\)/.test(SERVER),
    'DC 行没走编号映射（需用补强后的 input/steps/expected 做映射）');
  // 宁可留空也不能自造编号
  assert.ok(/宁可留空，也不自造编号/.test(SERVER), '没有「不自造编号」的约束说明');
});

t('字段名到需求编号要有中英对照（rank → 排行/排名/名次）', () => {
  assert.ok(SERVER.includes('const FIELD_CN_HINTS = ['), '没有中英对照表');
  assert.ok(SERVER.includes("['排行', true]"), 'rank 没有映射到「排行」');
  // 专指词 vs 泛词：泛词必须命中两个以上，避免 tokenConsumed 误配到「下月登录领Token」
  assert.ok(SERVER.includes('strongHit'), '没有专指/泛词区分');
});

console.log('');
await runAll();
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
