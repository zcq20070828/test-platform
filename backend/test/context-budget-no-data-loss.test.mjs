/**
 * 全链路「可能超长」清单的处置方式（2026-12-01）
 *
 * 用户明确要求：
 *   「不要只改历史上出现过超长截断的地方，要根据可能超出的清单来改」
 *   「实在超出长度的可以使用切片技术吧。我的需求是不因超长影响生成质量」
 *
 * 本文件按「信息类型」锁死每一类输入在超长时的处置方式，
 * 而不是只盯日志里出现过的那几处。
 *
 * 处置原则（按优先级）：
 *   ① 装得下 → 全文
 *   ② 略超   → 结构化压缩（表格/标题/列表全量保留，只压说明性段落）
 *   ③ 远超   → 结构性切片，分片完整给出，显式告知「这是第 i/n 片」
 *   ④ 确实装不下 → 显式标注「共 N 字符，此处只给 X」，禁止静默砍尾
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
const READER = require(path.join(ROOT, 'backend', 'lib', 'document-reader.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 全链路超长处置 单元测试 ===');

console.log('\n-- 压缩/切片能力本身 --');

t('compactToBudget 保留全部表格行（硬约束不丢）', () => {
  const table = '| 需求编号 | 返回码 |\n|---|---|\n'
    + Array.from({ length: 60 }, (_, i) => `| FR-${String(i + 1).padStart(3, '0')} | 103${String(i).padStart(3, '0')} |`).join('\n');
  const bg = ('背景介绍与流程描述，这段没有硬性约束。它讲了业务的来龙去脉。').repeat(600);
  const doc = `# 需求\n\n${bg}\n\n${table}`;
  const r = READER.compactToBudget(doc, { maxTokens: 8000 });
  assert.strictEqual((r.text.match(/103\d{3}/g) || []).length, 60, '表格行丢失');
  assert.ok(r.text.length < doc.length, '没有发生压缩');
});

t('chunkByStructure 切片后覆盖全文（无内容丢失）', () => {
  const table = '| 需求编号 | 返回码 |\n|---|---|\n'
    + Array.from({ length: 40 }, (_, i) => `| FR-${String(i + 1).padStart(3, '0')} | 103${String(i).padStart(3, '0')} |`).join('\n');
  const secs = Array.from({ length: 40 }, (_, i) => `## 环节 ${i + 1}\n\n第 ${i + 1} 环节必须校验 timestamp 的 17 位格式。`).join('\n\n');
  const doc = `# 需求\n\n${table}\n\n${secs}`;
  const c = READER.chunkByStructure(doc, { maxTokens: 500 });
  const joined = c.chunks.map((x) => x.text).join('');
  assert.strictEqual((joined.match(/103\d{3}/g) || []).length, 40, '表格行在切片中丢失');
  // 切片有 overlap（相邻片重叠若干 token），所以计数会 >= 原数，不能要求精确相等
  assert.ok((joined.match(/必须校验/g) || []).length >= 40, '环节内容在切片中丢失');
  assert.ok(c.chunks.length > 1, '未真正切片');
});

console.log('\n-- A 类：模型输入 --');

t('A1 附件注入：超长走切片，不硬砍', () => {
  assert.ok(/chunkByStructure\(markdown, \{ maxTokens: Math\.floor\(perFileBudget \* 0\.85\) \}\)/.test(SERVER),
    '附件超长未走切片');
  assert.ok(/请通读全部分片后再作答/.test(SERVER), '未告知模型要看完全部分片');
  assert.ok(/第 \$\{i \+ 1\}\/\$\{chunks\.chunks\.length\} 片/.test(SERVER), '分片未标序号');
});

t('A2 附件略超：走结构化压缩而非丢弃', () => {
  assert.ok(/compactToBudget\(markdown, \{ maxTokens: perFileBudget \}\)/.test(SERVER), '略超未用压缩');
});

t('A3 历史对话单条不腰斩长指令', () => {
  const m = SERVER.match(/ASK_HISTORY_MSG_CHARS\)\s*\|\|\s*(\d+)/);
  assert.ok(m && Number(m[1]) >= 4000, `历史单条上限过小：${m && m[1]}`);
  assert.ok(/该条共 \$\{raw\.length\} 字，中间省略/.test(SERVER), '超长历史未标注');
});

t('A4 上一份需求给足（不低于 20000 且结构化压缩）', () => {
  assert.ok(/prevRequirement\.length > 20000/.test(SERVER), '上一需求上限仍是旧的 8000');
  assert.ok(/compactToBudget\(prevRequirement/.test(SERVER), '上一需求未用压缩');
});

t('A5 上一版交付物注入用压缩（保住用例行）', () => {
  assert.ok(/compactToBudget\(prevFull/.test(SERVER), '改稿注入未用压缩');
});

t('A6 定向修复的原始需求上下文足够（不低于 12000）', () => {
  assert.ok(/truncateForReview\(taskInput, 12000\)/.test(SERVER), '修复上下文仍只给 4000');
});

t('A7 审核员拿到的原始需求足够（不低于 60000）', () => {
  const m = SERVER.match(/REVIEW_ORIGINAL_CHARS\)\s*>\s*0[\s\S]{0,80}?:\s*(\d+)/);
  assert.ok(m && Number(m[1]) >= 60000, `审核原文预算过小：${m && m[1]}`);
});

t('A8 规划器输入足够（不低于 30000）', () => {
  assert.ok(/slice\(0, 30000\) \}\);/.test(SERVER), '规划器输入仍是 8000');
});

console.log('\n-- B 类：工具返回与证据 --');

t('B1 工具结果硬截断阈值不低于 20000', () => {
  const m = SERVER.match(/const TOOL_RESULT_CAP = (\d+)/);
  assert.ok(m && Number(m[1]) >= 20000, `TOOL_RESULT_CAP 过小：${m && m[1]}`);
});

t('B2 工具结果优先精确瘦身（剔除 pairwise/冗余字段）', () => {
  assert.ok(/slimToolResultPayload/.test(SERVER), '缺少精确瘦身');
});

t('B3 证据注入超长时显式告知（不静默截断）', () => {
  assert.ok(/EVIDENCE_PROMPT_CHARS/.test(SERVER), '证据上限不可配');
  assert.ok(/证据 JSON 共 \$\{rawEvidence\.length\} 字符/.test(SERVER), '未告知证据被截');
});

t('B4 证据值单字段截断带 truncated 标记', () => {
  assert.ok(/\[truncated \$\{value\.length\}\]/.test(SERVER), '证据字段截断未标注');
});

console.log('\n-- C 类：上下文窗口 --');

t('C1 上下文裁剪分四阶段且优先压缩', () => {
  assert.ok(/\[CtxBudget\] 工具结果瘦身/.test(SERVER), '缺少瘦身阶段');
  assert.ok(/需求超过硬上限/.test(SERVER), '需求硬上限未告警');
});

console.log('\n-- D 类：交付物写入与展示 --');

t('D1 文件预览接口支持分页读取并返回真实总长', () => {
  assert.ok(/PREVIEW_CHAR_LIMIT/.test(SERVER), '预览上限未抽常量');
  assert.ok(/nextOffset: content\.length > offset \+ PREVIEW_CHAR_LIMIT/.test(SERVER), '未提供分页');
  assert.ok(/totalChars: content\.length/.test(SERVER), '未返回真实总长');
});

t('D2 评测读取交付物时优先读磁盘全文', () => {
  assert.ok(/EVAL_ARTIFACT_CHARS/.test(SERVER), '评测内容上限不可配');
  assert.ok(/const buf = await fs\.readFile\(fp\)/.test(SERVER), '未优先读磁盘全文');
  assert.ok(/compactToBudget\(content/.test(SERVER), '评测内容超长未用压缩');
});

console.log('\n-- 通用约束 --');

t('E1 所有「截断」都必须能被察觉（标记/返回值）', () => {
  // 抽查：这几处历史上是静默截断，现在都带显式标记
  const spots = [
    [/该条共 \$\{raw\.length\} 字，中间省略/, '历史对话'],
    [/以下省略；请只修改你能看到的部分/, '改稿注入'],
    [/证据 JSON 共 \$\{rawEvidence\.length\} 字符/, '证据注入'],
    [/已压缩保留|已保留 \$\{out\.length\} 句/, '段落压缩'],
    [/文末省略 \$\{tail\} 段|文末省略 \d+ 个段落/, '文档压缩'],
  ];
  for (const [re, label] of spots) {
    assert.ok(re.test(SERVER) || re.test(require('node:fs').readFileSync(path.join(ROOT, 'backend', 'lib', 'document-reader.js'), 'utf8')),
      `${label} 的截断没有显式标记`);
  }
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
