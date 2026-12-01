/**
 * 自带素材的任务不得被「上一份任务」污染（2026-12-01）
 *
 * 实测事故：
 *   1) 上传《托管系统技术方案》做需求分析 → 通过
 *   2) 上传《算力大作战》做需求分析 → 交付物通篇分析「托管系统」，
 *      审核判 4 个 blocker「基准错配、分析对象错误、成批编造接口」
 *
 * 日志证据（任务 d63f5a81）：
 *   [RecentContext] 输入含续做指令，注入上一份任务 023e77c1 的需求原文（13940 字）
 *   [ConvHistory] Loaded 8 prior messages for <user>:test-requirement-analyzer
 *   taskInput length: 99385 chars
 *
 * 两条注入路径：
 *   ① enrichInputWithRecentContext —— 重试时 task.input 被拼上内部修复指南，
 *      里面「不要重写整份交付物」命中了改稿词表，被当成用户说「继续」；
 *   ② ConvHistory 键是 user:agent，跨会话共享。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = fs.readFileSync(path.join(here, '..', 'server.js'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (e) { fail += 1; console.log(`  ❌ ${name} :: ${e.message}`); }
}

console.log('=== 上传文档不被上文污染 单元测试 ===');

t('自带上传文档的输入不做「续做」注入', () => {
  const start = SERVER.indexOf('async function enrichInputWithRecentContext(');
  const body = SERVER.slice(start, start + 2600);
  assert.ok(/【用户上传的文档内容】/.test(body), '未按附件标记跳过注入');
  assert.ok(/return null;/.test(body), '跳过分支没有直接返回');
});

t('内部修复指南不被当成用户续做指令', () => {
  const start = SERVER.indexOf('async function enrichInputWithRecentContext(');
  const body = SERVER.slice(start, start + 2600);
  assert.ok(/本轮需要修正的问题|修改范围约束/.test(body),
    '未识别内部修复指南标记（「不要重写整份交付物」会误命中改稿词表）');
});

t('自带上传文档的输入不加载跨会话历史', () => {
  assert.ok(/inputIsSelfContained/.test(SERVER), '没有自带素材判定');
  assert.ok(/histKey = userId && !inputIsSelfContained/.test(SERVER),
    'ConvHistory 仍按 user:agent 无条件加载');
});

t('无附件的新需求仍保留续做与历史能力（不回归）', () => {
  const start = SERVER.indexOf('async function enrichInputWithRecentContext(');
  const body = SERVER.slice(start, start + 2600);
  // 语义判定与词表必须还在
  assert.ok(/assessSelfContained/.test(body), '删掉了语义判定');
  assert.ok(/REVISE_VERB_RE/.test(body), '删掉了改稿动词表');
  assert.ok(/refersToPrevious/.test(body), '删掉了续做判定');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
