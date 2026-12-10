/**
 * 换用户登录后不得看到上一个用户的历史输出（2026-12-10）
 *
 * 用户反馈：dev 环境换成 qiaoqiao 登录后，dashboard 还能看到 admin 的历史输出；
 * 用的是同一台电脑的同一个浏览器。
 *
 * 实测定位（dev，admin → qiaoqiao）：
 *   · 后端隔离是对的：qiaoqiao 调 /api/tasks 返回 0 条、/api/sessions 返回空、
 *     访问 admin 的会话与任务详情都 403；
 *   · 所以串台来自前端缓存。logout() 只清了
 *     token/user/authSource/refreshToken/wf_messages_store/activeSessionId，
 *     漏了各执行器存的「上一个用的任务/工作流 ID」：
 *       current_workflow_id / script_executor_current_task
 *       / perf_executor_current_wf / domain_executor_current_wf_*
 *       / compat_executor_current_task* / selectedAgentId
 *     这些 key 没有用户归属，换人登录后组件挂载时读到旧 ID，
 *     就拿它去恢复上个用户的面板内容。
 *
 * 修法：用户级 key 统一加 `<userId>:` 前缀（utils/userScopedStorage），
 * 登出时按前缀批量清理 —— 即使某条登出路径漏了，也读不到别人的数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const FE = path.join(ROOT, 'frontend', 'src');
const read = (p) => fs.readFileSync(path.join(FE, p), 'utf8');

const STORAGE_UTIL = read('utils/userScopedStorage.ts');
const MAIN = read('stores/main.ts');
const WORKFLOW = read('stores/workflow.ts');
const SCRIPT_EX = read('components/TestScriptExecutor.vue');
const PERF_EX = read('components/PerfTestExecutor.vue');
const COMPAT_EX = read('components/CompatTestExecutor.vue');
const DOMAIN_EX = read('components/DomainTestExecutor.vue');

test('存在按用户隔离的存储工具，key 带 <userId>: 前缀', () => {
  assert.match(STORAGE_UTIL, /const PREFIX = 'u:'/, '没有用户前缀');
  assert.match(STORAGE_UTIL, /export function scopedKey/, '没有 scopedKey');
  assert.match(STORAGE_UTIL, /return `\$\{PREFIX\}\$\{uid\}:\$\{key\}`/, 'key 没拼上 userId');
  // 未登录时返回空串，调用方据此跳过读写（避免写成全局共享 key）
  assert.match(STORAGE_UTIL, /if \(!uid\) return ''/, '未登录时没有短路');
});

test('登出按前缀批量清理（动态后缀的执行器 key 也能清到）', () => {
  assert.match(STORAGE_UTIL, /export function cleanupUserStorage/, '没有清理函数');
  assert.match(STORAGE_UTIL, /k\.startsWith\(prefix\)/, '不是按前缀匹配');
  // 必须先取 userId 再清理：清理流程会删掉 localStorage.user
  const cleanupBody = STORAGE_UTIL.slice(STORAGE_UTIL.indexOf('export function cleanupUserStorage'));
  assert.match(cleanupBody, /const uid = currentUserId\(\)/, '清理函数没取当前 userId');
  assert.match(cleanupBody, /if \(!uid\) return 0/, '取不到 userId 时没有安全退出');
});

test('登出流程真的调用了清理', () => {
  assert.match(MAIN, /import \{ cleanupUserStorage \}/, 'main.ts 没引入清理函数');
  assert.match(MAIN, /const removed = cleanupUserStorage\(\)/, 'resetUserState 里没调用 cleanupUserStorage');
  assert.match(MAIN, /localStorage\.removeItem\('selectedAgentId'\)/, 'selectedAgentId 没清');
});

test('四个执行器不再直接用 localStorage 存任务/工作流 ID', () => {
  const files = [
    ['TestScriptExecutor', SCRIPT_EX, 'TASK_HISTORY_KEY'],
    ['PerfTestExecutor', PERF_EX, 'PERF_WF_HISTORY_KEY'],
    ['CompatTestExecutor', COMPAT_EX, 'TASK_HISTORY_KEY.value'],
    ['DomainTestExecutor', DOMAIN_EX, 'WF_HISTORY_KEY'],
  ];
  for (const [name, src, key] of files) {
    assert.doesNotMatch(
      src,
      new RegExp(`localStorage\\.(getItem|setItem)\\(${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      `${name} 仍在直接用 localStorage 读写 ${key}`,
    );
    assert.match(src, /scoped(Get|Set)/, `${name} 没有改用 scopedGet/scopedSet`);
  }
});

test('workflow store 的 currentWorkflowId 也按用户隔离', () => {
  assert.doesNotMatch(WORKFLOW, /localStorage\.(getItem|setItem)\(WF_ID_STORAGE_KEY/,
    'workflow store 仍直接用 localStorage');
  assert.match(WORKFLOW, /scopedGet\(WF_ID_STORAGE_KEY\)/, '读取没走 scopedGet');
  assert.match(WORKFLOW, /scopedSet\(WF_ID_STORAGE_KEY/, '写入没走 scopedSet');
  assert.match(WORKFLOW, /scopedRemove\(WF_ID_STORAGE_KEY\)/, '清除没走 scopedRemove');
});

test('清理发生在 setUser(null) 之前（否则读不到 userId）', () => {
  const resetIdx = MAIN.indexOf('async function resetUserState');
  const cleanupIdx = MAIN.indexOf('cleanupUserStorage()');
  assert.ok(resetIdx > 0 && cleanupIdx > resetIdx, 'cleanupUserStorage 不在 resetUserState 内');
  // resetUserState 内部先清缓存，再重置 store
  const logoutIdx = MAIN.indexOf('async function logout');
  assert.ok(logoutIdx > 0, '找不到 logout');
  const logoutBody = MAIN.slice(logoutIdx, logoutIdx + 600);
  assert.match(logoutBody, /await resetUserState\(\)/, 'logout 没调 resetUserState');
});
