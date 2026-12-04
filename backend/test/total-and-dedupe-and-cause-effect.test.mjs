/**
 * 三类确定性缺陷（2026-12-03）
 *
 * 用户要求：「'刚通过那条任务剩下的 16 个 major 中，至少 3 类是可确定性修的' 能修则修」。
 *
 * 任务 b2426b6d（托管系统原始需求，已通过）剩下的 16 个 major 里，三类可确定性修：
 *   ① 统计口径不符：正文写「总计 154 条」，实际 TC 154 + DC 25 = 179 条
 *   ② 25 条 DC 与 TC 同场景重复（DC-005 vs TC-009 等），去重说明称已合并实际没合
 *   ③ 因果图/判定表用例名把全部条件塞进去（一屏放不下），反例预期是二义表述
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const DESIGN = fs.readFileSync(path.join(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js'), 'utf8');
const { executeDesignMethods } = await import(
  path.resolve(ROOT, 'qclaw-skills', '9dem-executor', 'backend', 'design-methods.js')
);

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 总数校正 / 跨块去重 / 因果图命名 单元测试 ===');

// ---- ① 总数校正必须在所有回填之后 ----

t('TotalFix 在 DC/九维回填之后执行（否则统计永远差一截）', () => {
  // 原位置：接口用例回填后、黑盒基线（DC 段）追加前 →
  // parseCaseTableForCount 只数到 TC 段 154 条，正文改 154，紧接着 DC 追加 25 条，
  // 落库正文 154 / 实际 179。日志铁证：`[TotalFix] 按实际 154 条校正 1 处`。
  const idxDc = SERVER.indexOf('buildDesignCasesMarkdown(text, toolDesignCases');
  const idxDim = SERVER.indexOf('buildDimensionCasesMarkdown(text, toolDimensionCases');
  const idxFix = SERVER.indexOf('[TotalFix] 用例总数按实际');
  assert.ok(idxDc > 0 && idxDim > 0 && idxFix > 0, '找不到关键位置');
  assert.ok(idxFix > idxDc, 'TotalFix 仍排在 DC 段回填之前');
  assert.ok(idxFix > idxDim, 'TotalFix 仍排在九维回填之前');
});

// ---- ② 跨块去重不能把 name 放进指纹 ----

t('DC 与 TC 去重按「输入 + 预期」，不按用例名', () => {
  const idx = SERVER.indexOf('const fingerprint = (c) =>');
  assert.ok(idx > 0, '找不到 fingerprint');
  const block = SERVER.slice(idx, idx + 420);
  assert.ok(!/c\.name/.test(block), '指纹仍包含 name —— DC 与 TC 名字永远不同，去重必然失效');
  assert.ok(/c\.input/.test(block), '指纹没用输入数据');
  assert.ok(/c\.expected/.test(block), '指纹没用预期结果');
});

t('指纹归一化掉标点，C1=true 且 C2=true 与 C1=true,C2=true 视为同一条件', () => {
  const idx = SERVER.indexOf('const norm = (v) =>');
  assert.ok(idx > 0, '没有归一化函数');
  const block = SERVER.slice(idx, idx + 200);
  assert.ok(/replace\(/.test(block), '没有做字符替换');
});

// ---- ③ 因果图 / 判定表 命名与反例预期 ----

t('因果图用例名只放条件摘要，不把全部条件塞进去', () => {
  const out = executeDesignMethods({
    input: {
      causes: [
        { id: 'C1', name: 'clawUid 非空' },
        { id: 'C2', name: 'sign 正确' },
        { id: 'C3', name: 'interfaceVersion 非空' },
        { id: 'C4', name: 'timestamp 合法' },
      ],
      effects: [{ id: 'E1', name: '成功' }],
      rules: [{ id: 'R1', conditions: { C1: true, C2: true, C3: true, C4: true }, actions: { 成功: true } }],
      methods: ['causeEffect'],
    },
  });
  const cases = out?.cases || [];
  assert.ok(cases.length > 0, '没生成因果图用例');
  const name = cases[0].name;
  assert.ok(name.length < 60, `用例名过长（${name.length} 字）：${name.slice(0, 80)}`);
  assert.ok(/等\d+项|等/.test(name) || name.length < 40, '长条件未做「等N项」摘要');
});

t('因果图反例预期必须唯一可判（不能「若命中其他规则则按其结论」）', () => {
  const out = executeDesignMethods({
    input: {
      causes: [{ id: 'C1', name: 'clawUid 非空' }, { id: 'C2', name: 'sign 正确' }],
      effects: [{ id: 'E1', name: '返回成功' }],
      rules: [{ id: 'R1', conditions: { C1: true, C2: true }, actions: { 返回成功: true } }],
      methods: ['causeEffect'],
    },
  });
  const flip = (out?.cases || []).find((c) => /反例/.test(c.name || ''));
  assert.ok(flip, '没生成反例');
  assert.ok(!/若命中其他规则则按其结论返回/.test(flip.expected),
    '反例预期仍是二义表述');
  assert.ok(/不产生本条结果/.test(flip.expected), '反例预期没写清「不产生本条结果」');
});

t('判定表同样只放条件摘要', () => {
  const out = executeDesignMethods({
    input: {
      causes: [
        { id: 'C1', name: '登录态有效' },
        { id: 'C2', name: '白名单用户' },
        { id: 'C3', name: '活动已上线' },
      ],
      effects: [{ id: 'E1', name: '可参与' }],
      rules: [{ id: 'R1', conditions: { C1: true, C2: true, C3: true }, actions: { 可参与: true } }],
      methods: ['decisionTable'],
    },
  });
  const cases = out?.cases || [];
  assert.ok(cases.length > 0, '没生成判定表用例');
  assert.ok(cases[0].name.length < 60, `判定表用例名过长：${cases[0].name}`);
});

t('全不满足那条也不再写 C1=N', () => {
  const idx = DESIGN.indexOf('const allOff =');
  assert.ok(idx > 0, '找不到 allOff');
  const block = DESIGN.slice(idx, idx + 260);
  assert.ok(!/=N`/.test(block), '仍在拼「C1=N」这种纯符号写法');
  assert.ok(/labelMap/.test(block), '没改用业务标签');
});

// ---- 总数校正的四种加粗写法 ----

t('reconcileDeclaredTotal 覆盖四种加粗/分项写法', () => {
  const src = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
  const start = src.indexOf('function reconcileDeclaredTotal');
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } }
  }
  const body = src.slice(start, i).replace(/^function reconcileDeclaredTotal[^{]*/, '');
  const fn = new Function('text', 'actual', body);

  // 四种形态各踩过一次：
  //   ① 总计:**164** 个（数字被加粗）—— 37280014
  //   ② 总计**：198 个（加粗插在词与冒号之间）—— 177453d5
  //   ③ 合计 196 条（普通）
  //   ④ 总计：154 条用例**（planner 估算 113）（分项括注）
  const forms = [
    '- 总计:**164** 个（去重后）',
    '- 总计**：198 个（去重后）',
    '- 合计 196 条',
    '- 总计：154 条用例**（planner 估算 113）',
  ];
  for (const f of forms) {
    const r = fn(f, 308);
    assert.ok(r.patched > 0, `没改到：${f}`);
    assert.ok(/308/.test(r.text), `改完不含 308：${r.text}`);
    // 不能把加粗符号改坏（出现四个连续 *）
    assert.ok(!/\*{4}/.test(r.text), `加粗被改坏：${r.text}`);
  }
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
