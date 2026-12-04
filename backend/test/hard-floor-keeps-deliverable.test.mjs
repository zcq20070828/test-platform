/**
 * 低于硬底线也要交付（2026-12-04）
 *
 * 实测任务 e8f4ce12（用例生成，输入=需求分析报告）：
 *   可用率 33.0%（58/176），低于硬底线 50% → 原逻辑 `return { success:false }`
 *   → **连物化都不做**，用户一个文件都拿不到，result 只有 297 字的失败占位。
 *
 * 而同期另 6 个同样低于硬底线的任务（e93daa40 42.5%、deaa1865 35.8%、
 * 752cbf09 36.9%、e9bc7115 5.6%、93a03475 4.4%、1927c5d8 28.4%）
 * **都保留了 3 个 artifacts** —— 两条路径行为不一致。
 *
 * 判断：33% 可用也意味着 58 条能用的用例，比"什么都没有"强得多：
 *   · 用户能挑着用；
 *   · 能看到门禁指出了什么问题（placeholderAccount 75 条等）；
 *   · 能在原任务对话里要求定向修改。
 * 「避免把半成品当成品」这个意图应靠**明确标注**实现，不是靠丢弃。
 *
 * 近期 15 个用例任务的可用率分布：中位数 83%，但 5 个低于 50%（1/3）。
 * 所以这不是偶发，是真实存在的质量区间。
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

console.log('=== 低于硬底线仍交付 单元测试 ===');

/** 取门禁分支附近的代码 */
function gateBranch() {
  const start = SERVER.indexOf('if (!gateReport.pass) {');
  assert.ok(start > 0, '找不到门禁未达标分支');
  const end = SERVER.indexOf('已标注后交付', start);
  return SERVER.slice(start, end > start ? end + 400 : start + 4000);
}

t('低于硬底线不再 return success:false（会丢掉全部交付物）', () => {
  const block = gateBranch();
  // 允许出现 belowHardFloor 判断，但不允许作为 return 的守卫
  assert.ok(!/低于硬底线 \$\{CASE_QUALITY_HARD_FLOOR\}，拒绝交付[\s\S]{0,200}return \{\s*success: false/.test(block),
    '仍然在硬底线处直接 return success:false');
  assert.ok(/belowHardFloor/.test(block), '没有 belowHardFloor 标记');
});

t('低于硬底线时加「严重质量警告」横幅，而不是普通提示', () => {
  const block = gateBranch();
  assert.ok(/严重质量警告：本交付物未达最低可用标准/.test(block), '没有强警告横幅');
  assert.ok(/仅供人工筛选参考/.test(block), '没说明用法（仅供人工筛选）');
  assert.ok(/不建议直接入库/.test(block), '没有「不建议直接入库」的明确表态');
});

t('高于硬底线但仍未达标时，仍是原来的普通提示', () => {
  const block = gateBranch();
  assert.ok(/\*\*质量提示\*\*/.test(block), '普通提示横幅丢了');
});

t('日志要能区分两种情况（低于/高于硬底线）', () => {
  const block = gateBranch();
  assert.ok(/低于硬底线，已强标注后交付/.test(block), '缺低于硬底线的日志');
  assert.ok(/未达标但高于硬底线，已标注后交付/.test(block), '缺高于硬底线的日志');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
