/**
 * 用例生成要同时兼容「产品需求」和「测试需求」两种输入（2026-12-01）
 *
 * 用户的诉求：「要同时兼容产品需求、测试需求生成测试用例啊，
 * 现在测试需求生成测试用例得分太低了」。
 *
 * 实测数据（2026-12-01 当天，输入=需求分析报告 docx）：
 *   1ab07e4c major=30 / db8bf86b major=33 / c0bf9eff blocker=4 major=36
 *   / 2edd19c4 major=29 / 42c09835 blocker=2 major=30
 * 而输入=原始产品需求文档的 0abfae03 是 passed_with_notes（major=12）。
 *
 * 根因：enrichInputWithUpstreamRequirement 开头有一段「已经是需求分析报告 →
 * 不要重复注入」的提前返回。它的本意只是「别把同一份报告贴两遍」，
 * 但 return null 等于**什么都不说** —— 模型拿到的只有报告正文，
 * 不知道这是测试需求、不知道 FR-001 是本项目的真实编号。
 * 于是它另起一套编号，门禁判孤儿（traceability）、审核判不可回溯。
 *
 * 同一份报告走「自动注入」路径时是有这些说明的（server.js 里那段
 * 「请以报告里的功能需求清单为准」），所以两条路径效果天差地别。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

function baselineFnBody() {
  const start = SERVER.indexOf('function requirementReportBaselineNote');
  assert.ok(start > 0, '找不到 requirementReportBaselineNote');
  const next = SERVER.indexOf('\n}\n', start);
  assert.ok(next > start, '找不到函数结束');
  return SERVER.slice(start, next);
}

function enrichBody() {
  const start = SERVER.indexOf('async function enrichInputWithUpstreamRequirement');
  assert.ok(start > 0, '找不到 enrichInputWithUpstreamRequirement');
  const next = SERVER.indexOf('\nasync function ', start + 10);
  assert.ok(next > start, '找不到函数结束');
  return SERVER.slice(start, next);
}

console.log('=== 用例生成双输入兼容 单元测试 ===');

t('输入已是测试需求时，不能再「什么都不说」地返回 null', () => {
  const body = enrichBody();
  assert.ok(/looksLikeRequirementReport/.test(body), '没有识别「输入是需求分析报告」');
  assert.ok(/return requirementReportBaselineNote\(input\)/.test(body),
    '识别到报告后仍然直接 return null —— 模型拿不到任何基准说明');
});

t('自带 FR 编号体系的需求文档同样要加基准说明', () => {
  const body = enrichBody();
  const idx = body.indexOf('if (ownIds.size >= 2)');
  assert.ok(idx > 0, '找不到 ownIds 判断');
  const after = body.slice(idx, idx + 160);
  assert.ok(/return requirementReportBaselineNote\(input\)/.test(after),
    'ownIds>=2 时仍 return null');
});

t('基准说明必须约束「编号复用」（traceability 失分的直接原因）', () => {
  const body = baselineFnBody();
  assert.ok(/关联需求/.test(body), '没提「关联需求」列');
  assert.ok(/不得另起编号|不得自造/.test(body), '没禁止自造编号');
});

t('基准说明必须要求「验收标准派生断言」（assertion 失分）', () => {
  const body = baselineFnBody();
  assert.ok(/验收标准|可量化判据/.test(body), '没提验收标准');
  assert.ok(/前置/.test(body) && /预期/.test(body), '没给出四段式对应关系');
});

t('基准说明必须要求「推断/待确认 不得写成硬断言」（自相矛盾失分）', () => {
  const body = baselineFnBody();
  assert.ok(/推断|待确认/.test(body), '没提推断/待确认');
  assert.ok(/不得写成硬断言|中性判据/.test(body), '没禁止把待确认写成硬断言');
});

t('基准说明必须要求「报告声明的接口/字段要被覆盖」（coverage 失分）', () => {
  const body = baselineFnBody();
  assert.ok(/接口/.test(body) && /覆盖/.test(body),
    '没要求覆盖报告声明的接口');
  assert.ok(/漏测/.test(body), '没说明未覆盖会被判漏测');
});

t('基准说明必须保留「假设值要加类别级说明」（禁止套用行业默认值）', () => {
  const body = baselineFnBody();
  assert.ok(/类别级说明/.test(body), '没要求类别级说明');
  assert.ok(/假设值/.test(body), '没说明要标注为假设值');
});

t('用户上传报告不能被当成「已注入上游」（会误跳过显式引用任务）', () => {
  const body = enrichBody();
  assert.ok(/source:\s*'user-uploaded'/.test(baselineFnBody()),
    '基准说明没打 user-uploaded 标记');
  // 调用点要按 source 分流，只有真注入才算 upstreamInjected
  const idx = SERVER.indexOf("const upstream = await enrichInputWithUpstreamRequirement");
  assert.ok(idx > 0, '找不到调用点');
  const callBlock = SERVER.slice(idx, idx + 2000);
  assert.ok(/upstream\.source === 'user-uploaded'/.test(callBlock),
    '调用点没有按 source 分流');
  // upstreamInjected=true 只能出现在 else 分支里
  const idxUserUploaded = callBlock.indexOf("upstream.source === 'user-uploaded'");
  const idxInjected = callBlock.indexOf('upstreamInjected = true');
  assert.ok(idxInjected > idxUserUploaded,
    'upstreamInjected=true 出现在 user-uploaded 分支之前，会误跳过后续链路');
});

t('真注入路径的说明还在（不能为了修上传路径把自动注入删了）', () => {
  const body = enrichBody();
  assert.ok(/请以报告里的「功能需求清单」为准/.test(body),
    '自动注入路径的编号约束说明丢了');
});

// ---- 长任务的超时预算 ----

t('用例生成的单次模型调用超时要够长（实测要 20~40 分钟）', () => {
  // 实测 996a4371 / 1f2d3a24 都是 Gateway timeout(900s) 后整条失败，
  // result 只剩 141 字。而超时错误是**不重试**的（AbortError 分支直接抛），
  // 一次掐断就没了 —— 这是「测试需求生成用例得分低」的第二层原因：
  // 输入是需求分析报告时模型要读的更密（验收标准/FR 编号/返回码表），
  // 生成时间超过 900s 就被掐断。
  const idx = SERVER.indexOf('const HEAVY_AGENTS = new Set([');
  assert.ok(idx > 0, '没有按智能体分档的超时预算');
  const block = SERVER.slice(idx, idx + 700);
  assert.ok(/'test-case-generator'/.test(block), '用例生成不在重活名单里');
  assert.ok(/'test-requirement-analyzer'/.test(block), '需求分析不在重活名单里');
  const m = SERVER.match(/defaultTimeoutMs = HEAVY_AGENTS\.has\(agentId\) \? (\d+) : (\d+)/);
  assert.ok(m, '找不到分档赋值');
  const heavy = Number(m[1]);
  const normal = Number(m[2]);
  assert.ok(heavy >= 25 * 60 * 1000, `重活只有 ${heavy / 60000} 分钟，覆盖不了实测 20~40 分钟`);
  // 轻活不能被一起放大：短任务占着长预算会让并发任务排队
  assert.ok(normal === 900000, `轻活超时被改成 ${normal}，应保持 900000`);
});

t('环境变量仍能统一覆盖分档值', () => {
  assert.ok(/process\.env\.AGENT_CALL_TIMEOUT_MS/.test(SERVER),
    'AGENT_CALL_TIMEOUT_MS 覆盖入口丢了');
  const idx = SERVER.indexOf('const defaultTimeoutMs = HEAVY_AGENTS');
  const after = SERVER.slice(idx, idx + 400);
  assert.ok(/process\.env\.AGENT_CALL_TIMEOUT_MS/.test(after),
    '分档后没有保留环境变量覆盖');
});

// ---- 流式空闲看门狗 ----

t('重活的流式空闲阈值不能只有 5 分钟（思考模式会静默十几分钟）', () => {
  // 实测 e78c9f6f：日志 `Stream idle timeout (628578ms)` —— deepseek-flash 的
  // 思考模式在 300+ 条用例这种长任务里连着 10.5 分钟不吐 chunk，
  // 5 分钟的看门狗把它当死连接掐了，任务整条失败、result 只剩 141 字。
  const idx = SERVER.indexOf('const STREAM_IDLE_HEAVY_AGENTS = new Set([');
  assert.ok(idx > 0, '没有按智能体分档的流式空闲阈值');
  const block = SERVER.slice(idx, idx + 700);
  assert.ok(/'test-case-generator'/.test(block), '用例生成不在重活名单里');
  const m = SERVER.match(/streamIdleTimeoutMs[\s\S]{0,200}?STREAM_IDLE_HEAVY_AGENTS\.has\(agentId\) \? (\d+) : (\d+)/);
  assert.ok(m, '找不到空闲阈值分档赋值');
  const heavy = Number(m[1]);
  const normal = Number(m[2]);
  assert.ok(heavy >= 15 * 60 * 1000,
    `重活空闲阈值只有 ${heavy / 60000} 分钟，挡不住实测 10.5 分钟静默`);
  assert.ok(normal === 300000, `轻活空闲阈值应保持 300000，实际 ${normal}`);
  assert.ok(/process\.env\.AGENT_STREAM_IDLE_TIMEOUT_MS/.test(block),
    'AGENT_STREAM_IDLE_TIMEOUT_MS 覆盖入口丢了');
});

t('空闲掐断要能被识别，并且允许一次重试', () => {
  // AbortError 自身分不清「总超时」和「空闲掐断」，需要显式标记传递意图。
  assert.ok(/idleAbortReason/.test(SERVER), '没有记录 abort 意图的变量');
  assert.ok(/abortErr\.idleAbort = true/.test(SERVER), '空闲掐断没有打标记');
  // 只给 1 次：重活单次预算已 20 分钟，4 次重试就是 80 分钟起步
  assert.ok(/idleRetryCount/.test(SERVER), '没有空闲重试计数');
  const m = SERVER.match(/idleAbortReason && idleRetryCount < (\d+)/);
  assert.ok(m, '找不到空闲重试上限判断');
  assert.strictEqual(Number(m[1]), 1, '空闲重试应只给 1 次，避免叠出超长等待');
});


// ---- 大文档不再走注定超时的全文重写 ----

t('大文档跳过全文重写，改走外科式修复', () => {
  // 实测 1c9579dc：402 条用例（15 万字），可用率 73.4%，仅「模板残留」一项
  // 事实性不通过 → 触发全文重写。但那两条路对大文档都是死路：
  //   · 输入被 truncateForReview(text, 60000) 截到 6 万字，模型只看得到 40%；
  //   · 单次超时 300s，输出 15 万字光生成就要十几分钟。
  // 结果两次全文重写都 abort，任务卡了 86 分钟。
  assert.ok(/FULL_REWRITE_MAX_CHARS/.test(SERVER), '没有大文档上限');
  assert.ok(/tooBigForFullRewrite/.test(SERVER), '没有大文档判定');
  assert.ok(/hasFabricationIssue && !tooBigForFullRewrite/.test(SERVER),
    '全文重写分支没有排除大文档');
  assert.ok(/跳过全文重写，改走外科式定向修复/.test(SERVER),
    '跳过时没有明确日志（排查时会以为分支没进）');
  assert.ok(/CASE_QUALITY_FULL_REWRITE_MAX_CHARS/.test(SERVER),
    '缺少环境变量覆盖入口');
});

t('模板残留要进入外科式待修清单（否则修了等于没修）', () => {
  const GATE = fs.readFileSync(path.join(ROOT, 'backend', 'lib', 'case-quality-gate.js'), 'utf8');
  assert.ok(GATE.includes("r.reasons.push('templateResidue')"),
    '残留行没有挂 templateResidue 原因');
  // 已因别的原因不可用的行也要挂 —— 否则提示词不知道这行还混着残留词
  assert.ok(GATE.includes("if (!r.reasons.includes('templateResidue'))"),
    '已不可用的行会漏掉 templateResidue 原因');
  assert.ok(GATE.includes("if (c.reasons.includes('templateResidue')) needs.push('预期结果')"),
    '外科式修复没把残留行接到「预期结果」列');
  // 不能只让模型做同义词替换，否则改完还是编造
  assert.ok(GATE.includes('不要做同义词替换'),
    '残留规则缺「不要同义词替换」约束');
  assert.ok(GATE.includes('按本项目需求重写'), '残留规则没说清该怎么改');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
