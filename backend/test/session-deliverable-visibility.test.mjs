/**
 * 会话内跨智能体环节的交付物必须能在面板里看到（2026-12-01）
 *
 * 实测任务 04dd855d（需求分析，属会话 de1c6b2f）与 c19bc696（需求分析，属会话 75fdf14d）：
 *   · 后端正常：3 个文件已落盘，DB artifacts 3 条，详情/列表接口都带，
 *     三个下载接口全部 200，task_completed 广播里也带 3 个 artifacts
 *   · 面板里一个都看不到
 *
 * 根因有四条，全在前端：
 *   ① task_completed 的「串台」保护只按智能体判断 —— 会话里各环节由
 *      不同智能体执行（需求分析→用例生成），用户面板选中的是其中一个，
 *      同会话其它环节的交付物就被整条丢掉；
 *   ② 轮询兜底上限 240×2.5s=10 分钟，而需求分析+三审+定向修复实测 8~20 分钟，
 *      长任务在拿到 artifacts 前就停止轮询；
 *   ③ 刷新页面后恢复历史（loadRecentTaskResults）同样只按智能体过滤，
 *      而且 limit=5 是「过滤后取 5 条」，同会话其它环节根本进不了候选集；
 *   ④ activeSessionId 只活在内存里，刷新即丢失 —— 没有它就退回按智能体过滤，
 *      ③ 的修复也就不生效。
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

/** 取出 loadRecentTaskResults 的函数体（到下一个顶层 async function 为止） */
function loadRecentBody() {
  const start = STORE.indexOf('async function loadRecentTaskResults');
  assert.ok(start > 0, '找不到 loadRecentTaskResults');
  const next = STORE.indexOf('\n  async function ', start + 10);
  assert.ok(next > start, '找不到函数结束位置');
  return STORE.slice(start, next);
}

console.log('=== 会话交付物可见性 单元测试 ===');

t('串台保护放行「同会话」任务（不再只看智能体）', () => {
  assert.ok(/activeSessionsByAgent/.test(STORE), '没有跟踪当前会话 id');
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

t('createTask 成功后记录会话 id（走持久化入口）', () => {
  assert.ok(/if \(sid\) setActiveSessionId\(sid, actualAgent\)/.test(STORE),
    '创建任务后未通过 setActiveSessionId 记录会话 id');
});

t('会话 id 必须持久化，刷新后还能认会话', () => {
  assert.ok(/ACTIVE_SESSION_KEY/.test(STORE), '没有 localStorage key');
  assert.ok(/localStorage\.getItem\(ACTIVE_SESSION_KEY\)/.test(STORE), '启动时未从 localStorage 恢复');
  assert.ok(/localStorage\.setItem\(ACTIVE_SESSION_KEY/.test(STORE), '写入时未同步到 localStorage');
  // 初始值必须直接由持久化值构造，而不是空串
  assert.ok(/const activeSessionsByAgent = ref<Record<string, string>>\(loadActiveSessions\(\)\)/.test(STORE),
    '会话映射初始值没读持久化，刷新后会话归属会断');
});

t('会话按智能体分开记录（2026-12-16：切智能体不再带出上一个智能体的交付物）', () => {
  // 根因：单个全局 activeSessionId 在切到需求分析后仍指向刚才用例生成的会话，
  // loadRecentTaskResults 的会话优先过滤把用例生成任务恢复进了需求分析面板。
  assert.ok(/const activeSessionsByAgent = ref<Record<string, string>>/.test(STORE),
    '会话 id 仍是全局单值，没按智能体分开');
  assert.ok(/function getActiveSessionId\(agentId\?: string \| null\): string/.test(STORE),
    '缺少按智能体读取会话的 getActiveSessionId');
  assert.ok(/function setActiveSessionId\(sid: string \| null \| undefined, agentId\?: string \| null\)/.test(STORE),
    'setActiveSessionId 没有按智能体写入');
  // 存储 key 也换掉了：旧的单值 activeSessionId 读进来会串台
  assert.ok(/const ACTIVE_SESSION_KEY = 'activeSessionIdByAgent'/.test(STORE),
    '持久化 key 仍是旧的全局单值 activeSessionId');
  // 历史恢复按当前 agentId 取会话，不能读全局
  const body = loadRecentBody();
  assert.ok(/getActiveSessionId\(agentId\)/.test(body), 'loadRecentTaskResults 未按 agentId 取会话');
  assert.ok(!/activeSessionId\.value/.test(body), 'loadRecentTaskResults 还在读全局会话');
});

t('task_completed 的 sameSession 也按当前智能体取会话', () => {
  const start = STORE.indexOf("case 'task_completed'");
  assert.ok(start > 0, '找不到 task_completed 分支');
  const block = STORE.slice(start, start + 5000);
  assert.ok(/getActiveSessionId\(currentAgent\.value\.id\)/.test(block),
    'sameSession 仍读全局会话，会放行别的智能体的任务');
  assert.ok(!/activeSessionId\.value/.test(block), 'task_completed 还在读全局会话');
});

t('刷新后恢复历史：同会话任务不再被智能体过滤丢掉', () => {
  const body = loadRecentBody();
  assert.ok(/if \(activeSid && sid && sid === activeSid\) return true/.test(body),
    '恢复历史的过滤条件里没有「同会话放行」');
  // 智能体判据必须是「会话未命中后」的兜底 return，而不是与会话并列成 or
  assert.ok(/return !agentId \|\| \(t\.agentId \|\| t\.agent\) === agentId/.test(body),
    '智能体判据应作为兜底 return');
});

t('会话 id 缺失时按本智能体最近任务反查兜底', () => {
  const body = loadRecentBody();
  assert.ok(/if \(!activeSid && agentId\)/.test(body),
    '没有「会话 id 缺失」的兜底分支');
  assert.ok(/setActiveSessionId\(activeSid, agentId\)/.test(body),
    '反查到会话后没有按智能体写回');
});

t('limit 截断发生在过滤之后，而不是候选集之前', () => {
  const body = loadRecentBody();
  const idxFilter = body.indexOf('sid === activeSid');
  const idxSlice = body.lastIndexOf('.slice(0, limit)');
  assert.ok(idxFilter > 0 && idxSlice > idxFilter,
    '.slice(0, limit) 必须排在会话过滤之后，否则同会话其它环节进不了候选集');
});

// ---- 用户隔离 / TDZ ----

t('登出清理必须清掉持久化的会话 id（否则 B 登录看到 A 的产物）', () => {
  const start = STORE.indexOf('async function resetUserState');
  assert.ok(start > 0, '找不到 resetUserState');
  const next = STORE.indexOf('\n  async function ', start + 10);
  const body = STORE.slice(start, next > start ? next : start + 4000);
  assert.ok(/setActiveSessionId\(null\)/.test(body),
    'resetUserState 没有清会话映射 —— 用户隔离有洞');
});

t('setActiveSessionId 的依赖必须声明在 resetUserState 之前（TDZ 防线）', () => {
  const idxKey = STORE.indexOf('const ACTIVE_SESSION_KEY');
  const idxRef = STORE.indexOf('const activeSessionsByAgent = ref<Record<string, string>>(');
  const idxReset = STORE.indexOf('async function resetUserState');
  assert.ok(idxKey > 0 && idxRef > 0 && idxReset > 0, '找不到声明');
  // const/ref 不参与函数提升，声明在后而先被调用就是 TDZ：
  // 2026-11-26 那次 TDZ 让每次 invoke 都抛错、600s 超时，全部任务连败。
  assert.ok(idxKey < idxReset, 'ACTIVE_SESSION_KEY 声明在 resetUserState 之后，会 TDZ');
  assert.ok(idxRef < idxReset, 'activeSessionsByAgent 声明在 resetUserState 之后，会 TDZ');
});

// ---- 审核员的原始 JSON 不得冒充用户交付物 ----

/** 取实时链路 reviewer_completed 分支（区别于时间线重放那份，后者带 `{` 且不挂 artifacts） */
function realtimeReviewerBody() {
  const marker = "case 'reviewer_completed':\n";
  const start = STORE.indexOf(marker);
  assert.ok(start > 0, '找不到实时链路的 reviewer_completed 分支');
  const nextCase = STORE.indexOf("case 'task_completed'", start);
  assert.ok(nextCase > start, '找不到分支结束位置');
  return STORE.slice(start, nextCase);
}

t('reviewer_completed 不再把原始 JSON 挂成「审核结果.json」交付物', () => {
  // 实测 f6dedead：每轮 3 个审核员各挂一张「审核结果.json」卡片，
  // 两轮就是 6 张，把真正的 md/docx/xlsx 挤出视野，
  // 用户看到的就是「输出完重试的结果就没动静了」。
  assert.ok(!/name: '审核结果\.json'/.test(STORE),
    'reviewer_completed 仍在把审核 JSON 当交付物卡片');
  const body = realtimeReviewerBody();
  assert.ok(/artifacts: undefined/.test(body),
    'reviewer_completed 应显式不挂 artifacts');
});

t('审核意见仍以自然语言留在正文里（不能为了去卡片把信息也删了）', () => {
  const body = realtimeReviewerBody();
  assert.ok(/summarizeReviewOutput/.test(body),
    'reviewer_completed 丢失了审核意见的自然语言摘要');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
