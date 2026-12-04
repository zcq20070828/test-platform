/**
 * 门禁能抓到的，提示词必须提前告诉模型（2026-12-03）
 *
 * 原则：每加一项确定性门禁检测，都要同步在生成提示词里写清「怎么做才不违规」。
 * 否则门禁只是事后扣分，模型不知道该改什么，可用率永远上不去。
 *
 * 本轮门禁新增了 6 类检测，提示词同步补了 6 组约束：
 *   ① placeholderPrecondition（「已准备合法基线数据」）
 *   ② placeholderInput / signFormat（占位串、非十六进制 sign）
 *   ③ sameInput（同输入相反预期）
 *   ④ assertionKind（接口用例用 UI 断言）
 *   ⑤ coverageIntegrity（覆盖表编号不存在/接口不符）
 *   ⑥ plaintextCredentials（明文密钥）
 *
 * 审核侧的「本阶段审核重点」也同步从 6 条扩到 11 条 —— 门禁与审核口径必须一致。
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

/** 取 test-case-generator 的系统提示词段 */
function caseGenPrompt() {
  const start = SERVER.indexOf("'test-case-generator': `你是测试中台AI智能体");
  assert.ok(start > 0, '找不到用例生成提示词');
  const end = SERVER.indexOf("'ai-app-tester':", start);
  return SERVER.slice(start, end > start ? end : start + 40000);
}

/** 取审核员对用例生成的「本阶段审核重点」 */
function reviewerFocus() {
  const start = SERVER.indexOf("'test-case-generator': `1. 每条用例的预期结果是否可判定");
  assert.ok(start > 0, '找不到审核重点');
  const end = SERVER.indexOf("'test-data-generator':", start);
  return SERVER.slice(start, end > start ? end : start + 3000);
}

console.log('=== 提示词覆盖门禁检测 单元测试 ===');

t('① 前置条件禁止「已准备合法基线数据」', () => {
  const p = caseGenPrompt();
  assert.ok(/「前置条件」列必须给出具体标识/.test(p), '没有前置条件的具体化要求');
  assert.ok(/已准备合法基线数据/.test(p), '没点名禁止这句具体写法');
  assert.ok(/至少出现\*\*一个可直接使用的标识\*\*/.test(p) || /可直接使用的标识/.test(p),
    '没说明「要有什么」');
});

t('② 输入数据禁止占位串，sign 必须按需求格式', () => {
  const p = caseGenPrompt();
  assert.ok(/输入数据列禁止占位串/.test(p), '没有占位串禁令');
  assert.ok(/32 位十六进制/.test(p), '没说明 Md5 的形态');
  assert.ok(/abcdefghijklmnopqrstuvwxyz/.test(p), '没点名字母表顺序串这种占位');
});

t('③ 同一输入只能有一个结论', () => {
  const p = caseGenPrompt();
  assert.ok(/同一条输入只能有一个结论/.test(p), '没有同输入一致性要求');
  assert.ok(/前置条件必须写得不同/.test(p), '没说「需要不同结论时怎么办」');
});

t('④ 测接口的用例不能写 UI 语义', () => {
  const p = caseGenPrompt();
  assert.ok(/测接口的用例，预期不要写 UI 语义/.test(p), '没有接口/UI 断言分离要求');
  assert.ok(/页面加载返回 200 且关键元素可见/.test(p), '没给出反面例子');
});

t('⑤ 覆盖分析表要真实可信', () => {
  const p = caseGenPrompt();
  assert.ok(/覆盖分析表的用例号必须真实存在/.test(p), '没有覆盖表完整性要求');
  assert.ok(/步骤里\*\*必须真的出现该接口\*\*/.test(p), '没说接口必须吻合');
});

t('⑥ 密钥材料必须打码', () => {
  const p = caseGenPrompt();
  assert.ok(/密钥材料必须打码/.test(p), '没有密钥打码要求');
  assert.ok(/ClientSecret/.test(p), '没点名 ClientSecret');
});

t('审核重点同步扩到 11 条，且覆盖门禁新增的检测项', () => {
  const f = reviewerFocus();
  for (const kw of ['前置条件', '同一输入', 'UI 断言', '覆盖分析表', '密钥材料']) {
    assert.ok(f.includes(kw), `审核重点缺「${kw}」`);
  }
  // 编号连续到 11
  assert.ok(/^11\./m.test(f), '审核重点没扩到 11 条');
});

t('提示词里的门禁术语与实际 reason 名对应', () => {
  const p = caseGenPrompt();
  // 让模型知道这些词会被判（便于它自查）。
  // 注意：提示词是模板字符串，markdown 反引号会截断它，所以只写裸词。
  for (const reason of ['placeholderPrecondition', 'placeholderInput', 'signFormat', 'assertionKind']) {
    assert.ok(p.includes(reason), `提示词没提到门禁 reason「${reason}」`);
  }
});

t('用例生成提示词段内没有未转义的 markdown 反引号（会截断模板字符串）', () => {
  // 2026-12-03 踩过两次：在模板字符串里写 `xxx` 直接 SyntaxError，
  // 而 node -c 能过、只有真实 import 才报错。这条断言把防线前移。
  const head = "'test-case-generator': `";
  const start = SERVER.indexOf(head + '你是测试中台AI智能体');
  assert.ok(start > 0);
  const bodyStart = start + head.length;
  // 段落结束于「专注生成高质量用例」后的那个反引号（不是 'ai-app-tester': 之前）
  const marker = '专注生成高质量用例`';
  const endIdx = SERVER.indexOf(marker, bodyStart);
  assert.ok(endIdx > bodyStart, '找不到提示词段结尾');
  const body = SERVER.slice(bodyStart, endIdx);
  // 段落内不应出现未转义的反引号
  const unescaped = [...body.matchAll(/(^|[^\\])`/g)];
  assert.strictEqual(unescaped.length, 0,
    `提示词段内有 ${unescaped.length} 处未转义反引号，会截断模板字符串`);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
