/**
 * 审核员超时 + 未经审核的交付物必须显式标注（2026-12-04）
 *
 * 实测任务 ba013b7e（19 万字交付物）：
 *   · 三个审核员全部触发 `Stream idle timeout (1317714ms, 阈值 300000ms)`
 *     —— 静默 22 分钟，被 5 分钟的空闲看门狗掐断
 *   · 输出为空，parseOk=false，score=0
 *   · decideReviewVerdict 判定 inconclusive，**passed=true**
 *   · 任务显示为「已交付」，用户完全不知道这份东西没经过审核
 *
 * 两处修复：
 *   ① 审核员进「重活智能体」名单（流式静默预算 5 分钟 → 20 分钟）
 *   ② inconclusive 保留放行（审核挂了不该由交付物承担后果），
 *      但新增 reviewed=false 并明确写「未经质量审核，请人工复核」
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
const VIEW = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'TasksView.vue'), 'utf8');
const { decideReviewVerdict } = await import(path.resolve(ROOT, 'backend', 'lib', 'review-verdict.js'));

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 审核员超时 / 未经审核标注 单元测试 ===');

t('三个审核员都在流式静默重活名单里', () => {
  const idx = SERVER.indexOf('const STREAM_IDLE_HEAVY_AGENTS = new Set([');
  assert.ok(idx > 0, '找不到 STREAM_IDLE_HEAVY_AGENTS');
  const block = SERVER.slice(idx, idx + 500);
  for (const r of ['ai-quality-reviewer-1', 'ai-quality-reviewer-2', 'ai-quality-reviewer-3']) {
    assert.ok(block.includes(r), `${r} 不在流式静默重活名单里`);
  }
});

t('三个审核员也在单次调用超时重活名单里', () => {
  const idx = SERVER.indexOf('const HEAVY_AGENTS = new Set([');
  assert.ok(idx > 0, '找不到 HEAVY_AGENTS');
  const block = SERVER.slice(idx, idx + 500);
  for (const r of ['ai-quality-reviewer-1', 'ai-quality-reviewer-2', 'ai-quality-reviewer-3']) {
    assert.ok(block.includes(r), `${r} 不在调用超时重活名单里`);
  }
});

t('审核全挂时 verdict=inconclusive 且 reviewed=false', () => {
  const r = decideReviewVerdict([
    { score: 0, error: '审核输出无法解析' },
    { score: 0, error: '审核输出无法解析' },
    { score: 0, error: '审核输出无法解析' },
  ]);
  assert.strictEqual(r.verdict, 'inconclusive');
  assert.strictEqual(r.reviewed, false, '全挂时没有标 reviewed=false');
  // 仍放行（审核挂了不该由交付物承担）
  assert.strictEqual(r.passed, true, '不该因为审核挂了就判不合格');
  // 但措辞必须说清「未经审核」
  assert.ok(/未经质量审核|未经审核/.test(r.reason), `措辞没说明未经审核：${r.reason}`);
  assert.ok(/人工复核/.test(r.reason), '没提示人工复核');
});

t('部分审核成功时不标 reviewed=false', () => {
  const r = decideReviewVerdict([
    { score: 82 }, { score: 84 }, { score: 0, error: '解析失败' },
  ]);
  assert.strictEqual(r.verdict, 'passed');
  assert.notStrictEqual(r.reviewed, false, '部分成功却标了未经审核');
});

t('前端把 inconclusive 显示为「未经审核」而非「未定论」', () => {
  assert.ok(/未经审核（审核服务异常/.test(VIEW), '详情页文案没改');
  assert.ok(/未经审核/.test(VIEW), '列表页短标签没改');
  assert.ok(!/审核未定论（已放行）/.test(VIEW), '旧文案仍在');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
