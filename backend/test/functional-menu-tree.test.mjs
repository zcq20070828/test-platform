/**
 * 功能测试入口改左侧树形菜单（2026-12-17）
 *
 * 背景：原先各功能都藏在「分步测试」工作区的「智能体」下拉框里
 * （选项还带内部 agentId），发现性差、无法深链、刷新难回到原功能。
 *
 * 用户要求：
 *   1. 改成左侧树形菜单作为不同功能入口；
 *   2. 功能测试菜单下目前只放出「测试需求分析」「测试用例生成」「UI/E2E测试」，其余屏蔽掉。
 *
 * 锁住：
 *   A. 统一入口清单只含两个开放功能，菜单/路由/工作区标题同源；
 *   B. 路由改为 /functional/:agentId，守卫拦截未开放功能；
 *   C. 工作区移除智能体下拉框，改为只读功能头部，且路由参数驱动当前功能；
 *   D. 运行中任务与切换功能互斥、对话模式切换功能时退出。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..', '..');
const APP = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'App.vue'), 'utf8');
const ROUTER = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'router', 'index.ts'), 'utf8');
const DASH = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'views', 'DashboardView.vue'), 'utf8');
const ENTRIES = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'utils', 'functionalEntries.ts'), 'utf8');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass += 1; console.log('  ✅ ' + name); }
  catch (e) { fail += 1; console.log('  ❌ ' + name + ' :: ' + e.message); }
}

console.log('=== 功能测试树形菜单入口 ===');

t('★ 只开放三个功能：测试需求分析、测试用例生成、UI/E2E测试', () => {
  // 提取 entries 数组中的 agentId，确认仅三个且顺序/名称符合要求
  const ids = [...ENTRIES.matchAll(/agentId:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(ids, ['test-requirement-analyzer', 'test-case-generator', 'ui-e2e-executor'],
    `开放入口应为 [test-requirement-analyzer, test-case-generator, ui-e2e-executor]，实际 ${ids.join(', ')}`);
  assert.ok(/title:\s*'测试需求分析'/.test(ENTRIES), '缺「测试需求分析」标题');
  assert.ok(/title:\s*'测试用例生成'/.test(ENTRIES), '缺「测试用例生成」标题');
  assert.ok(/title:\s*'UI\/E2E测试'/.test(ENTRIES), '缺「UI/E2E测试」标题（菜单名不带「含本机运行」）');
  assert.ok(!/title:\s*'UI\/E2E测试（/.test(ENTRIES), 'UI/E2E测试菜单名不要带括号说明');
});

t('左侧「功能测试」菜单由统一配置生成（不再写死分步测试）', () => {
  assert.ok(/import .*FUNCTIONAL_ENTRIES.*functionalPathOf.*from '@\/utils\/functionalEntries'/.test(APP),
    'App.vue 没引用统一的功能入口配置');
  assert.ok(/children:\s*FUNCTIONAL_ENTRIES\.map/.test(APP), '功能测试子菜单不是从配置生成');
  assert.ok(/functionalPathOf\(entry\.agentId\)/.test(APP), '子菜单路径没走 /functional/:agentId');
  assert.ok(!/title: '分步测试'/.test(APP), '旧「分步测试」菜单项还在');
});

t('★ 路由：/functional/:agentId + / 按上次使用/默认开放功能重定向', () => {
  assert.ok(/path: '\/functional\/:agentId'/.test(ROUTER), '缺 /functional/:agentId 路由');
  assert.ok(/name: 'FunctionalTest'/.test(ROUTER), '缺 FunctionalTest 命名路由');
  const idx = ROUTER.indexOf("path: '/'");
  const block = ROUTER.slice(idx, idx + 420);
  assert.ok(/redirect:/.test(block), '/ 没有改为重定向');
  assert.ok(/functionalPathOf\(resolveDefaultFunctionalAgent\(\)\)/.test(block),
    '/ 没有重定向到开放/上次使用的功能');
  assert.ok(/query:\s*to\.query/.test(block), '/ 重定向丢了 query（「用作输入」seed 会丢）');
});

t('★ 路由守卫白名单：未开放的 agent 不能通过 URL 直接进入', () => {
  assert.ok(/to\.name === 'FunctionalTest' && !isFunctionalAgentId\(to\.params\.agentId\)/.test(ROUTER),
    '路由守卫没有校验功能白名单');
  assert.ok(/该功能暂未开放/.test(ROUTER), '拦截未给出提示');
});

t('★ 工作区移除「智能体」下拉框，改为只读当前功能头部', () => {
  assert.ok(!/el-select/.test(DASH), 'DashboardView 里仍有下拉选择器');
  assert.ok(!/class="agent-select"/.test(DASH), '旧 agent-select 仍存在');
  assert.ok(!/availableAgents/.test(DASH), '旧可选智能体列表仍在');
  assert.ok(/function-header/.test(DASH) && /currentFunctionTitle/.test(DASH),
    '缺当前功能头部');
  assert.ok(/functionalEntryOf\(selectedAgentId\.value\)/.test(DASH),
    '当前功能标题没有从统一配置取');
});

t('★ 当前功能由路由 /functional/:agentId 驱动', () => {
  assert.ok(/isFunctionalAgentId\(fromRoute\)/.test(DASH), '初始功能没有从路由参数读取');
  assert.ok(/watch\(\s*\(\) => route\.params\.agentId/.test(DASH), '路由变化没有同步当前功能');
  assert.ok(/resolveDefaultFunctionalAgent\(\)/.test(DASH), '无路由参数时没回退默认开放功能');
});

t('运行中任务时禁止切换功能，避免丢失实时进度', () => {
  assert.ok(/switchingFunction && store\.runningCount > 0/.test(APP),
    '菜单切换没有检查运行中任务');
  assert.ok(/@select="handleMenuSelect"/.test(APP), 'el-menu 仍用 router 模式，无法拦截');
  assert.ok(!/^\s*router\s*$/m.test(APP.slice(APP.indexOf('<el-menu'), APP.indexOf('</el-menu>'))),
    'el-menu 仍带 router 属性，点击会直接跳转');
});

t('切换功能 / 退出对话模式时同步回当前路由的开放功能', () => {
  assert.ok(/if \(chatMode\.value\) \{\s*\n\s*chatMode\.value = null\s*\n\s*store\.clearMessages\(\)/.test(DASH),
    '切换功能时没有退出上个任务的对话模式');
  assert.ok(/selectedAgentId\.value = routeAgent/.test(DASH),
    '退出对话模式没有回到当前菜单功能');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
