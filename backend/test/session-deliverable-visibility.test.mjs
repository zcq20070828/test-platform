/**
 * 会话内跨智能体环节的交付物必须能在面板里看到（2026-12-01）
 *
 * 实测任务 04dd855d（需求分析，属会话 de1c6b2f）：
 *   · 后端正常：3 个文件已落盘，task_completed 广播里带 3 个 artifacts
 *   · 面板里一个都看不到
 * 根因两条，都在前端：
 *   ① task_completed 的「串台」保护只按智能体判断 —— 会话里各环节由
 *      不同智能体执行（需求分析→用例生成），用户面板选中的是其中一个，
 *      同会话其它环节的交付物就被整条丢掉；
 *   ② 轮询兜底上限 240×2.5s=10 分钟，而需求分析+三审+定向修复实测 8~20 分钟，
 *      长任务在拿到 artifacts 前就停止轮询。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const STORE = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'stores', 'main.ts'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 会话交付物可见性 单元测试 ===');

t('串台保护放行「同会话」任务（不再只看智能体）', () => {
  assert.ok(/activeSessionId/.test(STORE), '没有跟踪当前会话 id');
  assert.ok(/sameSession/.test(STORE), '没有「同会话」判断');
  assert.ok(/!sameSession && currentAgent\.value/.test(STORE),
    '串台判断仍未以会话为优先');
});

t('跳过实时渲染时仍走轮询兜底', () => {
  const idx = STORE.indexOf('ensureTaskDeliverable(taskData.id');
  assert.ok(idx > 0, '跳过分支没有补交付物');
});

t('轮询兜底时长覆盖真实任务耗时（≥20 分钟）', () => {
  const m = STORE.match(/ensureTaskDeliverable\(taskId: string, agentId: string, maxAttempts = (\d+)\)/);
  assert.ok(m, '找不到 ensureTaskDeliverable 签名');
  const attempts = Number(m[1]);
  assert.ok(attempts * 2.5 >= 20 * 60, `轮询只有 ${(attempts * 2.5 / 60).toFixed(0)} 分钟，覆盖不了长任务`);
});

t('createTask 成功后记录会话 id', () => {
  assert.ok(/if \(sid\) activeSessionId\.value = String\(sid\)/.test(STORE), '创建任务后未记录会话 id');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
