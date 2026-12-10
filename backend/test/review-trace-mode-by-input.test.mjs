/**
 * 审核口径按输入类型分流：产品需求不审「关联需求」（2026-12-03）
 *
 * 用户原话：「直接由产品需求生成用例这种场景审核的时候就不要审核关联需求，
 *          这关联需求是由测试需求分析报告生成测试用例时用的」
 *
 * 问题：DELIVERABLE_FOCUS['test-case-generator'] 里写死
 *   「缺失项要指出具体需求编号」「编造的需求编号」
 * 但原始产品需求正文里**没有** FR-001 这样的编号体系。
 * 要求它引用编号 = 逼模型自造编号；而自造编号又会被判「编造」—— 左右都是错。
 * 实测审核因此反复判 traceability major（如「DC 系列 99 条关联需求全部未映射」）。
 *
 * 修法：按「原文里有没有编号体系」分流注入审核口径。
 *   · 有（测试需求/需求分析报告）→ 必须引用真实编号，填设计方法标记算缺陷
 *   · 无（原始产品需求）→ 明示「不要审这一列」，覆盖完整性按功能点名称指认
 * 判据与门禁 checkTraceability 保持一致（原文出现 ≥2 个编号）。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const GATE = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 审核口径按输入类型分流 单元测试 ===');

t('按原文编号数量判定是否有编号体系（与门禁同口径）', () => {
  assert.ok(/const srcReqIds = new Set\(/.test(SERVER), '没有统计原文编号');
  assert.ok(/const inputHasIdSystem = srcReqIds\.size >= 2/.test(SERVER),
    '判据不是「≥2 个编号」（应与 checkTraceability 一致）');
  // 门禁侧同口径
  assert.ok(/if \(srcIds\.size < 2\) return \{ \.\.\.empty, skipped: 'source-has-no-requirement-ids' \}/.test(GATE),
    '门禁侧的跳过判据不是 <2');
});

t('原始产品需求：整列不审（不是「放宽」，是禁止）', () => {
  // 2026-12-10 用户再次明确要求「直接就不要审跟原始需求编号的对应」。
  // 上一版只做到「不扣分 + 最多按 minor 提一句」，生产仍产出
  // [major/traceability]「与本文自建 FR-001~FR-015 体系脱节」。
  assert.ok(/本次不审「关联需求」列 —— 硬性约束/.test(SERVER), '没有「不审此列」的硬性指令');
  assert.ok(/不要审核、不要提及、不要扣分/.test(SERVER), '没有三不许的明确表述');
  assert.ok(/这一列\*\*不得\*\*进入 issues/.test(SERVER), '没禁止该列进入 issues');
  assert.ok(/traceability（可回溯性）维度本次不适用/.test(SERVER), '没把 traceability 维度置为不适用');
  assert.ok(/自证循环/.test(SERVER), '没说明为什么（自建编号当基准是自证循环）');
  assert.ok(/用功能点名称或原文小节标题/.test(SERVER), '没给出替代的指认方式');
  // 旧口径的「最多按 minor 提一句」必须删掉 —— 它留了口子
  assert.ok(!/最多按\*\*格式建议\*\*（minor）提一句/.test(SERVER),
    '仍保留「按 minor 提一句」的口子，审核会继续报 traceability minor');
});

t('确定性兜底：审核仍报追溯类问题时机械剔除', () => {
  // 提示词约束对模型不一定生效，必须有机械兜底
  assert.ok(/原始需求路径：确定性剔除/.test(SERVER), '没有确定性剔除逻辑');
  assert.ok(/filteredIssues = filteredIssues\.flatMap/.test(SERVER), '没有按 issue 过滤');
  assert.ok(/if \(cat === 'traceability' \|\| dim === 'traceability'\) return \[\]/.test(SERVER),
    '没按 category/dimension 剔除');
  assert.ok(/TRACE_TEXT_RE/.test(SERVER), '没按描述文本识别');
  // 一条 issue 里混着真实问题时要保留其余部分（生产实例：format issue 里顺带提关联需求）
  assert.ok(/一条 issue 里既有真实问题、又顺带提了关联需求的/.test(SERVER),
    '没有分句处理，整条剔除会丢真实问题');
});

t('测试需求：仍要求引用真实编号', () => {
  assert.ok(/本次输入\*\*含需求编号体系\*\*/.test(SERVER), '没有「含编号体系」分支');
  assert.ok(/用例的「关联需求」列\*\*必须\*\*引用这些真实编号/.test(SERVER),
    '没要求引用真实编号');
  assert.ok(/判 traceability 缺陷/.test(SERVER), '没说明缺陷判法');
});

t('只对用例生成注入，不影响其它智能体的审核口径', () => {
  assert.ok(/reviewContext\.agentId === 'test-case-generator'/.test(SERVER),
    'traceAuditSection 没有限定 agentId');
});

t('跨环节一致性检查也按输入类型调整', () => {
  assert.ok(/本次输入无编号体系，核对\*\*规则\/数值\/接口\*\*即可，不要因为缺少需求编号而扣分/.test(SERVER),
    '跨环节检查没做分流');
});

t('审核重点不再硬性要求「指出具体需求编号」', () => {
  // 改为「功能点名称或章节」
  assert.ok(/缺失项要指出\*\*具体功能点名称或章节\*\*/.test(SERVER),
    '用例生成的审核重点仍要求需求编号');
  // 编造项描述不再点名「编造的需求编号」
  const focusStart = SERVER.indexOf("'test-case-generator': `1. 每条用例的预期结果是否可判定");
  const focusEnd = SERVER.indexOf('`', focusStart + 20);
  const focus = SERVER.slice(focusStart, focusEnd);
  assert.ok(!/编造的需求编号/.test(focus),
    '审核重点里仍在提「编造的需求编号」，在无编号体系输入下会误判');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
