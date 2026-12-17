/**
 * 「功能测试」下的开放功能入口（2026-12-17）
 *
 * 背景：原先各功能通过工作区里的「智能体」下拉框（带内部 agentId）选择，
 * 用户面对的是「选哪个智能体」而不是「我要做哪项测试」，且所有功能都藏在
 * 「分步测试」一个菜单项下，发现性差、无法深链、刷新后难回到原功能。
 *
 * 现在：左侧「功能测试」树形菜单是唯一功能入口，每个入口对应一个 agent，
 * 路由为 /functional/:agentId。当前开放「测试需求分析」「测试用例生成」
 * 「UI/E2E测试」，其余功能从菜单屏蔽（路由守卫也会白名单拦截，不能通过 URL 直接进入）。
 *
 * 后续要放开发功能时，往列表里加一项即可：菜单、路由校验、工作区头部标题同源。
 * 恢复非 Dashboard 专属页面（安全/性能/兼容/评估等）时另行挂独立路由，不在此列。
 */
export interface FunctionalEntry {
  agentId: string
  /** 左侧菜单和工作区头部显示的名称 */
  title: string
  /** 工作区头部的一句话说明 */
  description: string
  /** Material Symbols Outlined 图标名（与 App.vue 侧边栏同一套） */
  msIcon: string
  /** 侧边栏图标色块配色（见 App.vue 的 pto-icon-tile--* 样式） */
  tone: string
}

export const FUNCTIONAL_ENTRIES: FunctionalEntry[] = [
  {
    agentId: 'test-requirement-analyzer',
    title: '测试需求分析',
    description: '解析需求文档、梳理业务功能与规则、拆解测试要点与验收标准',
    msIcon: 'description',
    tone: 'indigo',
  },
  {
    agentId: 'test-case-generator',
    title: '测试用例生成',
    description: '基于需求或需求分析报告，生成结构化、可执行的测试用例集',
    msIcon: 'checklist',
    tone: 'violet',
  },
  {
    agentId: 'ui-e2e-executor',
    title: 'UI/E2E测试',
    description: '执行 Web UI/E2E 自动化测试（支持本机运行与用例执行）',
    msIcon: 'desktop_windows',
    tone: 'cyan',
  },
]

export const FUNCTIONAL_AGENT_IDS: string[] = FUNCTIONAL_ENTRIES.map((e) => e.agentId)

export const DEFAULT_FUNCTIONAL_AGENT = 'test-requirement-analyzer'

export function isFunctionalAgentId(id: unknown): id is string {
  return typeof id === 'string' && FUNCTIONAL_AGENT_IDS.includes(id)
}

export function functionalEntryOf(agentId: string | null | undefined): FunctionalEntry | undefined {
  if (!agentId) return undefined
  return FUNCTIONAL_ENTRIES.find((e) => e.agentId === agentId)
}

export function functionalPathOf(agentId: string): string {
  return `/functional/${agentId}`
}

/**
 * 进入根路径 `/` 时落到哪个功能：
 * 优先上次使用且仍在开放白名单里的功能；旧版本选过已屏蔽功能则回退默认。
 */
export function resolveDefaultFunctionalAgent(): string {
  try {
    const last = localStorage.getItem('selectedAgentId') || ''
    if (isFunctionalAgentId(last)) return last
  } catch { /* 隐私模式读取失败按默认 */ }
  return DEFAULT_FUNCTIONAL_AGENT
}
