// 用户信息接口
export interface User {
  id: string
  username?: string
  name: string
  role: 'admin' | 'tester' | 'viewer'
  token?: string
  refreshToken?: string
  authSource?: 'local' | 'keycloak'
}

// 实时事件日志接口
export interface RealtimeEvent {
  id: string
  type: string
  agentId?: string
  taskId?: string
  message: string
  timestamp: string
  status?: 'info' | 'success' | 'warning' | 'error'
}


// 统计接口
export interface Stats {
  tasks: { total: number; completed: number; running: number; failed: number }
  workflows: { total: number; running: number }
  agents: { total: number; active: number; summary: { id: string; status: string }[] }
  knowledge: { docs: number }
  today: { tasksCreated: number; tasksCompleted: number }
  connections: { ws: number; sse: number }
  system: { memoryMB: number; uptime: number }
  timestamp: string
}

// 主状态管理 Store

/**
 * 从文本中提取输出物（代码块等）
 */
function extractArtifacts(content: string, _opts?: { stageName?: string }): any[] {
  if (!content || typeof content !== 'string') return []
  const artifacts: any[] = []
  const codeBlockRegex = /```(\w+)?\n([\s\S]*?)```/g
  let match
  while ((match = codeBlockRegex.exec(content)) !== null) {
    const language = match[1] || 'text'
    const code = match[2]!
    if (code.trim().length > 50) {
      artifacts.push({
        id: `code-${artifacts.length}`,
        type: 'code',
        contentType: `text/${language}`,
        name: `${getLangLabel(language)}.${getExtension(language)}`,
        content: code,
        createdAt: new Date().toISOString()
      })
    }
  }

  // 识别 Markdown 报告结构（标题 / 表格 / 列表），作为交付物展示
  // 与后端 server.js 的 extractArtifacts 保持一致：长文本含 markdown 结构即视为报告
  const hasMarkdownStructure =
    /(^|\n)\s*(#{1,6}\s+|\|\|?[^|\n]+(\|[^|\n]+)+\|?|[-*]\s+[^\n]+\n)/m.test(content)
    && content.trim().length > 200

  if (hasMarkdownStructure) {
    // unshift：报告放最前面，优先展示
    artifacts.unshift({
      id: `report-${Date.now()}`,
      type: 'report',
      contentType: 'text/markdown',
      name: '交付报告.md',
      content,
      createdAt: new Date().toISOString()
    })
  } else {
    // JSON 兜底：无 markdown 结构但内容是有效 JSON（审核报告等），也作为报告交付物
    const trimmed = content.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed)
        const keyCount = typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0
        if (keyCount >= 1 && trimmed.length > 100) {
          artifacts.unshift({
            id: `report-${Date.now()}`,
            type: 'report',
            contentType: 'application/json',
            name: '交付报告.json',
            content: trimmed,
            createdAt: new Date().toISOString()
          })
        }
      } catch { /* not JSON, skip */ }
    }
  }

  return artifacts
}

function getLangLabel(lang: string): string {
  const map: Record<string, string> = {
    javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python',
    java: 'Java', go: 'Go', rust: 'Rust', sql: 'SQL', json: 'JSON',
    yaml: 'YAML', xml: 'XML', html: 'HTML', css: 'CSS', shell: 'Shell',
    bash: 'Bash', markdown: 'Markdown', plaintext: 'Text'
  }
  return map[lang] || lang
}

function getExtension(lang: string): string {
  const map: Record<string, string> = {
    javascript: 'js', typescript: 'ts', python: 'py', java: 'java',
    go: 'go', rust: 'rs', sql: 'sql', json: 'json', yaml: 'yaml',
    xml: 'xml', html: 'html', css: 'css', shell: 'sh', bash: 'sh',
    markdown: 'md', plaintext: 'txt'
  }
  return map[lang] || lang
}

import { defineStore } from 'pinia'
import { summarizeReviewOutput, describeToolCall, summarizeToolResult, skillLabel, summarizeTaskOutput } from '@/utils/tool-summary'
import { formatFailure } from '@/utils/failure-message'
import { parseServerTime } from '@/utils/time'
// 用户级本地缓存清理（登出时按 <userId>: 前缀批量清掉执行器残留的任务/工作流 ID）
import { cleanupUserStorage } from '@/utils/userScopedStorage'
import { ref, computed, nextTick, watch } from 'vue'
import type { Agent, Task, ChatMessage, KnowledgeDoc } from '@/types'
import { agentApi, taskApi, knowledgeApi, getAuthHeaders } from '@/api'
import { ssoApi } from '@/api/sso'
import type { SsoConfig } from '@/api/sso'
import { useKnowledgeStore } from './knowledge'
import { startSession, stopSession, checkSession } from '@/composables/useSessionTimeout'
import { getAgentIcon, normalizeAgentIcon } from '@/utils/agentIcons'

// 获取智能体 Material Symbols 图标名（前端版本）
function getAgentEmoji(agentId: string): string {
  return getAgentIcon(agentId)
}

export const useMainStore = defineStore('main', () => {
  // 用户状态
  const user = ref<User | null>(null)
  const token = ref<string | null>(null)
  const ssoConfig = ref<SsoConfig | null>(null)
  const refreshToken = ref<string | null>(null)

  // 状态
  const agents = ref<Agent[]>([])
  const tasks = ref<Task[]>([])
  const knowledgeDocs = ref<KnowledgeDoc[]>([])
  const currentAgent = ref<Agent | null>(null)
  const messages = ref<ChatMessage[]>([])
  // 按智能体分离的消息存储（切换智能体时保留历史消息）
  const messagesByAgent = ref<Record<string, ChatMessage[]>>({})
  const isLoading = ref(false)
  const wsConnected = ref(false)

  // 实时事件状态
  const realtimeLogs = ref<RealtimeEvent[]>([])

  // 智能体“真正调用”可执行 skill 后回传的结构化结果（如 UTRM）
  const realtimeSkillResult = ref<any>(null)
  // 用例门禁实时结果（供分步测试页展示可用率）
  const realtimeCaseQuality = ref<any>(null)
  const stats = ref<Stats | null>(null)
  const statsLoading = ref(false)
  let eventSource: EventSource | null = null
  let statsInterval: ReturnType<typeof setInterval> | null = null
  let tokenRefreshInterval: ReturnType<typeof setInterval> | null = null

  // 流式消息 Map (streamMsgId -> message index in messages)
  const streamingMap = new Map<string, number>()

  // ===== 重构后：事件归属分发器（不分发、不转发） =====
  // 原则：每个事件有一个归属面板
  //   - 安全测试（wfId 以 security- 开头）→ Dashboard（store.messages）
  //   - 普通工作流 + 任务级事件 → WorkflowView（workflowMessages）
  //   - 任务创建/完成（无 workflowId）→ TasksView（全局任务列表 + messages）

  // 计算属性
  const agentCount = computed(() => agents.value.length)
  const taskCount = computed(() => tasks.value.length)
  const completedCount = computed(() =>
    tasks.value.filter(t => t.status === 'completed').length
  )
  const runningCount = computed(() => {
    const myId = user.value?.id
    return tasks.value.filter((t: any) => t.status === 'running' && (!myId || t.userId === myId)).length
  })
  const isLoggedIn = computed(() => !!user.value)
  const isAdmin = computed(() => user.value?.role === 'admin')
  const avgTaskTime = computed(() => {
    const completed = tasks.value.filter(t => t.status === 'completed' && t.endTime)
    if (completed.length === 0) return '-'
    const totalMs = completed.reduce((sum, t) => {
      const start = new Date(t.startTime || 0).getTime()
      const end = new Date(t.endTime || 0).getTime()
      return sum + (end - start)
    }, 0)
    const avgMs = totalMs / completed.length
    const avgMin = Math.round(avgMs / 60000)
    return avgMin < 1 ? '<1分钟' : `${avgMin}分钟`
  })

  // 当前会话 id（按智能体分开记录）：用于判断「完成的任务是不是本智能体本会话产出的」，
  // 会话内各环节由不同智能体执行，不能只按智能体判断要不要渲染交付物。
  //
  // 必须按智能体分开（2026-12-16 修）：原先是单个全局 activeSessionId，切到别的
  // 智能体后它仍指向上一个智能体刚创建的会话，loadRecentTaskResults 的「会话优先」
  // 过滤把上一个智能体的任务/交付物恢复进了新智能体的面板 —— 用户截图里下拉框
  // 选的是「需求分析」，输出区却是「测试用例生成」的 md/docx/xlsx。
  //
  // 必须持久化：这个值原来只活在内存里，刷新页面即丢失。而需求分析 + 三审 + 修复
  // 实测 8~20 分钟，用户十有八九会在中途刷新或换设备，刷新后会话归属就断了，
  // 恢复历史时只能退回「按智能体过滤」，同会话其它环节的交付物再次丢失
  // （实测任务 c19bc696：3 个文件都在磁盘和 DB，面板里看不到）。
  //
  // 声明位置必须在 resetUserState 之前：登出清理要调 setActiveSessionId，
  // 而 const/ref 不参与函数提升，放后面会触发 TDZ（2026-11-26 那次 TDZ
  // 让每次 invoke 都抛错、600s 超时，全部任务连败，教训见 tdz-broke-all-tasks）。
  const ACTIVE_SESSION_KEY = 'activeSessionIdByAgent'
  function loadActiveSessions(): Record<string, string> {
    try {
      const raw = localStorage.getItem(ACTIVE_SESSION_KEY)
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  const activeSessionsByAgent = ref<Record<string, string>>(loadActiveSessions())
  function setActiveSessionId(sid: string | null | undefined, agentId?: string | null) {
    const v = sid ? String(sid) : ''
    if (!v && !agentId) {
      // 不带智能体传空 = 清空全部（登出清理用）
      activeSessionsByAgent.value = {}
      try { localStorage.removeItem(ACTIVE_SESSION_KEY) } catch { /* 隐私模式写入失败不影响内存态 */ }
      return
    }
    const key = String(agentId || currentAgent.value?.id || '')
    if (!key) return
    const next = { ...activeSessionsByAgent.value }
    if (v) next[key] = v
    else delete next[key]
    activeSessionsByAgent.value = next
    try {
      if (Object.keys(next).length) localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(next))
      else localStorage.removeItem(ACTIVE_SESSION_KEY)
    } catch { /* 隐私模式写入失败不影响内存态 */ }
  }
  function getActiveSessionId(agentId?: string | null): string {
    const key = String(agentId || currentAgent.value?.id || '')
    return key ? (activeSessionsByAgent.value[key] || '') : ''
  }

  // 🔒 用户隔离：完整清理所有用户级状态（切换/退出登录时调用）
  async function resetUserState() {
    messages.value = []
    messagesByAgent.value = {}
    tasks.value = []
    knowledgeDocs.value = []
    realtimeLogs.value = []
    realtimeSkillResult.value = null
    stats.value = null
    statsLoading.value = false
    currentAgent.value = null
    streamingMap.clear()
    // 安全整改(2026-10-19): 此前漏清 workflowMessages + localStorage,
    // A 登出 B 登录后仍能看到 A 的工作流消息与交付物。
    try {
      workflowMessages.value = []
      localStorage.removeItem(WF_STORAGE_KEY)
    } catch { /* store 尚未初始化时忽略 */ }
    // 🔒 同理：会话映射（activeSessionIdByAgent）现在也持久化了，不清掉的话 B 登录后会拿着 A 的
    // 会话 id 去恢复历史（loadRecentTaskResults 会话优先），等于把 A 的交付物
    // 恢复进 B 的面板。会话归属是同用户隔离的一部分，必须一起清。
    try {
      setActiveSessionId(null)
    } catch { /* store 尚未初始化时忽略 */ }
    /**
     * 🔒 清掉当前用户名下的所有本地缓存（2026-12-10）
     *
     * 上面那几行只清了 wf_messages_store 与会话映射，但各执行器还各自
     * 存了「上一个用的任务/工作流 ID」（script_executor_current_task、
     * perf_executor_current_wf、domain_executor_current_wf_*、
     * compat_executor_current_task*、current_workflow_id、selectedAgentId）。
     * 换人登录后这些 ID 仍在，组件挂载时读到就会去恢复上个用户的面板内容——
     * 实测就是「换 qiaoqiao 登录后还能看到 admin 的历史输出」。
     *
     * 这些 key 已改为 `<userId>:` 前缀（见 utils/userScopedStorage），
     * 这里按前缀批量清掉；必须放在 setUser(null) 之前调用，
     * 否则读不到 userId。
     */
    try {
      const removed = cleanupUserStorage()
      if (removed > 0) console.log(`[User Isolation] 已清理 ${removed} 条用户级本地缓存`)
    } catch { /* 忽略 */ }
    try {
      localStorage.removeItem('selectedAgentId')
    } catch { /* 忽略 */ }
    // 🔒 重置所有其他 store
    try {
      const { useKnowledgeStore } = await import('./knowledge')
      useKnowledgeStore().reset()
    } catch (e) { console.warn('[User Isolation] knowledge reset 失败:', e) }
    try {
      const { useWorkflowStore } = await import('./workflow')
      useWorkflowStore().reset()
    } catch (e) { console.warn('[User Isolation] workflow reset 失败:', e) }
    try {
      const { useFileStore } = await import('./file')
      useFileStore().reset()
    } catch (e) { console.warn('[User Isolation] file reset 失败:', e) }
    try {
      const { useUploadStore } = await import('./upload')
      useUploadStore().reset()
    } catch (e) { console.warn('[User Isolation] upload reset 失败:', e) }
    try {
      const { usePerformanceStore } = await import('./performance')
      usePerformanceStore().reset()
    } catch (e) { console.warn('[User Isolation] performance reset 失败:', e) }
    console.log('[User Isolation] 已清理用户级状态')
  }

  // 用户相关方法
  async function setUser(newUser: User | null) {
    // 🔒 用户隔离：如果登录的是不同用户，先清理旧状态
    if (newUser && user.value && newUser.id !== user.value.id) {
      console.log(`[User Isolation] 切换用户 ${user.value.name} → ${newUser.name}，清理旧状态`)
      await resetUserState()
    }

    user.value = newUser
    if (newUser) {
      token.value = newUser.token || ''
      localStorage.setItem('user', JSON.stringify(newUser))
      localStorage.setItem('token', token.value)
      // 存储 refreshToken（local 与 keycloak 共用，用于静默续期）
      if (newUser.refreshToken) {
        refreshToken.value = newUser.refreshToken
        localStorage.setItem('refreshToken', newUser.refreshToken)
      } else {
        refreshToken.value = null
        localStorage.removeItem('refreshToken')
      }
      // 存储认证来源
      if (newUser.authSource) {
        localStorage.setItem('authSource', newUser.authSource)
      } else {
        localStorage.removeItem('authSource')
      }
      // 登录成功后立即连接 SSE
      connectRealtimeEvents()
      // 启动 Token 自动刷新
      startTokenRefresh()
      // 启动会话超时监控（仅本地用户）
      if (!newUser.authSource || newUser.authSource === 'local') {
        startSession(() => {
          setUser(null)
        })
      }
    } else {
      token.value = null
      localStorage.removeItem('user')
      localStorage.removeItem('token')
      localStorage.removeItem('authSource')
      stopSession()
    }
  }

  async function logout() {
    stopSession()
    // 清除 Token 刷新定时器
    if (tokenRefreshInterval) {
      clearInterval(tokenRefreshInterval)
      tokenRefreshInterval = null
    }
    // 🔒 用户隔离：退出登录时清理所有用户相关状态，防止下一用户看到上一用户数据
    // 同时关闭 SSE，避免登出后连接残留继续推送事件
    disconnectRealtimeEvents()
    await resetUserState()

    // 如果是 Keycloak 用户，先调用 SSO 退出获取重定向 URL
    const authSource = localStorage.getItem('authSource')
    if (authSource === 'keycloak') {
      try {
        const result = await ssoApi.ssoLogout()
        // 清除本地存储
        localStorage.removeItem('refreshToken')
        setUser(null)
        // 如果有 Keycloak 退出重定向 URL，跳转过去
        if (result?.redirectUrl) {
          window.location.href = result.redirectUrl
          return
        }
      } catch {
        console.warn('[logout] SSO logout API 调用失败，继续本地登出')
        localStorage.removeItem('refreshToken')
        await setUser(null)
      }
    } else {
      await setUser(null)
    }
  }

  // Token 自动刷新（accessToken 有效期约 30 分钟，提前约 17 分钟刷新）
  // 保险机制：连续失败 N 次后禁用后续刷新，避免网络抖动期间不停触发 401 死循环
  let tokenRefreshFailCount = 0
  const MAX_REFRESH_FAILS = 3  // 连续失败上限
  let tokenRefreshDisabled = false

  function disableTokenRefresh(reason: string) {
    if (tokenRefreshInterval) {
      clearInterval(tokenRefreshInterval)
      tokenRefreshInterval = null
    }
    tokenRefreshDisabled = true
    console.warn(`[Token] 已禁用自动刷新：${reason}`)
  }

  function startTokenRefresh() {
    // 先清除旧的定时器
    if (tokenRefreshInterval) {
      clearInterval(tokenRefreshInterval)
      tokenRefreshInterval = null
    }
    tokenRefreshDisabled = false
    tokenRefreshFailCount = 0
    // 每 13 分钟尝试刷新一次 token
    tokenRefreshInterval = setInterval(async () => {
      if (tokenRefreshDisabled) return
      const refreshed = await refreshAccessToken()
      if (refreshed) {
        if (tokenRefreshFailCount > 0) {
          console.log(`[Token] 自动刷新恢复（之前连续失败 ${tokenRefreshFailCount} 次）`)
        }
        tokenRefreshFailCount = 0
        // fetch 成功刷新 token 后，立即重建 SSE 连接（EventSource 无法自动续 token）
        // 这样 SSE 持有的始终是最新的 access token，避免 30 分钟后因 token 过期被踢
        if (user.value) {
          disconnectRealtimeEvents()
          connectRealtimeEvents()
        }
        return
      }
      tokenRefreshFailCount++
      console.warn(`[Token] 自动刷新失败 ${tokenRefreshFailCount}/${MAX_REFRESH_FAILS}`)
      if (tokenRefreshFailCount >= MAX_REFRESH_FAILS) {
        // 连续失败：禁用自动刷新，但不去踢用户，让现有 session 继续走直到真正 401
        disableTokenRefresh(`连续失败 ${MAX_REFRESH_FAILS} 次（网络抖动或 refreshToken 已过期）`)
      }
    }, 13 * 60 * 1000)
  }

  function loadUserFromStorage() {
    const storedUser = localStorage.getItem('user')
    const storedToken = localStorage.getItem('token')
    const storedRefreshToken = localStorage.getItem('refreshToken')
    const storedAuthSource = localStorage.getItem('authSource')
    if (storedUser && storedToken) {
      try {
        const parsedUser = JSON.parse(storedUser)
        console.log('[Auth] parsedUser:', parsedUser?.id, parsedUser?.name, '| authSource:', storedAuthSource)
        user.value = parsedUser
        token.value = storedToken
        if (storedRefreshToken) refreshToken.value = storedRefreshToken
        // 如果是 Keycloak 用户，不需要会话超时监控
        if (storedAuthSource === 'keycloak') {
          console.log('[Auth] Keycloak 用户，跳过会话超时监控')
        } else {
          // 本地用户：会话未过期则恢复监控
          const sessionOk = checkSession()
          console.log('[Auth] checkSession():', sessionOk)
          if (sessionOk) {
            console.log('[Auth] 会话有效，启动会话监控')
            startSession(() => {
              setUser(null)
            })
          } else {
            // 会话超时：先尝试用 refreshToken 静默续期，成功则恢复会话，失败才登出
            console.log('[Session] 会话已过期，尝试 refreshToken 静默续期...')
            refreshAccessToken().then((refreshed) => {
              console.log('[Session] refreshAccessToken 结果:', refreshed)
              if (refreshed) {
                console.log('[Session] refreshToken 续期成功，恢复会话')
                startSession(() => {
                  setUser(null)
                })
                // 续期成功后重建 SSE（EventSource 需要新 token）
                if (user.value) {
                  disconnectRealtimeEvents()
                  connectRealtimeEvents()
                }
              } else {
                console.log('[Session] refreshToken 续期失败，登出')
                setUser(null)
              }
            })
          }
        }
        // 页面加载时：用户已登录则启动 Token 自动刷新
        startTokenRefresh()
      } catch (e) {
        console.error('解析存储的用户信息失败:', e)
        setUser(null)
      }
    } else {
      console.log('[Auth] 无 storedUser 或 storedToken，不做任何处理')
    }
  }

  // 初始化
  loadUserFromStorage()

  // 加载 SSO 配置
  async function loadSsoConfig() {
    try {
      ssoConfig.value = await ssoApi.getConfig()
    } catch {
      ssoConfig.value = null
    }
  }

  // SSO 统一认证登录
  async function ssoLogin() {
    try {
      const result = await ssoApi.getLoginUrl()
      if (result?.loginUrl) {
        window.location.href = result.loginUrl
      } else {
        console.error('[ssoLogin] 获取登录地址失败')
      }
    } catch (e) {
      console.error('[ssoLogin] SSO 登录失败:', e)
    }
  }

  // 处理 SSO 回调
  async function handleSsoCallback(code: string, state: string) {
    try {
      const redirectUri = `${window.location.origin}/auth/callback`
      const result = await ssoApi.callback(code, state, redirectUri)
      if (!result) return null

      // 设置用户信息
      setUser({
        id: result.user.id,
        username: result.user.username,
        name: result.user.name,
        role: result.user.role as User['role'],
        token: result.token,
        authSource: 'keycloak'
      })

      // 存储 refresh token
      refreshToken.value = result.refreshToken
      localStorage.setItem('refreshToken', result.refreshToken)

      return result
    } catch (e) {
      console.error('[handleSsoCallback] 失败:', e)
      return null
    }
  }

  // 刷新 Access Token
  async function refreshAccessToken(): Promise<boolean> {
    const storedRefreshToken = refreshToken.value || localStorage.getItem('refreshToken')
    if (!storedRefreshToken) return false
    try {
      const result = await ssoApi.refreshToken(storedRefreshToken)
      if (result) {
        token.value = result.token
        localStorage.setItem('token', result.token)
        // 同步更新 localStorage.user 里的 token，避免刷新后 user.value.token 仍是旧值
        const storedUser = localStorage.getItem('user')
        if (storedUser) {
          try {
            const parsedUser = JSON.parse(storedUser)
            parsedUser.token = result.token
            localStorage.setItem('user', JSON.stringify(parsedUser))
            user.value = parsedUser
          } catch { /* ignore */ }
        }
        return true
      }
    } catch {
      // 刷新失败
    }
    return false
  }

  // 防止 session:expired 事件重复触发 logout（401 重试循环的防护）
  let isForcingLogout = false
  window.addEventListener('session:expired', () => {
    if (isForcingLogout) return
    isForcingLogout = true
    console.warn('[Session] 检测到 401，强制登出')
    logout().finally(() => { isForcingLogout = false })
  })

  // 请求层单飞刷新成功后同步内存 token，并重建 SSE（EventSource 无法自动续 token）
  window.addEventListener('auth:token-refreshed', (e: Event) => {
    const newToken = (e as CustomEvent<{ token?: string }>).detail?.token
    if (!newToken) return
    token.value = newToken
    if (user.value) {
      user.value = { ...user.value, token: newToken }
      disconnectRealtimeEvents()
      connectRealtimeEvents()
    }
  })

  // 加载智能体列表
  async function loadAgents() {
    isLoading.value = true
    try {
      agents.value = (await agentApi.getAll()).map((a: any) => ({ ...a, icon: normalizeAgentIcon(a) }))
      console.log('[Store] 加载智能体成功:', agents.value.length)
    } catch (error: any) {
      console.error('[Store] 加载智能体失败:', error)
      // 如果是 401 错误，抛出让上层处理
      if (error?.message?.includes('401') || error?.status === 401) {
        throw new Error('401 Unauthorized')
      }
      // 其他错误，清空智能体列表
      agents.value = []
    } finally {
      isLoading.value = false
    }
  }

  // 加载任务列表
  async function loadTasks() {
    const list = await taskApi.getAll()
    const myId = user.value?.id
    const myCount = list.filter((t: any) => t.userId === myId).length
    const otherCount = list.length - myCount
    console.log(`[loadTasks] userId=${myId} total=${list.length} mine=${myCount} others=${otherCount}`)
    if (otherCount > 0) {
      console.log('[loadTasks] OTHER USER TASKS:', list.filter((t: any) => t.userId !== myId).map((t: any) => `${t.id}(${t.userId})`).slice(0, 5))
    }
    tasks.value = list
  }

  // 加载知识库文档
  async function loadKnowledgeDocs(kbType?: string) {
    knowledgeDocs.value = await knowledgeApi.getDocs(kbType)
  }

  // 加载 Agent 会话历史（页面进入时填充 Test-Master 历史输出）
  async function loadConversationHistory(agentId: string = 'test-master', limit: number = 20) {
    try {
      const res = await fetch(`/api/conversations/${agentId}/history?limit=${limit}`, {
        headers: { ...getAuthHeaders() }
      })
      if (!res.ok) {
        console.warn('[History] 加载历史失败:', res.status)
        return
      }
      const json = await res.json()
      if (json.success && Array.isArray(json.data) && json.data.length > 0) {
        // 确保每条消息有 type 字段，完善 ChatMessage 结构
        const normalized = json.data.map((m: any) => ({
          ...m,
          id: m.id || `history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type: m.type || (m.role === 'user' ? 'user' : m.role === 'assistant' ? 'agent' : 'system')
        }))
        // 排重：避免重复（按 content + timestamp + agentId 组合判断）
        const keySet = new Set(messages.value.map(m => `${m.content}|${m.timestamp}|${m.agentId || ''}`))
        const newMessages = normalized.filter((m: any) => !keySet.has(`${m.content}|${m.timestamp}|${m.agentId || ''}`))
        if (newMessages.length > 0) {
          messages.value.unshift(...newMessages)
        }
        console.log(`[History] 加载了 ${newMessages.length}/${json.data.length} 条 ${agentId} 的历史消息`)
      }
    } catch (err) {
      console.warn('[History] 加载历史失败:', err)
    }
  }

  // 创建任务
  // 执行证据 JSON 仅用于内部审计，不作为用户交付物展示
  function userFacingArtifacts(artifacts: any[] | undefined): any[] {
    return (Array.isArray(artifacts) ? artifacts : []).filter((a: any) => a && a.type !== 'evidence')
  }

  /**
   * 完成提示必须带上审核结论（2026-12-09）
   *
   * 实测生产任务 5fc4d268：审核 4 轮全失败（review_verdict=failed，中位数 58/80，
   * 门禁 8 项未过），但任务状态按设计仍是 completed（交付物保留供下载）。
   * task_completed 事件随后才到，面板最后一条只写「任务 xxx 完成」——
   * 用户读到最后一行，以为审核通过了。
   *
   * 这里按审核结论改写收尾文案：执行失败 > 一票否决 > 审核未通过 > 未经审核 > 完成。
   * 与 TasksView / QualityCard 的三态口径保持一致（passed / passed_with_notes
   * 仍显示「完成」，结论与建议由审核结论那条消息承载）。
   */
  function completionHeadline(task: any): string {
    const id = String(task?.id || task?.taskId || '')
    const verdict = task?.reviewVerdict
      || (task?.reviewPassed === true ? 'passed' : task?.reviewPassed === false ? 'failed' : null)
    if (task?.status === 'failed' || task?.status === 'error' || task?.error) {
      return `任务 ${id} 执行失败`
    }
    if (verdict === 'veto') return `任务 ${id} 已结束（AI 审核一票否决，交付物仅供参考）`
    if (verdict === 'failed') return `任务 ${id} 已结束（AI 审核未通过，交付物仅供参考）`
    if (verdict === 'inconclusive') return `任务 ${id} 已结束（未经 AI 审核，请人工复核）`
    return `任务 ${id} 完成`
  }

  // SSE 断线兜底：提交任务后轮询任务状态，完成后从 GET /api/tasks/:id 拉取 artifacts，
  // 确保聊天面板必现交付物（即使 task_completed 的 SSE 事件被丢也不会漏）。
  //
  // 轮询上限必须覆盖「任务真实耗时 + 审核 + 定向修复」：
  //   最初 240 次 × 2.5s = 10 分钟 → 长任务在拿到 artifacts 前就放弃；
  //   后来 480 次 = 20 分钟 → 实测任务 45afdd3e 跑了 23 分钟（含两轮审核），
  //   轮询在完成前 3 分钟退出，恰好和「SSE 大帧到不了」撞在一起，
  //   表现就是任务在后台跑完了、面板里一点动静都没有。
  // 现在给到 40 分钟（960 次），并在放弃时留下可见提示，不再无声退出。
  async function ensureTaskDeliverable(taskId: string, agentId: string, maxAttempts = 960) {
    let artifactWait = 0
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise((r) => setTimeout(r, 2500))
      let task: any = null
      try {
        task = await taskApi.getById(taskId)
      } catch {
        continue
      }
      if (!task) continue
      /**
       * reviewing 不是终态（2026-12-10）
       *
       * 后端进审核前会把 status 置为 reviewing。这里必须显式跳过，
       * 否则会拿「执行完但还没审完」的快照去写「任务完成」——
       * 实测任务 f43ba66b：完成提示 15:40:04，审核还在审 15:40:41，顺序完全反了。
       */
      if (task.status === 'reviewing') continue
      if (task.status === 'completed' || task.status === 'failed' || task.status === 'error') {
        const taskOutput = task.output || task.result || ''
        const baseArtifacts: any[] = userFacingArtifacts(task.artifacts)
        // md/docx/xlsx 要等审核通过后才挂载，此时不能立刻退化成"只提取 md"，
        // 否则聊天面板会永久停在只有 md 的状态。
        if (baseArtifacts.length === 0 && task.reviewPassed !== false && artifactWait < 80) {
          artifactWait += 1
          continue
        }
        // 前端兜底：服务端没交付物时，从输出里提取 markdown 报告，避免聊天面板空白
        const reportArtifacts = extractArtifacts(taskOutput).filter((a: any) => a.type === 'report')
        const taskArtifacts: any[] = baseArtifacts.length > 0 ? baseArtifacts : reportArtifacts
        const artifactMsgs =
          taskArtifacts.length > 0
            ? `\n\n输出物（${taskArtifacts.length}个）: ${taskArtifacts
                .map((a: any) => a.name || a.title || 'unnamed')
                .join(', ')}`
            : ''
        const failed = task.status === 'failed' || task.status === 'error'
        // 收尾文案按审核结论改写：审核未通过但已交付的任务不能写「任务完成」
        const header = completionHeadline({
          id: taskId,
          status: task.status,
          error: task.error,
          reviewVerdict: task.reviewVerdict,
          reviewPassed: task.reviewPassed,
        })
        // 安全扫描等链路把 JSON 直接当 output 落库，面板里会是一屏花括号；
        // 这里转成自然语言（Markdown 报告原样返回）。
        // 「任务完成」不进这条正文（2026-12-09）：这条消息可能早于审核结论插入，
        // 写在这里会让人以为审核发生在完成之后。完成提示单独一条，见下方。
        const content = `${summarizeTaskOutput(taskOutput)}${artifactMsgs}`
        const existing = messages.value.find((m) => m.id === `task-output-${taskId}`)
        if (existing) {
          // SSE 已推送过，仅刷新 artifacts（防止 SSE 携带的数据不完整）。
          // 正文可能是「AI审核通过」结论，不能被覆盖。
          existing.artifacts = taskArtifacts.length > 0 ? taskArtifacts : undefined
          if (!String(existing.content || '').trim()) existing.content = content
        } else if (taskOutput || taskArtifacts.length > 0) {
          // SSE 漏推，主动补一条带交付物的消息
          messages.value.push({
            id: `task-output-${taskId}`,
            role: 'assistant',
            type: 'agent',
            content,
            timestamp: new Date().toISOString(),
            agentId,
            artifacts: taskArtifacts.length > 0 ? taskArtifacts : undefined,
          })
        }
        const completionMsgId = `task-completed-${taskId}`
        if (!messages.value.some((m) => m.id === completionMsgId)) {
          messages.value.push({
            id: completionMsgId,
            role: 'assistant',
            type: 'agent',
            agentName: '任务',
            content: `${header}${failed && task.error ? `\n\n${String(task.error).slice(0, 800)}` : ''}`,
            timestamp: new Date().toISOString(),
            agentId,
          })
        }
        break
      }
    }
    // 轮询用尽仍没拿到终态：必须留下可见提示（2026-12-04）
    //
    // 以前这里是静默 return —— 用户只知道「等了很久没动静」，不知道是任务还在跑
    // 还是前端放弃了。留下一条提示，至少能引导去任务列表看真实状态。
    if (!messages.value.some((m) => m.id === `task-output-${taskId}`)) {
      console.warn(`[EnsureDeliverable] 轮询上限用尽，任务 ${taskId} 仍无终态`)
      messages.value.push({
        id: `task-pending-${taskId}`,
        role: 'system',
        type: 'system',
        content: `任务 ${taskId} 耗时超过前端等待上限，尚未收到完成事件。可到「任务」页查看最新状态，或刷新页面重新加载。`,
        timestamp: new Date().toISOString(),
      })
    }
  }

  /**
   * 时间线事件 → 聊天消息（2026-11-11）
   *
   * 与 handleRealtimeEvent 里的渲染保持同一口径：过去这些消息只在前端内存里生成，
   * 任务结束/刷新就没了。现在后端把事件按 seq 落盘，这里把同一条事件
   * 还原成同样的消息，历史与实时看起来完全一致。
   *
   * 只处理「过程信息」类事件；task_completed / task_review_passed 这类
   * 已经由 loadRecentTaskResults 渲染成交付物卡片，这里不重复造。
   */
  function timelineEventToMessage(evt: any): ChatMessage | null {
    const p = evt?.payload || {}
    const ts = p.timestamp || evt?.createdAt || new Date().toISOString()
    const base = { timestamp: ts, role: 'assistant' as const, type: 'agent' as const }

    switch (evt?.type) {
      /**
       * 阶段事件的重放（2026-12-08）
       *
       * task_started / task_progress 现在实时会写进面板，但重放时原来没有对应
       * 分支 → 刷新后这两类消息全部消失，用户看到「实时有、刷新没」，
       * 会以为系统丢信息。这里保持与 handleRealtimeEvent 同一口径。
       */
      case 'task_started':
        return {
          ...base,
          id: `tl-task-started-${evt.seq}`,
          type: 'system' as const,
          content: `▶ 任务开始执行${p.agentName ? `（${p.agentName}）` : ''}`,
        }
      case 'task_progress': {
        const text = String(p.message || '').trim()
        if (!text) return null
        return {
          ...base,
          id: `tl-task-progress-${evt.seq}`,
          type: 'system' as const,
          content: text,
        }
      }
      case 'reviewer_started': {
        const attemptNo = Number(p.attempt ?? 0) + 1
        const roundTag = attemptNo > 1 ? `（第 ${attemptNo} 轮）` : ''
        return {
          ...base,
          id: `tl-reviewer-start-${evt.seq}`,
          agentName: p.reviewerName || p.reviewerId,
          content: `${p.reviewerName || p.reviewerId} 开始审核${roundTag}（第${p.reviewerIndex}/${p.totalReviewers}个）`,
        }
      }

      case 'reviewer_completed': {
        const raw = p.output != null ? p.output : (p.reason || '')
        // 与实时链路同一口径：JSON → 自然语言
        const previewText = raw && String(raw).trim() ? summarizeReviewOutput(raw, { maxIssues: 5 }) : ''
        const preview = previewText ? `\n\n**审核意见：**\n${previewText}` : ''
        const failed = !p.score && (p.error || p.parseOk === false)
        const scoreState = p.veto ? '一票否决' : (Number(p.score) >= 80 ? '评分达标' : '评分偏低')
        const verdict = failed ? '审核未跑出结果' : `${p.score}分 ${scoreState}`
        const attemptNo = Number(p.attempt ?? 0) + 1
        const roundTag = attemptNo > 1 ? `第 ${attemptNo} 轮 · ` : ''
        return {
          ...base,
          id: `tl-reviewer-done-${evt.seq}`,
          agentName: p.reviewerName || p.reviewerId,
          content: `${p.reviewerName || p.reviewerId} 审核完成（${roundTag}${verdict}）${preview}`,
        }
      }

      case 'reviewer_failed': {
        return {
          ...base,
          id: `tl-reviewer-failed-${evt.seq}`,
          agentName: p.reviewerName || p.reviewerId,
          content: `${p.reviewerName || p.reviewerId} 审核失败：${p.error || '未知原因'}`,
        }
      }

      case 'case_quality_gate': {
        const dim = p.dimensionCoverage?.text
        const head = `用例质量检查：${p.usable}/${p.total} 条可用（${(Number(p.usabilityRate || 0) * 100).toFixed(1)}%）${p.pass ? '达标' : '未达标'}`
        return {
          ...base,
          id: `tl-gate-${evt.seq}`,
          agentName: '用例质量门禁',
          content: `${head}${p.summary ? `\n\n${p.summary}` : ''}${dim ? `\n\n${dim}` : ''}`,
        }
      }

      case 'case_quality_repair':
        return {
          ...base,
          id: `tl-repair-${evt.seq}`,
          agentName: '用例质量门禁',
          // 达标后的「收尾打磨」与「不达标定向修复」是两件事，用不同说法，
          // 否则用户看到第 3 轮修复会以为一直没修好。
          content: p.polish
            ? `已达标，收尾打磨剩余 ${p.issues || 0} 条用例`
            : `正在定向修复 ${p.issues || 0} 条问题用例（第 ${p.round || 1} 轮）`,
        }

      case 'case_quality_repair_progress':
        return {
          ...base,
          id: `tl-repair-progress-${evt.seq}`,
          agentName: '用例质量门禁',
          content: `${p.message || '定向修复进行中'}${p.failedBatches ? `，${p.failedBatches} 批失败` : ''}`,
        }

      case 'review_repair_progress':
        return {
          ...base,
          id: `tl-review-repair-progress-${evt.seq}`,
          agentName: 'AI质量审核',
          content: `${p.message || '定点修复进行中'}${p.failedBatches ? `（累计 ${p.failedBatches} 批失败）` : ''}`,
        }

      case 'rule_quality_gate':
        return {
          ...base,
          id: `tl-rule-gate-${evt.seq}`,
          agentName: '交付物质量检查',
          content: `${p.agentId} 确定性检查：得分 ${(Number(p.rate || 0) * 100).toFixed(1)}%，${p.pass ? '通过' : '未通过'}${Array.isArray(p.issues) && p.issues.length ? `\n\n问题：${p.issues.join('；')}` : ''}`,
        }

      case 'task_review_started':
        return {
          ...base,
          id: `tl-review-start-${evt.seq}`,
          agentName: 'AI质量审核',
          content: `${p.agentName || '任务'} 执行完成，开始 AI 质量审核（共 ${p.reviewerCount || 3} 个审核智能体）`,
        }

      case 'task_review_failed': {
        const attemptNo = Number(p.attempt ?? p.retry ?? 0) + 1
        const willRetry = p.willRetry !== false
        const scoresText = Array.isArray(p.reviewResults)
          ? p.reviewResults.map((r: any) => `${r.reviewerName || r.reviewerId}: ${r.score}`).join('，')
          : ''
        return {
          ...base,
          role: 'system',
          type: 'system',
          id: `tl-review-failed-${evt.seq}`,
          content: `第 ${attemptNo}/${Number(p.maxRetries) || 3} 轮审核未通过${willRetry ? '，即将重新执行任务' : '，重试次数已用尽'}${scoresText ? `\n\n本轮评分：${scoresText}` : ''}${p.reason ? `\n原因：${p.reason}` : ''}`,
        }
      }

      case 'task_review_retry':
        return {
          ...base,
          role: 'system',
          type: 'system',
          id: `tl-review-retry-${evt.seq}`,
          agentName: 'AI质量审核',
          content: `正在重新执行任务（第 ${Number(p.attempt ?? p.retry ?? 1)}/${Number(p.maxRetries) || 3} 轮），审核未通过已带上问题清单${p.feedback ? `\n\n本轮需修正：\n${String(p.feedback).slice(0, 1500)}` : ''}`,
        }

      case 'agent_skill_result': {
        const skill = p.skillId || p.skill || 'skill'
        // 重放也给出当时的执行结论，而不是只说「调用完成」
        const summaryText = summarizeToolResult(skill, p.result ?? p.resultPayload ?? p)
        return {
          ...base,
          id: `tl-skill-${evt.seq}`,
          agentName: `${skillLabel(skill)} · 执行结果`,
          content: summaryText || `已完成「${skillLabel(skill)}」`,
        }
      }

      case 'step_review_completed':
        return {
          ...base,
          id: `tl-step-review-${evt.seq}`,
          agentName: 'AI质量审核',
          content: `「${p.stage || '阶段'}」审核：${(p.scores || []).join(', ') || '无有效评分'}，${p.passed ? '通过' : '未通过'}`,
        }

      case 'task_review_exhausted':
        return {
          ...base,
          role: 'system',
          type: 'system',
          id: `tl-review-exhausted-${evt.seq}`,
          content: `任务 ${p.taskId || ''} 审核未通过：${p.reason || p.message || '达到最大重试次数'}`,
        }

      case 'task_error':
        return {
          ...base,
          role: 'system',
          type: 'system',
          id: `tl-task-error-${evt.seq}`,
          // 有诊断就用「人话 + 可操作建议」，没有才退回原始错误
          content: formatFailure(p.failure, p.error || p.message),
        }

      default:
        return null
    }
  }

  /**
   * 把一批消息按时间戳插进列表的正确位置
   *
   * 为什么需要它（2026-11-23 实测）：
   *   恢复历史时是按「任务完成时间倒序」遍历的，每个任务的时间线却直接 push 到末尾，
   *   于是最旧任务的最后一条事件落在列表最底部，看起来像「最新消息」——
   *   用户看到的是 11-20 16:37 的旧门禁消息，而当天早上刚跑完的任务在上面。
   *
   * 规则：
   *   - 列表里的「进行中/正在流式」消息固定在末尾（它们不属于历史）
   *   - 其余按 timestamp 升序插入；时间解析不出来时追加到末尾（宁可顺序差一点，也不丢消息）
   */
  function insertMessagesByTime(incoming: ChatMessage[]) {
    if (!incoming || !incoming.length) return
    /**
     * 排序时间必须走 parseServerTime，不能直接 new Date()（2026-12-08）
     *
     * 消息时间戳有两种来源：
     *   · 实时事件：后端广播补的 ISO（带 Z）—— new Date 能正确解析；
     *   · 历史重放：timeline 的 createdAt 是 MySQL wall-clock
     *     `2026-12-08 09:49:10`（北京时区、无时区标记）——
     *     new Date 会按**浏览器本地时区**解释，在 UTC 机器上整体偏 8 小时。
     * 混在一起排序时，历史消息会被排到实时消息的错误位置，
     * 表现就是「刚刷新完，旧消息插到了最新的上面」。
     * parseServerTime 对这种无时区串显式补 +08:00，是项目里已有的正确口径。
     */
    const toTime = (m: any) => {
      const d = parseServerTime(m?.timestamp)
      return d ? d.getTime() : NaN
    }
    for (const msg of incoming) {
      const t = toTime(msg)
      if (!Number.isFinite(t)) {
        messages.value.push(msg)
        continue
      }
      // 从末尾往前找第一个「时间 <= 自己」的历史消息，插在它后面。
      // 遇到流式消息直接跳过（它们时间上属于「现在」）。
      let insertAt = -1
      for (let i = messages.value.length - 1; i >= 0; i -= 1) {
        const cur = messages.value[i] as any
        if (cur?.isStreaming) continue
        const ct = toTime(cur)
        if (!Number.isFinite(ct)) continue
        if (ct <= t) { insertAt = i + 1; break }
      }
      if (insertAt < 0) {
        // 比所有历史消息都早 → 插到最前面（跳过可能存在的流式消息）
        const firstStreaming = messages.value.findIndex((m: any) => m?.isStreaming)
        insertAt = firstStreaming >= 0 ? firstStreaming : 0
      }
      messages.value.splice(insertAt, 0, msg)
    }
  }

  /**
   * 把任务时间线重放成聊天消息
   *
   * @param taskId 任务ID
   * @param agentId 用于过滤（只重放当前智能体的任务）
   */
  /**
   * 把任务时间线事件还原成消息并入列表
   *
   * 2026-11-23 修：原来直接 `messages.value.push(msg)` 追加到末尾。
   * 调用方 loadRecentTaskResults 是按**完成时间倒序**遍历任务的，
   * 于是「最旧的那个任务」的时间线最后被追加 → 显示在面板最下面，
   * 看起来就像「最新消息停在几天前」。实际是排序错了，不是时间算错了。
   *
   * 现在：收集本轮所有消息，按 timestamp 升序**穿插进已有列表的正确位置**，
   * 保证「越新的越靠下」。
   */
  async function restoreTaskTimeline(taskId: string, agentId?: string) {
    try {
      const data = await taskApi.getTimeline(taskId)
      if (!data) return 0

      const events: any[] = Array.isArray(data.events) ? data.events : []
      const collected: ChatMessage[] = []
      for (const evt of events) {
        const msg = timelineEventToMessage(evt)
        if (!msg) continue
        // 去重：实时链路可能已经生成过同语义消息，按 id 判重
        if (messages.value.some((m) => m.id === msg.id)) continue
        if (collected.some((m) => m.id === msg.id)) continue
        if (agentId && msg.agentId && msg.agentId !== agentId) continue
        collected.push(msg)
      }
      insertMessagesByTime(collected)
      let added = collected.length

      // 兜底：时间线表是本次上线才开始写的，历史任务为空。
      // 用审核历史 + 门禁快照合成一条摘要，至少让用户看到「三轮各打了多少分」。
      if (events.length === 0 && (data.reviews?.length || data.quality)) {
        const summaryId = `tl-summary-${taskId}`
        if (!messages.value.some((m) => m.id === summaryId)) {
          const lines: string[] = []
          if (data.quality) {
            const q = data.quality
            lines.push(`门禁可用率 ${((q.usabilityGate ?? 0) * 100).toFixed(1)}%（${q.usable}/${q.total}），${q.gatePassed ? '达标' : '未达标'}`)
            if (q.dimensionCoverage != null) lines.push(`九维必测点覆盖 ${(Number(q.dimensionCoverage) * 100).toFixed(0)}%`)
            if (q.autoRepairs) lines.push(`自动修复占位输入 ${q.autoRepairs} 处，定向修复 ${q.repairRounds || 0} 轮`)
          }
          if (Array.isArray(data.reviews) && data.reviews.length) {
            const byAttempt = new Map<number, string[]>()
            for (const r of data.reviews) {
              const label = r.failed ? `${r.reviewerName || r.reviewerId}: 未跑出结果` : `${r.reviewerName || r.reviewerId}: ${r.score}分`
              const list = byAttempt.get(r.attempt) || []
              list.push(label)
              byAttempt.set(r.attempt, list)
            }
            for (const [attempt, list] of [...byAttempt.entries()].sort((a, b) => a[0] - b[0])) {
              lines.push(`第 ${attempt + 1} 轮审核 — ${list.join('，')}`)
            }
          }
          if (lines.length) {
            // 时间戳必须是任务自己的完成时间，不能用 new Date()：
            // 用当前时间会让「几天前的历史任务」显示成刚刚执行，且会排到列表最底部，
            // 用户看到的「最新消息」其实是上周的旧任务（2026-11-23 实测就是这个症状）。
            const taskTime = data.task?.completedAt || data.task?.completed_at
              || data.task?.updatedAt || data.task?.updated_at
              || data.task?.createdAt || data.task?.created_at
              || new Date().toISOString()
            insertMessagesByTime([{
              id: summaryId,
              role: 'assistant',
              type: 'agent',
              agentName: '历史执行过程',
              content: `任务 ${taskId} 的历史执行过程（该任务早于过程留存上线，以下信息由数据库还原）：\n\n${lines.join('\n')}`,
              timestamp: taskTime,
            }])
            added += 1
          }
        }
      }

      if (added) console.log(`[Timeline] 重放 ${taskId} 的 ${added} 条过程消息`)
      return added
    } catch (err) {
      console.warn('[Timeline] 重放失败:', err)
      return 0
    }
  }

  // 加载最近已完成任务的完整结果到 messages（用于刷新页面后恢复历史）
  // 解决：刷新后 chat panel 空白、或流式中断导致 agent 消息只显示部分内容的问题
  //
  // 恢复口径（2026-12-01）：**会话优先，智能体兜底**
  //
  //   原来只按 agentId 过滤，而一轮验收里各环节由不同智能体执行
  //   （需求分析 test-requirement-analyzer → 用例 test-case-generator）。
  //   用户在同一个会话里跑完需求分析、切到用例生成再看回来，需求分析那轮的
  //   交付物就被这条过滤整条丢掉；刷新页面同理——实测任务 c19bc696 的 3 个
  //   文件（md/docx/xlsx）全在磁盘和 DB 里，下载接口也都 200，但面板里看不到。
  //
  //   现在：属于当前会话的任务一律恢复（会话本身就是"这些产物属于同一件事"
  //   的显式记录）；没有会话归属的老任务仍按智能体过滤，避免串台。
  async function loadRecentTaskResults(limit: number = 5, agentId?: string) {
    try {
      const allTasks = await taskApi.getAll()
      // 【修复】过滤掉"测试流水线"（workflow）运行记录，避免分步测试页面显示"测试流水线"消息
      // 后端 GET /api/tasks 合并了 workflows 表的运行记录（source='workflow'、isWorkflow=true、agentName='测试流水线'），
      // 这些是工作流场景，dashboard 是分步测试入口，不需要显示
      const completedAll = (allTasks || [])
        .filter((t: any) => t.status === 'completed' && !t.isWorkflow && t.source !== 'workflow' && (t.result || t.output))
        .sort((a: any, b: any) => {
          const ta = new Date(a.completedAt || a.updatedAt || a.createdAt || 0).getTime()
          const tb = new Date(b.completedAt || b.updatedAt || b.createdAt || 0).getTime()
          return tb - ta
        })

      // 会话兜底：刷新后 localStorage 可能没有记录（本次改动之前跑的任务），
      // 但任务自己的 sessionId 是权威事实。取「本智能体最近一个带会话的任务」
      // 反查出会话，再用会话口径收齐同会话的其它环节产物。
      // 2026-12-16：会话按智能体分开取，避免上一个智能体的会话渗进本智能体面板
      let activeSid = agentId ? getActiveSessionId(agentId) : ''
      if (!activeSid && agentId) {
        const seed = completedAll.find((t: any) => (t.agentId || t.agent) === agentId && (t as any).sessionId)
        if (seed) {
          activeSid = String((seed as any).sessionId)
          setActiveSessionId(activeSid, agentId)
        }
      }

      const completed = completedAll
        // 【串台修复】本智能体会话内的任务全收；无会话归属的才按智能体过滤
        .filter((t: any) => {
          const sid = (t as any).sessionId
          if (activeSid && sid && sid === activeSid) return true
          return !agentId || (t.agentId || t.agent) === agentId
        })
        .slice(0, limit)
      let loadedCount = 0
      for (const task of completed) {
        const taskId = task.id
        const taskOutput = task.output || (typeof task.result === 'string' ? task.result : (task.result ? JSON.stringify(task.result) : ''))
        if (!taskOutput) continue
        const existing = messages.value.find(m => m.id === `loaded-task-${taskId}` || m.id === `task-output-${taskId}`)
        // 清理旧数据：早期版本会在流式消息上挂“只有 md”的占位交付物；
        // 统一交给 task-output-<taskId> 后，这些重复卡片应移除。
        for (const m of messages.value) {
          const isCompletionNote = typeof m.content === 'string'
            && new RegExp(`任务\\s*${taskId}\\s*(?:完成|已结束|执行失败)`).test(m.content)
          if (m.id !== `task-output-${taskId}` && m.id !== `loaded-task-${taskId}` && isCompletionNote) {
            m.artifacts = undefined
          }
        }
        // 提取 artifacts（与 task_completed 处理保持一致）
        // 列表接口不含 artifacts，按需拉详情补全交付物文件卡片(否则刷新后只有报告正文、缺 md/docx/xlsx 卡片)
        const reportArtifacts = extractArtifacts(taskOutput).filter((a: any) => a.type === 'report')
        let baseArtifacts = userFacingArtifacts(task.artifacts)
        if (baseArtifacts.length === 0) {
          try {
            const _d = await taskApi.getById(taskId)
            if (_d && Array.isArray(_d.artifacts) && _d.artifacts.length > 0) baseArtifacts = _d.artifacts
          } catch { /* 忽略,退化为 report 提取 */ }
        }
        const taskArtifacts = baseArtifacts.length > 0 ? baseArtifacts : reportArtifacts
        // 已存在消息也要回填：早期轮询可能在审核挂载 docx/xlsx 之前先写了“只有 md”的消息
        if (existing) {
          if (taskArtifacts.length > 0) {
            existing.artifacts = taskArtifacts
            // 只在正文为空时补摘要：实时链路写过的正文（可能是「AI审核通过」结论）
            // 不能被这里的「任务完成 + 摘要」覆盖，否则完成提示又跑到审核结论前面
            if (!String(existing.content || '').trim()) {
              const artifactMsgs = `\n\n输出物（${taskArtifacts.length}个）: ${taskArtifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
              existing.content = `${summarizeTaskOutput(taskOutput)}${artifactMsgs}`
            }
          }
          continue
        }
        const agentId = task.agentId || task.agent
        // 与时间线同样按时间插入：任务按完成时间倒序遍历，直接 push 会让
        // 最旧任务的交付物落在列表最底部，看起来像最新产出。
        insertMessagesByTime([{
          id: `loaded-task-${taskId}`,
          role: 'assistant',
          type: 'agent',
          content: `${completionHeadline({ ...task, id: taskId })}\n\n${summarizeTaskOutput(taskOutput)}`,
          timestamp: task.completedAt || task.updatedAt || task.createdAt || new Date().toISOString(),
          agentId,
          agentName: task.agentName || agentId,
          agentIcon: getAgentEmoji(agentId || 'unknown'),
          isStreaming: false,
          artifacts: taskArtifacts.length > 0 ? taskArtifacts : undefined,
        }])
        // 恢复该任务的过程时间线（门禁/审核/修复），否则用户只看到「任务完成 + 最终产出」
        await restoreTaskTimeline(taskId, agentId)
        loadedCount++
      }
      console.log(`[History] loadRecentTaskResults 加载了 ${loadedCount} 个最近完成任务结果`)
    } catch (err) {
      console.warn('[History] loadRecentTaskResults 失败:', err)
    }
  }

  async function createTask(
    agentId: string,
    input: string,
    files?: { kbType?: string; filename?: string; name?: string; content?: string; base64?: string }[],
    options?: {
      source?: 'step' | 'workflow'
      type?: string
      intentDriven?: boolean
      /** 自动新建会话（2026-11-25 · 对话改造第三步）。默认开启 */
      newSession?: boolean
    }
  ) {
    console.log('[Store] createTask called:', { agentId, intentDriven: !!options?.intentDriven, input: input.substring(0, 50), filesCount: files?.length || 0 })
    try {
      // 默认每个新任务开一个会话：用户无感，但产物从此有地方沉淀，
      // 「任务列表 → 按会话看」才有内容可看。传 newSession:false 可关闭。
      const withSession = { ...options, newSession: options?.newSession !== false }
      const res = await taskApi.create(agentId, input, files, withSession)
      console.log('[Store] createTask result:', res)
      if (res.success && res.task) {
        const sid = (res as any).sessionId || (res.task as any).sessionId || ''
        // 会话记在实际执行的智能体名下（intentDriven 时可能不是下拉框选的那个）
        const actualAgent = (res.task as any).agentId || (res.task as any).agent || agentId
        if (sid) setActiveSessionId(sid, actualAgent)
        tasks.value.unshift(res.task)
        addMessage({
          id: Date.now().toString(),
          role: 'system',
          type: 'system',
          content: `任务已创建: ${res.task.id}`,
          timestamp: new Date().toISOString()
        })
        // 启动 SSE 断线兜底：轮询拉取交付物，确保聊天面板必现交付物卡片
        ensureTaskDeliverable(res.task.id, agentId).catch((err) =>
          console.warn('[Store] 交付物轮询兜底异常:', err)
        )
        return res.task
      } else {
        console.error('[Store] createTask failed:', res.error)
        // 意图识别不准：后端返回 409 + 3 个候选，需要用户确认后重新提交。
        // 这种情况不是失败，要走专门的交互（弹窗选类型），不能当错误提示。
        if (res.code === 'INTENT_CONFIRM_REQUIRED') {
          throw {
            code: 'INTENT_CONFIRM_REQUIRED',
            message: res.message || res.error || '需要确认任务类型',
            status: 409,
            candidates: res.details?.candidates || [],
            actionKind: res.details?.actionKind,
          }
        }
        // 用户任务串行锁冲突：走 TASK_CONFLICT 提示（等上一个任务收尾），
        // 不要退化成「任务创建失败」的红框报错
        if (res.code === 'TASK_CONFLICT') {
          throw {
            code: 'TASK_CONFLICT',
            message: res.message || res.error || '同一用户同一时间只能执行一个任务',
            status: 409,
          }
        }
        // 抛出真实后端错误,供调用方展示具体失败原因(而非笼统的"请确认已登录")
        throw { code: res.code || 'CREATE_FAILED', message: res.message || res.error || '任务创建失败', status: 500 }
      }
    } catch (error: any) {
      console.error('[Store] createTask error:', error)
      // 意图待确认必须先判，再判任务锁冲突（2026-12-04 修）
      //
      // 上面抛出的 INTENT_CONFIRM_REQUIRED 自带 status=409，
      // 原来的「409 一律改写成 TASK_CONFLICT」把它吃掉了 ——
      // DashboardView 里 `err.code === 'INTENT_CONFIRM_REQUIRED'` 的候选弹窗分支
      // 永远不执行，用户看到的是「同一用户同一时间只能执行一个任务」这种误导文案，
      // 输入与附件还被清空。这里先把意图确认原样抛出。
      if (error?.code === 'INTENT_CONFIRM_REQUIRED') {
        throw error
      }
      // 如果是后端返回的 409 冲突错误，抛出自定义错误供调用方处理
      if (error?.status === 409 || error?.code === 'TASK_CONFLICT') {
        const errMsg = error?.error || error?.message || '同一用户同一时间只能执行一个任务'
        throw { code: 'TASK_CONFLICT', message: errMsg, status: 409 }
      }
      // 非 409:原样向上抛。此前在此 return null 会把上面抛出的真实后端错误吞掉,
      // 导致前端只能显示笼统的"网络异常或会话已过期",掩盖真实原因。
      throw error
    }
  }

  // 添加消息
  function addMessage(message: ChatMessage) {
    messages.value.push(message)
  }

  // 清空消息
  function clearMessages() {
    messages.value = []
  }

  // 设置当前智能体（自动保存/恢复消息）
  function setCurrentAgent(agent: Agent | null) {
    // 保存当前智能体的消息
    if (currentAgent.value) {
      messagesByAgent.value[currentAgent.value.id] = [...messages.value]
    }
    
    currentAgent.value = agent
    
    // 恢复新智能体的消息（如果有）
    if (agent) {
      const savedMessages = messagesByAgent.value[agent.id]
      if (savedMessages && savedMessages.length > 0) {
        messages.value = savedMessages
      } else {
        messages.value = []
      }
    } else {
      messages.value = []
    }
  }
  
  // 清除指定智能体的消息
  function clearMessagesForAgent(agentId: string) {
    delete messagesByAgent.value[agentId]
    if (currentAgent.value?.id === agentId) {
      messages.value = []
    }
  }
  
  // 清除所有消息
  function clearAllMessages() {
    messages.value = []
    messagesByAgent.value = {}
  }

  // 设置 WebSocket 连接状态
  function setWsConnected(connected: boolean) {
    wsConnected.value = connected
  }

  // ==================== 实时事件处理 ====================
  function addRealtimeLog(event: Omit<RealtimeEvent, 'id'>) {
    const newEvent: RealtimeEvent = {
      ...event,
      id: Date.now().toString()
    }
    realtimeLogs.value.unshift(newEvent)
    // 最多保留 100 条日志
    if (realtimeLogs.value.length > 100) {
      realtimeLogs.value = realtimeLogs.value.slice(0, 100)
    }
  }

  // 连接 SSE 并处理实时事件
  let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null
  function connectRealtimeEvents() {
    if (eventSource) {
      eventSource.close()
    }
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer)
      sseReconnectTimer = null
    }

    const authToken = token.value
    if (!authToken) {
      console.warn('[SSE] No auth token available, skipping connection')
      // 只在仍登录时重试，避免登出后无限自旋
      sseReconnectTimer = setTimeout(() => {
        if (user.value) connectRealtimeEvents()
      }, 5000)
      return
    }
    eventSource = new EventSource('/api/events?token=' + encodeURIComponent(authToken))

    eventSource.onopen = () => {
      console.log('[SSE] Connected to realtime events')
      wsConnected.value = true
    }

    eventSource.onmessage = (e) => {
      let data: any = null
      try {
        data = JSON.parse(e.data)
        // agent_stream_chunk 流式块太多，只输出到控制台作为日志，不刷屏
        if (data.type !== 'agent_stream_chunk') {
          console.log('[SSE] Received event:', data.type, data, 'lastEventId=', e.lastEventId)
        }
        handleRealtimeEvent(data)
      } catch (err) {
        console.error('[SSE] Parse error:', err)
        // 单条事件处理失败不能静默丢弃（2026-12-04）
        //
        // 以前这里只打一条 console.error 就结束：任务完成事件一旦在这一步抛错，
        // 界面上不会有任何提示，用户看到的就是「跑完了但一点动静都没有」
        // （实测任务 45afdd3e：后端 [SSE-WRITE] MATCH ✅ 写成功、DB 里结果和
        //  3 个交付物齐全，前端却没有任何完成信息）。
        // 收尾事件必须留下可见痕迹，并按任务 id 主动兜底拉一次交付物。
        if (data && (data.type === 'task_completed' || data.type === 'task_review_passed')) {
          const fallbackId = data.task?.id || data.taskId
          if (fallbackId) {
            ensureTaskDeliverable(fallbackId, data.agentId || data.task?.agent || 'test-case-generator').catch(() => {})
          }
        }
      }
    }

    eventSource.onerror = (err) => {
      // 浏览器 EventSource 原生重连机制:断开后会自动重连,并自动带 Last-Event-ID 头
      // 后端会从 Last-Event-ID 重放断开期间的事件,这样不会丢消息
      // 不要再用 setTimeout 自定义重连,否则会创建新连接但丢 Last-Event-ID
      console.warn('[SSE] Connection error, browser will auto-reconnect with Last-Event-ID', err)
      wsConnected.value = false
      // 仅在 user 登出后手动关闭,防止 401 后死循环
      if (!user.value) {
        eventSource?.close()
        eventSource = null
      }
    }
  }

  // 处理实时事件
  function handleRealtimeEvent(data: any) {
    const timestamp = new Date().toISOString()
    /**
     * 消息时间戳必须用**事件真实发生时间**，不是前端收到的时间（2026-12-08）
     *
     * 原来 25 个分支全部写 `timestamp: new Date().toISOString()`，即「浏览器解析
     * 这条 SSE 帧的时刻」。这在三种情况下会明显错位：
     *   ① 长任务里事件在浏览器主线程排队（流式 chunk 刷屏时），队列解压后
     *      一批消息的时间戳会挤在同一秒；
     *   ② 断线重连时后端按 Last-Event-ID 重放历史事件，全部显示成「刚刚」；
     *   ③ 打开历史任务重放时间线，实时消息时间与重放消息时间口径不一致，
     *      排序就会错乱（insertMessagesByTime 依据这个字段）。
     * 后端每条事件都带 `timestamp`（broadcast 时打的 ISO），优先用它；
     * 没有则退回 data.createdAt，最后才用接收时间。
     */
    const eventTime = data?.timestamp || data?.createdAt || timestamp
    let message = ''
    let status: RealtimeEvent['status'] = 'info'

    // ===== 多用户隔离：所有用户（含管理员）只接收属于自己的任务级事件，防止会话串扰 =====
    const currentUser = user.value
    if (currentUser?.id) {
      const evtUserId = data.task?.userId || data.userId || data.targetUserId
      console.log('[ISO-FRONT] evtUserId=', evtUserId, 'currentUser.id=', currentUser.id, 'type=', data.type, 'match=', evtUserId === currentUser.id)
      if (evtUserId && evtUserId !== currentUser.id) {
        console.log('[ISO-FRONT] 丢弃事件，不属于当前用户')
        return
      }
    }

    // ===== 重构后：事件归属判定 =====
    // 规则：
    //   - 安全测试（wfId 以 security- 开头）→ Dashboard（messages）
    //   - 普通 workflow 事件、任务级事件、流式事件 → WorkflowView（workflowMessages）
    //   - 纯任务管理事件（task_created/completed、kb_*）→ TasksView 全局
    const wfId = data.workflowId || data.task?.workflowId
    // 归属判定：
    //   - security- 工作流 → Dashboard（messages）
    //   - 带非 security 的 workflowId 的真实工作流 → WorkflowView（workflowMessages）
    //   - 普通单任务（无 workflowId）→ Dashboard（messages）  ← 04a2df4 重构把默认错写成 'workflow'，导致 Dashboard 面板收不到普通任务输出
    const isSecurityWorkflow = typeof wfId === 'string' && wfId.startsWith('security-')
    const panel: 'dashboard' | 'workflow' = (wfId && !isSecurityWorkflow) ? 'workflow' : 'dashboard'

    /**
     * 事件 → 消息 id（2026-11-11）
     *
     * 每条 SSE 事件后端都会带回 `_eid`（全局递增、永不重复）。用它做消息 id 的
     * 唯一后缀，可以一次性解决所有「跨轮次 id 冲突」：
     *   - case_quality_gate 的 round 在每次重试里都从 1 开始，
     *     三轮下来 `case-gate-<taskId>-1` 完全相同 → v-for :key 冲突 → 后两轮渲染不出来；
     *   - reviewer_started/completed 同理会按轮次重复。
     * 没有 `_eid` 时（WebSocket 老路径 / 单测）退回时间戳+随机，同样不会撞。
     */
    const eventMsgId = (prefix: string, extra?: string | number) => {
      const eid = (data as any)?._eid
      const uniq = eid != null ? `e${eid}` : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      return extra != null ? `${prefix}-${uniq}-${extra}` : `${prefix}-${uniq}`
    }

    // 面板写入 helper（先定义后调用，避免 TS hoisting 报错）
    const writeMsg = (msg: ChatMessage) => {
      if (panel === 'workflow') workflowMessages.value.push(msg)
      else messages.value.push(msg)
    }

    // 性能测试专属阶段事件文案（perf-wf- 走 Dashboard，workflowId 直接判断，不依赖 panel）
    if ((data.workflowId?.startsWith('perf-wf-') || data.workflowId?.startsWith('perf-single-')) && (data.type === 'workflow_stage_started' || data.type === 'workflow_stage_completed' || data.type === 'workflow_completed' || data.type === 'workflow_complete' || data.type === 'workflow_error' || data.type === 'workflow_failed')) {
      const id = `perf-stage-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`
      let content = ''
      let artifacts = undefined
      
      if (data.type === 'workflow_stage_started') {
        content = `性能测试阶段开始: ${data.stage || '执行阶段'}`
      } else if (data.type === 'workflow_stage_completed') {
        const statusText = data.success === false ? '阶段失败' : '阶段完成'
        content = `${statusText}: ${data.stage || '执行阶段'}`

        // 【修复】优先使用后端落盘的三格式文件交付物(md/docx/xlsx,带真实 downloadUrl)
        if (data.artifacts && data.artifacts.length > 0) {
          artifacts = data.artifacts
          content += `\n\n交付物（${data.artifacts.length}个,含 md/docx/xlsx）: ${data.artifacts.map((a: any) => a.name).join(', ')}`
        } else {
          // 兜底：从流式文本里抽取 code/report 交付物(纯文本,无文件下载)
          const output = data.result?.text || data.result?.content || ''
          const allArtifacts = extractArtifacts(output)
          const codeArtifacts = allArtifacts.filter((a: any) => a.type === 'code')
          const reportArtifacts = allArtifacts.filter((a: any) => a.type === 'report')
          // 性能测试各阶段交付物名称前缀（按阶段语义划分）
          const stage = data.stage || ''
          const stagePrefix = stage.includes('脚本') || stage.includes('实现') ? '性能测试脚本'
            : stage.includes('报告') ? '性能测试报告'
            : stage.includes('瓶颈') || stage.includes('结果分析') ? '性能瓶颈分析'
            : stage.includes('执行') ? '性能测试结果'
            : '性能测试交付物'

          if (codeArtifacts.length > 0 || reportArtifacts.length > 0) {
            const renamedArtifacts = [
              ...codeArtifacts.map((a: any, i: number) => ({
                ...a,
                id: `code-${id}-${i}`,
                name: i === 0 ? `${stagePrefix}.${getExtension(a.contentType?.split('/')[1] || 'txt')}` : `${stagePrefix}_${i + 1}.${getExtension(a.contentType?.split('/')[1] || 'txt')}`,
              })),
              ...reportArtifacts.map((a: any, i: number) => ({
                ...a,
                id: `report-${id}-${i}`,
                name: i === 0 ? `${stagePrefix}报告.md` : `${stagePrefix}报告_${i + 1}.md`,
              })),
            ]
            artifacts = renamedArtifacts
            content += `\n\n交付物（${renamedArtifacts.length}个）: ${renamedArtifacts.map((a: any) => a.name).join(', ')}`
          } else if (output && output.length > 50) {
            // 无结构化交付物但有输出内容，包装为 markdown 报告交付物
            const reportName = `${stagePrefix}报告.md`
            artifacts = [{
              id: `report-${id}-0`,
              type: 'report',
              contentType: 'text/markdown',
              name: reportName,
              content: output,
              createdAt: new Date().toISOString(),
            }]
            content += `\n\n交付物（1个）: ${reportName}`
          }
        }
      } else if (data.type === 'workflow_error' || data.type === 'workflow_failed') {
        content = `性能测试工作流失败: ${data.error || data.stage || '未知错误'}`
      } else {
        content = `性能测试工作流执行完毕`
        // 【修复】完整工作流完成时携带后端落盘的三格式交付物(md/docx/xlsx)
        if (data.artifacts && data.artifacts.length > 0) {
          artifacts = data.artifacts
          content += `\n\n交付物（${data.artifacts.length}个,含 md/docx/xlsx）: ${data.artifacts.map((a: any) => a.name).join(', ')}`
        }
      }
      
      // 性能测试统一写到 Dashboard messages；同时写入 workflowMessages 以便持久化历史（PerfTestExecutor 重进时回显）
      const perfMsg: ChatMessage = {
        id,
        role: 'assistant',
        type: 'system',
        content,
        timestamp: eventTime,
        artifacts,
        workflowId: data.workflowId,
      }
      messages.value.push(perfMsg)
      workflowMessages.value.push({ ...perfMsg })
      return
    }

    // 安全测试专属阶段事件文案（security- 走 Dashboard）
    if ((panel === 'dashboard' || data.workflowId?.startsWith('sec-single-')) && (data.type === 'workflow_stage_started' || data.type === 'workflow_stage_completed' || data.type === 'workflow_completed' || data.type === 'workflow_complete' || data.type === 'workflow_error' || data.type === 'workflow_failed')) {
      const id = `sec-stage-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`
      let content = ''
      let artifacts = undefined
      
      if (data.type === 'workflow_stage_started') {
        content = `安全测试阶段开始: ${data.stage || '执行阶段'}`
      } else if (data.type === 'workflow_stage_completed') {
        const statusText = data.success === false ? '阶段失败' : '阶段完成'
        content = `${statusText}: ${data.stage || '执行阶段'}`

        // 【修复】优先使用后端落盘的三格式文件交付物(md/docx/xlsx,带真实 downloadUrl)
        if (data.artifacts && data.artifacts.length > 0) {
          artifacts = data.artifacts
          content += `\n\n交付物（${data.artifacts.length}个,含 md/docx/xlsx）: ${data.artifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
        } else {
          // 兜底：从流式文本里抽取 code/report 交付物
          const output = data.result?.text || data.result?.content || ''
          const allArtifacts = extractArtifacts(output)
          const codeArtifacts = allArtifacts.filter((a: any) => a.type === 'code')
          const reportArtifacts = allArtifacts.filter((a: any) => a.type === 'report')
          if (codeArtifacts.length > 0 || reportArtifacts.length > 0) {
            artifacts = [...codeArtifacts, ...reportArtifacts]
            content += `\n\n交付物（${artifacts.length}个）: ${artifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
          }
        }
      } else if (data.type === 'workflow_error' || data.type === 'workflow_failed') {
        content = `安全测试工作流失败: ${data.error || data.stage || '未知错误'}`
      } else {
        content = `安全测试工作流执行完毕`
        // 【修复】完整工作流完成时携带后端落盘的三格式交付物(md/docx/xlsx)
        if (data.artifacts && data.artifacts.length > 0) {
          artifacts = data.artifacts
          content += `\n\n交付物（${data.artifacts.length}个,含 md/docx/xlsx）: ${data.artifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
        }
      }
      
      messages.value.push({
        id,
        role: 'assistant',
        type: 'system',
        content,
        timestamp: eventTime,
        artifacts,
        workflowId: data.workflowId,
      })
      return
    }

    // 普通 workflow 阶段事件（走 WorkflowView，panel='workflow' 时已由 writeMsg 处理）

    switch (data.type) {
      case 'connected':
        // 连接成功，不添加日志
        wsConnected.value = true
        return

      case 'chat_message':
        // 后端推送的 ChatMessage，直接加入消息列表供 DashboardChatPanel 显示
        if (data.data && data.data.role && data.data.content) {
          // 去重（2026-11-19）：对话轮次里流式链路已经创建了一条 assistant 消息并累积了内容，
          // 末尾 chat_message 再推一次全文会造成「同一份修订显示两遍」。
          // 内容一致时只把流式消息收尾，不再追加新消息。
          const incoming = String(data.data.content)
          if (data.data.role === 'assistant') {
            const dup = [...messages.value].reverse().find(
              (m) => m.role === 'assistant' && String(m.content || '').trim() === incoming.trim(),
            )
            if (dup) {
              dup.isStreaming = false
              if (data.data.versionLabel) dup.versionLabel = data.data.versionLabel
              // 执行模式与落地结果也要补到流式那条消息上，否则用户看不到「只改了哪几条」
              if (data.data.intentMode) dup.intentMode = data.data.intentMode
              if (data.data.intentLabel) dup.intentLabel = data.data.intentLabel
              if (data.data.intentNote) dup.intentNote = data.data.intentNote
              // 交付物卡片必须补上（2026-11-23）：
              // 流式消息先建、chat_message 后到，内容一致就在这里收尾。
              // 原来没补 artifacts，结果「对话改完交付物」界面上只有一大段文字、
              // 没有可下载的 md/docx/xlsx 卡片，用户以为没输出交付物。
              if (Array.isArray(data.data.artifacts) && data.data.artifacts.length) {
                dup.artifacts = data.data.artifacts
              }
              return
            }
          }
          writeMsg(data.data)
        }
        return

      case 'agent_output':
        // 智能体流式输出：实时追加/更新 assistant 消息，DashboardChatPanel 会渲染 messages
        if (data.agentId && data.fullContent !== undefined) {
          const lastMsg = messages.value[messages.value.length - 1]
          if (lastMsg && lastMsg.role === 'assistant') {
            // 更新最后一条 assistant 消息（流式追加效果）
            lastMsg.content = data.fullContent
          } else {
            // 新建 assistant 消息
            writeMsg({
              id: `agent-${Date.now()}`,
              role: 'assistant',
              type: 'agent',
              content: data.fullContent || '',
              timestamp: eventTime,
              agentId: data.agentId,
              thinking: [],
              isStreaming: false,
            })
          }
        }
        return

      case 'case_quality_gate':
        // 用例确定性门禁结果（2026-11-06 阶段二）：让分步测试页能实时看到可用率
        //
        // 「未达标」必须说清是哪一项没过（2026-11-25）：
        // 实测任务 b9bd13ec 界面上显示「241/242 条可用（99.6%）未达标」，
        // 用户看到的是自相矛盾——可用率 99.6% 远高于 87% 阈值却说未达标。
        // 真实原因是另一项（反编造检查）没过，但界面只显示了可用率。
        // 这里把具体未过项拼进文案，避免同样的困惑。
        {
          const failedParts = []
          if (data.usabilityPass === false) failedParts.push('可用率')
          if (data.dimensionPass === false) failedParts.push('维度覆盖')
          if (data.quantityPass === false) failedParts.push('数量自相矛盾')
          if (data.inventionPass === false) failedParts.push('疑似编造标识符')
          if (data.constraintPass === false) failedParts.push('约束值无需求依据')
          // 后端 summary 里已经带了「但整体未达标（未过项：…）」时不再重复列一遍
          // （2026-12-11：同一条消息里上下两处都说未过项，读起来像复读）
          const summaryHasChecks = /未过项/.test(String(data.summary || ''))
          const reason = !data.pass && failedParts.length && !summaryHasChecks
            ? `（未过项：${failedParts.join('、')}）`
            : ''
          message = `用例质量检查：${data.usable}/${data.total} 条可用（${(Number(data.usabilityRate || 0) * 100).toFixed(1)}%）${data.pass ? '达标' : `未达标${reason}`}`
          status = data.pass ? 'success' : 'warning'
        }
        writeMsg({
          id: eventMsgId('case-gate', data.round || 1),
          role: 'assistant',
          type: 'agent',
          agentName: '用例质量门禁',
          content: `${message}${data.summary ? `\n\n${data.summary}` : ''}`,
          timestamp: eventTime,
        })
        realtimeCaseQuality.value = data
        break

      case 'case_quality_repair':
        // polish=true 表示已达标后的收尾打磨，与「不达标修复」区分开
        message = data.polish
          ? `已达标，收尾打磨剩余 ${data.issues || 0} 条用例`
          : `正在定向修复 ${data.issues || 0} 条问题用例（第 ${data.round || 1} 轮）`
        status = 'info'
        writeMsg({
          id: eventMsgId('case-repair', data.round || 1),
          role: 'assistant',
          type: 'agent',
          agentName: '用例质量门禁',
          content: message,
          timestamp: eventTime,
        })
        break

      case 'rule_quality_gate':
        // 按智能体的确定性规则检查（阶段四）：需求分析/方案/执行/缺陷/报告等
        message = `${data.agentId} 确定性检查：得分 ${(Number(data.rate || 0) * 100).toFixed(1)}%，${data.pass ? '通过' : '未通过'}`
        status = data.pass ? 'success' : 'warning'
        writeMsg({
          id: eventMsgId('rule-gate'),
          role: 'assistant',
          type: 'agent',
          agentName: '交付物质量检查',
          content: `${message}${Array.isArray(data.issues) && data.issues.length ? `\n\n问题：${data.issues.join('；')}` : ''}`,
          timestamp: eventTime,
        })
        break

      case 'step_review_completed':
        // 原生工作流每阶段审核结果
        message = `「${data.stage || '阶段'}」审核：${(data.scores || []).join(', ') || '无有效评分'}，${data.passed ? '通过' : '未通过'}`
        status = data.passed ? 'success' : 'warning'
        writeMsg({
          id: `step-review-${data.workflowId || Date.now()}-${data.stage || ''}`,
          role: 'assistant',
          type: 'agent',
          agentName: 'AI质量审核',
          content: message,
          timestamp: eventTime,
        })
        break

      case 'agent_skill_result':
        // 智能体通过工具调用真正执行了 skill（如 ui/api-test-tool-invoker），回传结构化结果。
        // 2026-11-19：过去只把它塞进 realtimeSkillResult（仅测试运行器消费），聊天面板里
        // 完全看不到工具执行结论。这里补一条自然语言摘要，**不贴 JSON**。
        {
          realtimeSkillResult.value = data
          const skillId = data.skillId || data.skill || ''
          const summaryText = summarizeToolResult(skillId, data.result ?? data.resultPayload ?? data)
          if (summaryText) {
            writeMsg({
              id: eventMsgId('skill-result', skillId),
              role: 'assistant',
              type: 'agent',
              agentName: `${skillLabel(skillId)} · 执行结果`,
              content: summaryText,
              timestamp: eventTime,
            })
          }
        }
        return

      case 'task_created':
        message = `任务已创建: ${data.task?.id || 'unknown'}`
        status = 'info'
        if (data.task) {
          tasks.value.unshift(data.task)
        }
        break

      case 'agent_rejected':
        // Agent 输入物校验未通过，提示用户补充输入
        writeMsg({
          id: `agent-rejected-${data.taskId}`,
          role: 'system',
          type: 'system',
          content: `智能体 [${data.agentId || '未知'}] 拒绝执行：${data.reason || data.message || '输入物不足'}\n${data.description ? `\n补充建议：${data.description}` : ''}\n\n请在下方输入补充信息后重新提交。`,
          timestamp: eventTime,
        })
        break

      /**
       * 任务开始 / 进行中必须写进面板（2026-12-08）
       *
       * 这两个分支原来只给局部变量 message 赋值，而 message 的唯一消费方是
       * realtimeLogs —— 那个数组在整个前端**没有任何组件渲染**（grep 零命中）。
       * 结果：后端明明发了「正在分析任务」「正在加载专业Skills」「已按审核意见
       * 局部改写，N 条用例」，Dashboard 面板上一条都看不到。
       * 用户点的任务从创建到出结果之间界面完全静止，只能靠流式文本判断——
       * 这就是「实时信息输出有问题」的主要体感来源。
       *
       * 现在写入面板，并用 eventMsgId 保证同一次事件不会因 id 撞车而丢更新。
       */
      case 'task_started': {
        message = `任务开始执行: ${data.taskId}`
        status = 'info'
        writeMsg({
          id: eventMsgId('task-started', data.taskId),
          role: 'assistant',
          type: 'system',
          content: `▶ 任务开始执行${data.agentName ? `（${data.agentName}）` : ''}`,
          timestamp: data.timestamp || timestamp,
        })
        break
      }

      case 'task_progress': {
        message = `进度更新: ${data.message || data.taskId}`
        status = 'info'
        // 更新任务列表中的进度
        if (data.taskId) {
          const task = tasks.value.find(t => t.id === data.taskId)
          if (task) {
            // 审核中（reviewing）比「执行中」更准确，不能被普通进度事件打回去
            // （2026-12-16：重试修复期间会发 task_progress，原先把 reviewing 覆盖成 running）
            if (task.status !== 'reviewing') task.status = 'running'
            task.progress = data.progress
          }
        }
        // 有可读文案就写进面板；纯进度百分比（如 chunk 计数）不刷屏
        const progressText = String(data.message || '').trim()
        if (progressText) {
          writeMsg({
            id: eventMsgId('task-progress', data.taskId),
            role: 'assistant',
            type: 'system',
            content: progressText,
            timestamp: data.timestamp || timestamp,
          })
        }
        break
      }

      /**
       * 本机运行状态（2026-12-01）
       *
       * 「等待领取 → 执行中 → 完成/中断」都在同一条任务上推进。
       * 任务的最终结果仍由 task_completed / task_error 收尾（后端两条都会发），
       * 这里只负责中间态——否则点完「本机运行」到出结果之间界面上什么都不动，
       * 用户无法判断电脑到底有没有在跑。
       */
      case 'local_run_status': {
        message = `本机运行：${data.message || data.status || ''}`
        status = data.status === 'interrupted' || data.status === 'failed' ? 'error' : 'info'
        if (data.taskId) {
          const task = tasks.value.find(t => t.id === data.taskId)
          if (task) {
            if (['queued', 'claimed', 'running'].includes(data.status)) {
              task.status = 'running'
            }
            ;(task as any).localRun = {
              ...((task as any).localRun || {}),
              id: data.runId,
              status: data.status,
              verdict: data.verdict ?? (task as any).localRun?.verdict ?? null,
            }
          }
        }
        // 只把用户需要知道的状态写进对话流：running 会由 task_completed 收尾，
        // 每条状态都写会把报告淹掉。
        if (data.status === 'queued' || data.status === 'interrupted') {
          writeMsg({
            id: `local-run-status-${data.runId}-${data.status}`,
            role: 'system',
            type: 'system',
            content: data.status === 'queued'
              ? `任务已提交到本机，等待 Runner 领取（运行 ${data.runId}）。`
              : `执行中断：${data.message || '本机未在租约时间内续租'}。可在「本机运行」重新发起。`,
            timestamp: eventTime,
          })
        }
        break
      }

      case 'task_interaction':
        message = `[${data.agentId}] ${data.message || '交互中'} `
        status = 'info'
        break

      case 'reviewer_started':
        // 与流水线页一致：🛡️ AI质量审核-X 开始审核（第X/3个）
        // 【必带 attempt】id 里必须含轮次：三轮审核的 reviewerIndex 相同，
        // 只用 taskId+index 会让第二轮第三轮的消息 id 与第一轮重复，
        // v-for :key 冲突后 DOM 复用，看起来就像「一次都没重试」。
        {
          const attemptNo = Number(data.attempt ?? 0) + 1
          const roundTag = attemptNo > 1 ? `（第 ${attemptNo} 轮）` : ''
          message = `${data.reviewerName || data.reviewerId} 开始审核${roundTag}（第${data.reviewerIndex}/${data.totalReviewers}个）`
          status = 'info'
          writeMsg({
            id: eventMsgId('reviewer-started', `${data.attempt ?? 0}-${data.reviewerIndex}`),
            role: 'assistant',
            type: 'agent',
            agentName: data.reviewerName || data.reviewerId,
            content: message,
            timestamp: eventTime,
          })
        }
        break

      case 'reviewer_heartbeat': {
        // 审核员单次调用实测 2~13 分钟（含网络重试），期间没有任何事件。
        // 心跳沿用同一条消息（同 reviewerIndex+attempt），只更新内容，不刷屏。
        const hbId = `reviewer-heartbeat-${data.taskId || ''}-a${data.attempt ?? 0}-${data.reviewerIndex}`
        const hbContent = `${data.reviewerName || data.reviewerId} 仍在审核（第${data.reviewerIndex}/${data.totalReviewers}个，已 ${Math.round((data.elapsedSec || 0))} 秒）`
        const existingHb = messages.value.find(m => m.id === hbId)
        if (existingHb) {
          existingHb.content = hbContent
          existingHb.timestamp = new Date().toISOString()
        } else {
          writeMsg({
            id: hbId,
            role: 'assistant',
            type: 'agent',
            agentName: data.reviewerName || data.reviewerId,
            content: hbContent,
            timestamp: eventTime,
            isStreaming: true,
          })
        }
        return
      }

      case 'case_quality_repair_progress': {
        const pId = `repair-progress-${data.taskId || ''}-${data.round || 1}`
        const pContent = `${data.message || '定向修复进行中'}${data.failedBatches ? `，${data.failedBatches} 批失败` : ''}`
        const existingP = messages.value.find(m => m.id === pId)
        if (existingP) {
          existingP.content = pContent
          existingP.timestamp = new Date().toISOString()
        } else {
          writeMsg({
            id: pId,
            role: 'assistant',
            type: 'agent',
            agentName: '用例质量门禁',
            content: pContent,
            timestamp: eventTime,
            isStreaming: true,
          })
        }
        return
      }

      case 'review_repair_progress': {
        // 审核重试后的外科式定点修复（2026-12-16）：按轮次一条消息原地更新，
        // 避免 2~4 分钟完全静默让用户以为任务卡死在 reviewing。
        const rpId = `review-repair-progress-${data.taskId || ''}-a${data.attempt ?? 0}`
        const rpContent = `${data.message || '定点修复进行中'}${data.failedBatches ? `（累计 ${data.failedBatches} 批失败）` : ''}`
        const existingRp = messages.value.find(m => m.id === rpId)
        if (existingRp) {
          existingRp.content = rpContent
          existingRp.timestamp = new Date().toISOString()
        } else {
          writeMsg({
            id: rpId,
            role: 'assistant',
            type: 'agent',
            agentName: 'AI质量审核',
            content: rpContent,
            timestamp: eventTime,
            isStreaming: true,
          })
        }
        return
      }

      case 'reviewer_completed':
        // 与流水线页一致：🛡️ AI质量审核-X 审核完成（XX分 ✅）+ 产出物预览代码块
        {
          // score=0 且带 error：审核自身没跑起来，不是「模型认真审了给 0 分」。
          // 与时间线重放（timelineEventToMessage）保持同一文案口径。
          const reviewerFailed = !data.score && (data.error || data.parseOk === false)
          // 单个审核员只报「评分是否达到 80」，不作交付物结论——
          // 任务级结论由「门禁 + 三人问题并集 + major 密度」判定，两套口径不同。
          const vetoMark = reviewerFailed
            ? '未跑出结果'
            : (data.veto ? '一票否决' : (Number(data.score) >= 80 ? '评分达标' : '评分偏低'))
          const now = new Date().toISOString()
          // 审核输出转自然语言（2026-11-19）：后端返回的是 score/dimensions/issues 结构，
          // 过去原样贴成 JSON 代码块，用户要自己找分数、数问题，可读性很差。
          // 现在转成中文摘要（分数+五维+主要问题），完整 JSON 仍作为可下载交付物保留。
          const rawOutput = data.output != null ? data.output : (data.reason || '')
          const reviewSummaryText = rawOutput && String(rawOutput).trim()
            ? summarizeReviewOutput(rawOutput, { maxIssues: 5 })
            : ''
          const outputPreview = reviewSummaryText
            ? `\n\n**审核意见：**\n${reviewSummaryText}`
            : ''
          const completedAttempt = Number(data.attempt ?? 0) + 1
          const completedRoundTag = completedAttempt > 1 ? `第 ${completedAttempt} 轮 · ` : ''
          writeMsg({
            id: eventMsgId('reviewer-completed', `${data.attempt ?? 0}-${data.reviewerIndex}`),
            role: 'assistant',
            type: 'agent',
            agentName: data.reviewerName || data.reviewerId,
            content: `${data.reviewerName || data.reviewerId} 审核完成（${completedRoundTag}${data.score}分 ${vetoMark}）${outputPreview}`,
            timestamp: now,
            // 审核员的原始 JSON **不是**用户交付物（2026-12-01 修）
            //
            // 这里原来无条件挂一个 { name:'审核结果.json', type:'code' } 的卡片。
            // 每轮 3 个审核员各挂一个，两轮就是 6 张卡片，面板里全是「审核结果.json」，
            // 真正的交付物（需求分析报告 md/docx/xlsx）被挤到视野之外，
            // 用户看到的就是「输出完重试的结果就没动静了」（实测 f6dedead）。
            //
            // 审核意见已经由上面 summarizeReviewOutput 转成中文正文了，
            // 完整 JSON 属于内部评分数据，任务详情页的审核报告里能看，不需要进对话流。
            artifacts: undefined
          })
        }
        break

      case 'task_completed':
 message = ` 任务完成: ${data.task?.id || data.taskId}`
        status = 'success'
        // 【修复】兼容平铺结构：安全测试工作流的 task_completed 无 data.task（只有 taskId/status/result/userId），
        // 由后端同时下发 task 对象；这里再做一次平铺兜底，确保任何结构都能渲染到聊天面板
        const taskData = data.task || (data.taskId ? {
          id: data.taskId,
          status: data.status,
          result: data.result,
          output: data.output,
          userId: data.userId,
          agent: data.agentId || data.agent,
          agentName: data.agentName,
          artifacts: data.artifacts,
          // 平铺结构也要带上审核结论，否则收尾文案会误写成「完成」
          reviewVerdict: data.reviewVerdict,
          reviewPassed: data.reviewPassed,
          reviewStats: data.reviewStats,
        } : null)
        if (taskData) {
          const idx = tasks.value.findIndex(t => t.id === taskData.id)
          if (idx >= 0) {
            // 合并：保留已有 username（GET /api/tasks 拉的完整数据），用 SSE 数据补全其余字段
            tasks.value[idx] = { ...tasks.value[idx]!, ...taskData, username: taskData.username || tasks.value[idx]!.username }
          } else {
            // [FIX-USERNAME] 新行也要带用户名，否则任务列表"用户"列显示为空占位符
            tasks.value.unshift({ ...taskData, username: taskData.username || user.value?.name || null })
          }

          // 【串台修复-草案A】实时完成事件仅同步到当前选中智能体的对话流：
          // 其它智能体(如安全测试 scan-*)的任务完成时，不要混入当前智能体对话，避免"串台"。
          //
          // 2026-12-01 修：不能只按智能体判。一轮会话里各环节由不同智能体执行
          // （需求分析 test-requirement-analyzer → 用例 test-case-generator），
          // 用户面板里选中的是其中一个，于是**同会话其它环节的交付物被整条丢掉**。
          // 实测任务 04dd855d（需求分析，属会话 de1c6b2f）：文件已落盘 3 个、
          // 后端 task_completed 也带 artifacts 广播了，但面板里一个都看不到。
          // 判据改为「同一会话 OR 同一智能体」，两者满足其一即渲染。
          const taskAgent = taskData.agentId || taskData.agent
          const taskSession = (taskData as any).sessionId
          // 2026-12-16：会话按智能体分开查，只看「当前智能体」的活动会话，
          // 避免别的智能体的会话被当成同一个会话放行
          const activeSidForCurrent = currentAgent.value ? getActiveSessionId(currentAgent.value.id) : ''
          const sameSession = !!(activeSidForCurrent && taskSession && taskSession === activeSidForCurrent)
          if (!sameSession && currentAgent.value && taskAgent && taskAgent !== currentAgent.value.id) {
            // 实时渲染跳过，但仍要走轮询兜底：交付物必须能在面板里出现
            // （tasks.value 已在上面更新，任务列表也能看到；这里补聊天面板）
            ensureTaskDeliverable(taskData.id, taskAgent || currentAgent.value.id).catch(() => {})
            break
          }

          // 将任务输出和输出物同步到 messages，供聊天面板显示
          let taskOutput = taskData.output || ''
          if (!taskOutput && taskData.result) {
            taskOutput = typeof taskData.result === 'string' ? taskData.result : JSON.stringify(taskData.result)
          }
          const baseArtifacts = userFacingArtifacts(taskData.artifacts)
          // 前端兜底：服务端没交付物时，从输出里提取 markdown 报告，避免聊天面板空白
          const reportArtifacts = extractArtifacts(taskOutput).filter((a: any) => a.type === 'report')
          const taskArtifacts = baseArtifacts.length > 0 ? baseArtifacts : reportArtifacts
          const taskFailed = taskData.status === 'failed' || taskData.status === 'error' || !!taskData.error
          // 收尾文案必须带审核结论：审核未通过但已交付的任务（status=completed）
          // 如果只写「任务 xxx 完成」，用户会以为审核也过了（实测 5fc4d268）
          const completionHeader = completionHeadline(taskData)

          // 【Bug修复】覆盖已有的 agent 流式消息（agent_stream_start 创建的，content 只是流式累积的片段）：
          // 当流式中断、部分 chunk 丢失或 agent 未输出实际内容时，agent 消息只显示片段
          // （如"我先读取..."+ tool_call 文本而无后续完整报告）。任务完成时用 taskData.result 覆盖
          // 该 agent 消息的 content，保证用户看到完整报告，thinking/tool_call 累积保留。
          // 优先匹配“正在流式输出”的那条消息；否则会误覆盖历史任务的消息，
          // 导致当前任务的消息只剩 md（历史消息反而拿到新的 artifacts）。
          const streamAgentMsg = [...messages.value].reverse().find(m =>
            m.role === 'assistant' && m.type === 'agent' &&
            m.agentId === (taskData.agentId || taskData.agent) &&
            m.isStreaming === true &&
            m.id !== `task-output-${taskData.id}`
          ) || [...messages.value].reverse().find(m =>
            m.role === 'assistant' && m.type === 'agent' &&
            m.agentId === (taskData.agentId || taskData.agent) &&
            m.id !== `task-output-${taskData.id}`
          )
          // 【顺序修复 2026-12-09】「任务完成」必须排在审核结论之后
          //
          // 原来把 completionHeader 写进流式消息与交付物消息的正文头部。
          // 流式消息是 agent_stream_start 时创建的，位置在
          // 「审核开始 / 审核完成×3 / 审核通过」之前 —— 面板读起来就是
          // 「任务完成 → 审核结果」，用户以为审核发生在完成之后。
          // 现在：流式消息与交付物消息只承载正文和卡片，完成提示单独一条、
          // 在 task_review_passed 之后最后写入。
          const completionMsgId = `task-completed-${taskData.id}`

          // 流式消息：只覆盖为完整正文，不加完成前缀
          if (streamAgentMsg && taskOutput) {
            streamAgentMsg.content = summarizeTaskOutput(taskOutput)
            // 交付物卡片只挂在 task-output-<taskId> 上，避免同一份 md/docx/xlsx 出现两遍
            streamAgentMsg.artifacts = undefined
            if (streamAgentMsg.isStreaming) streamAgentMsg.isStreaming = false
          }

          const existingMsgId = `task-output-${taskData.id}`
          const existingMsg = messages.value.find(m => m.id === existingMsgId)
          const artifactMsgs = taskArtifacts.length > 0
            ? `\n\n输出物（${taskArtifacts.length}个）: ${taskArtifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
            : ''
          if (existingMsg) {
            // 这条可能是 task_review_passed 先建的（正文是「AI审核通过」），
            // 也可能是轮询兜底建的。审核结论绝不能被覆盖成「任务完成」；
            // 只有正文为空时才补摘要。
            existingMsg.artifacts = taskArtifacts.length > 0 ? taskArtifacts : existingMsg.artifacts
            if (!String(existingMsg.content || '').trim()) {
              existingMsg.content = `${summarizeTaskOutput(taskOutput)}${artifactMsgs}`
            }
          } else if (taskOutput || taskArtifacts.length > 0) {
            writeMsg({
              id: existingMsgId,
              role: 'assistant',
              type: 'agent',
              content: `${summarizeTaskOutput(taskOutput)}${artifactMsgs}`,
              timestamp: eventTime,
              agentId: taskData.agentId || taskData.agent,
              artifacts: taskArtifacts.length > 0 ? taskArtifacts : undefined,
            });
          }

          // 收尾提示：最后一条，确保排在审核结论之后
          const completionContent = `${completionHeader}${taskFailed && taskData.error ? `\n\n${String(taskData.error).slice(0, 800)}` : ''}`
          const existingCompletion = messages.value.find(m => m.id === completionMsgId)
          if (existingCompletion) {
            existingCompletion.content = completionContent
            existingCompletion.timestamp = eventTime
          } else {
            writeMsg({
              id: completionMsgId,
              role: 'assistant',
              type: 'agent',
              agentName: taskData.agentName || '任务',
              content: completionContent,
              timestamp: eventTime,
              agentId: taskData.agentId || taskData.agent,
            })
          }

        }
        break

      case 'task_review_exhausted':
        // 审核未通过，推送消息到聊天面板供用户看到原因
        const exhaustedReason = data.reason || data.message || '达到最大重试次数'
 message = ` AI审核未通过：${exhaustedReason}`
        status = 'error'
        writeMsg({
          id: `review-exhausted-${data.taskId}`,
          role: 'system',
          type: 'system',
          content: `任务 ${data.taskId} 审核未通过：${exhaustedReason}\n\n请检查输入内容是否充分或调整需求后重新提交。`,
          timestamp: eventTime,
        })
        if (data.taskId) {
          const idx = tasks.value.findIndex(t => t.id === data.taskId)
          if (idx >= 0) {
            const task = tasks.value[idx]!
            task.reviewResults = data.reviewResults
            task.reviewPassed = false
            task.reviewFailed = true
            task.reviewing = false
          }
        }
        // 【修复】审核未通过也展示脚本交付件(后端已在 task_review_exhausted 中保留 artifacts)
        const exhaustedArtifacts = userFacingArtifacts(data.artifacts)
        if (exhaustedArtifacts.length > 0) {
          const outId = `task-output-${data.taskId}`
          const existing = messages.value.find(m => m.id === outId)
          if (existing) {
            existing.artifacts = exhaustedArtifacts
 if (!existing.content.includes('')) {
 existing.content += `\n\n 已保留生成的脚本交付物(${exhaustedArtifacts.length}个): ${exhaustedArtifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
            }
          } else {
            writeMsg({
              id: outId,
              role: 'assistant',
              type: 'agent',
 content: ` AI 审核未通过,但已保留生成的脚本交付物(${exhaustedArtifacts.length}个): ${exhaustedArtifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`,
              timestamp: eventTime,
              artifacts: exhaustedArtifacts,
            })
          }
        }
        break
      case 'task_review_failed':
        // 本轮审核未通过。必须真正写进 messages：
        // 以前这里只给局部变量 message/status 赋值，唯一的消费方是 realtimeLogs，
        // 而 realtimeLogs 没有任何面板渲染 —— 于是「审核未通过」在界面上完全看不到。
        {
          const failedAttempt = Number(data.attempt ?? data.retry ?? 0) + 1
          const willRetry = data.willRetry !== false
          const maxRetries = Number(data.maxRetries) || 3
          const scoresText = Array.isArray(data.reviewResults)
            ? data.reviewResults.map((r: any) => `${r.reviewerName || r.reviewerId}: ${r.score}`).join('，')
            : ''
          message = willRetry
            ? `第 ${failedAttempt}/${maxRetries} 轮审核未通过，即将重新执行任务`
            : `第 ${failedAttempt}/${maxRetries} 轮审核未通过，重试次数已用尽`
          status = 'warning'
          writeMsg({
            id: eventMsgId('review-failed', data.attempt ?? data.retry ?? 0),
            role: 'system',
            type: 'system',
            content: `${message}${scoresText ? `\n\n本轮评分：${scoresText}` : ''}${data.reason ? `\n原因：${data.reason}` : ''}`,
            timestamp: eventTime,
          })
          if (data.taskId) {
            const idx = tasks.value.findIndex(t => t.id === data.taskId)
            if (idx >= 0) {
              const task = tasks.value[idx]!
              task.reviewResults = data.reviewResults
              task.reviewing = willRetry
            }
          }
        }
        break

      case 'task_review_started':
        message = `${data.agentName} 任务执行完成，开始 AI 质量审核（共 ${data.reviewerCount} 个审核智能体）`
        status = 'info'
        writeMsg({
          id: eventMsgId('review-started', data.attempt ?? 0),
          role: 'assistant',
          type: 'agent',
          agentName: 'AI质量审核',
          content: message,
          timestamp: eventTime,
        })
        if (data.taskId) {
          const idx = tasks.value.findIndex(t => t.id === data.taskId)
          if (idx >= 0) {
            const task = tasks.value[idx]!
            task.reviewing = true
          }
        }
        break

      case 'task_review_passed':
        // 2026-11-17 三态化：passed / passed_with_notes
        // passed_with_notes = 门禁客观达标、无 blocker，但审核有改进建议；
        // 交付物可用性与 passed 相同，界面必须写「已交付·附建议」而不是含糊的「通过」。
        //
        // 2026-12-04 补第三态：inconclusive = 三个审核员全部失败/超时，
        // 交付物已放行但**未经质量审核**。后端不再把它广播成 passed，
        // 这里也不能显示「审核通过」——否则「没审核」会被当成「审核过」。
        {
          const inconclusive = data.reviewVerdict === 'inconclusive'
          const withNotes = data.reviewVerdict === 'passed_with_notes'
          const noteCount = Number(data.improvedSuggestions) || 0
          message = inconclusive
            ? `交付物已生成，但审核未执行（审核服务异常）。评分：${data.reviewResults?.map((r: any) => r.score).join(', ') || '无'}`
            : withNotes
              ? `AI 审核已交付（附 ${noteCount} 条改进建议）！评分：${data.reviewResults?.map((r: any) => r.score).join(', ') || ''}`
              : `AI审核通过！评分：${data.reviewResults?.map((r: any) => r.score).join(', ') || ''}`
          status = inconclusive ? 'warning' : (withNotes ? 'warning' : 'success')
          if (data.taskId) {
            const idx = tasks.value.findIndex(t => t.id === data.taskId)
            if (idx >= 0) {
              const task = tasks.value[idx]!
              task.reviewResults = data.reviewResults
              task.reviewPassed = !inconclusive
              task.reviewVerdict = inconclusive ? 'inconclusive' : (withNotes ? 'passed_with_notes' : 'passed')
              task.reviewSummary = data.reviewSummary || null
              task.reviewing = false
              // 如果有 artifacts，同步到任务对象
              if (data.artifacts && data.artifacts.length > 0) {
                task.artifacts = data.artifacts
              }
            }
          }
          // 审核结论单独成条、必定写入（2026-12-09）
          //
          // 原来只有「带了 artifacts」才写消息，且正文与交付物卡片同挂一条：
          //   · 没有交付物时，面板上看不到最终结论，只有 3 条 reviewer_completed；
          //   · 有交付物时，这条消息后面会被 task_completed 覆盖成「任务完成」，
          //     「AI审核通过 + 评分」反而消失。
          // 现在结论固定一条，交付物卡片交给 task-output-<taskId>，顺序为
          // 审核结论 → 交付物 → 任务完成。
          {
            const verdictMsgId = eventMsgId('review-verdict', data.attempt ?? 0)
            writeMsg({
              id: verdictMsgId,
              role: 'assistant',
              type: 'agent',
              agentName: 'AI质量审核',
              content: message,
              timestamp: eventTime,
            })
          }
          const taskArtifacts = userFacingArtifacts(data.artifacts)
          if (taskArtifacts.length > 0) {
            const artifactMsgs = `输出物（${taskArtifacts.length}个）: ${taskArtifacts.map((a: any) => a.name || a.title || 'unnamed').join(', ')}`
            const outId = `task-output-${data.taskId}`
            const existingOut = messages.value.find(m => m.id === outId)
            if (existingOut) {
              existingOut.artifacts = taskArtifacts
              if (!String(existingOut.content || '').trim()) existingOut.content = artifactMsgs
            } else {
              writeMsg({
                id: outId,
                role: 'assistant',
                type: 'agent',
                content: artifactMsgs,
                timestamp: eventTime,
                agentId: data.agentId,
                artifacts: taskArtifacts,
              })
            }
          }
        }
        break

      case 'task_review_retry':
        // 原来这里只给局部变量赋值、从不写消息，「正在重试」在界面上完全不可见，
        // 加上重新执行要跑几分钟，用户看到的就是「审核不通过就结束了」。
        {
          const nextAttempt = Number(data.attempt ?? data.retry ?? 1)
          const maxRetries = Number(data.maxRetries) || 3
          message = `正在重新执行任务（第 ${nextAttempt}/${maxRetries} 轮），审核未通过已带上问题清单`
          status = 'warning'
          writeMsg({
            id: eventMsgId('review-retry', data.attempt ?? data.retry ?? 1),
            role: 'system',
            type: 'system',
            content: `${message}${data.feedback ? `\n\n本轮需修正：\n${String(data.feedback).slice(0, 1500)}` : ''}`,
            timestamp: eventTime,
          })
          if (data.taskId) {
            const idx = tasks.value.findIndex(t => t.id === data.taskId)
            if (idx >= 0) tasks.value[idx]!.reviewing = true
          }
        }
        break

      case 'task_error':
        // 同源问题：以前只赋值给局部变量，任务失败原因在界面上完全看不到。
        // 现在后端会把技术错误诊断成「类别 + 原因 + 可操作建议」（data.failure），
        // 前端直接渲染，用户能立刻知道该改 Key、换模型还是等一会儿。
        message = `任务失败: ${data.failure?.title || data.message || data.error || '未知原因'}`
        status = 'error'
        writeMsg({
          id: `task-error-${data.taskId || Date.now()}`,
          role: 'system',
          type: 'system',
          content: formatFailure(data.failure, data.error || data.message),
          timestamp: eventTime,
        })
        if (data.task) {
          const idx = tasks.value.findIndex(t => t.id === data.task.id)
          if (idx >= 0) {
            // [FIX-USERNAME] 整体替换会抹掉 username（SSE 的 task 对象常常不带该字段），改为合并并保留
            tasks.value[idx] = { ...tasks.value[idx]!, ...data.task, username: data.task.username || tasks.value[idx]!.username }
          } else {
            tasks.value.unshift({ ...data.task, username: data.task.username || user.value?.name || null })
          }
        }
        break

      /**
       * 工作流阶段事件同样要进面板（2026-12-08）
       *
       * 与 task_started/task_progress 同一问题：只给局部 message 赋值，
       * 而 message 唯一的消费方 realtimeLogs 没有 UI 渲染。
       * 工作流跑起来后用户同样看不到「启动 → 阶段 → 步骤」的推进。
       */
      case 'workflow_started': {
        message = `工作流启动: ${data.workflowId}`
        status = 'info'
        writeMsg({
          id: eventMsgId('wf-started', data.workflowId),
          role: 'assistant',
          type: 'system',
          content: `▶ 工作流启动${data.workflowId ? `：${data.workflowId}` : ''}`,
          timestamp: eventTime,
          workflowId: data.workflowId,
        })
        break
      }

      case 'workflow_phase': {
        const phaseName = data.phase || data.phaseName || ''
        message = `工作流阶段: ${phaseName}`
        status = 'info'
        if (phaseName) {
          writeMsg({
            id: eventMsgId('wf-phase', data.workflowId),
            role: 'assistant',
            type: 'system',
            content: `阶段：${phaseName}`,
            timestamp: eventTime,
            workflowId: data.workflowId,
          })
        }
        break
      }

      case 'workflow_step': {
        const stepName = data.stepName || data.step || ''
        message = `工作流步骤: ${stepName}`
        status = 'info'
        if (stepName) {
          writeMsg({
            id: eventMsgId('wf-step', data.workflowId),
            role: 'assistant',
            type: 'system',
            content: `步骤：${stepName}`,
            timestamp: eventTime,
            workflowId: data.workflowId,
          })
        }
        break
      }

      case 'workflow_completed':
        {
 message = ` 工作流完成: ${data.workflowId}`
          status = 'success'
          // 更新任务状态为 completed
          const wfIdx = tasks.value.findIndex(t => t.id === data.workflowId)
          if (wfIdx >= 0) {
            const workflowTask = tasks.value[wfIdx]!
            const updated = { ...workflowTask, status: 'completed' as const, completedAt: data.completedAt || new Date().toISOString() }
            const updatedTasks = [...tasks.value]
            updatedTasks[wfIdx] = updated
            tasks.value = updatedTasks
            console.log(`[Workflow] Task ${data.workflowId} status updated to completed`)
          }
          // 提取 artifacts：从 executorResults 或 workflow.executorResults 中提取
          const executorResults = data.executorResults || (data.workflow && data.workflow.workflowResults && data.workflow.workflowResults.executorResults) || []
          if (executorResults.length > 0 && wfIdx >= 0) {
            const workflowTask = tasks.value[wfIdx]!
            const existing = workflowTask.artifacts || []
            const newArtifacts: any[] = []
            for (const r of executorResults) {
              if (r.artifacts && r.artifacts.length > 0) {
                for (const a of r.artifacts) {
                  if (!existing.find((e: any) => e.name === a.name)) {
                    newArtifacts.push(a)
                  }
                }
              }
              // 也尝试从 result 文本中提取（兜底）
              if (r.result && typeof r.result === 'string') {
                const extracted = extractArtifacts(r.result, { stageName: r.stage || r.agentId })
                for (const a of extracted) {
                  if (!existing.find((e: any) => e.name === a.name) && !newArtifacts.find((e: any) => e.name === a.name)) {
                    newArtifacts.push(a)
                  }
                }
              }
            }
            if (newArtifacts.length > 0) {
              const updated = { ...workflowTask, artifacts: [...existing, ...newArtifacts] }
              const updatedTasks = [...tasks.value]
              updatedTasks[wfIdx] = updated
              tasks.value = updatedTasks
              console.log(`[Workflow] Extracted ${newArtifacts.length} artifacts from workflow_completed`)
            }
          }
          // 发送工作流完成消息到聊天面板
          writeMsg({
            id: `wf-completed-${data.workflowId}-${Date.now()}`,
            role: 'assistant',
            type: 'system',
 content: ` 工作流执行完成\n\n**任务ID**: ${data.workflowId}\n**状态**: 已完成\n**完成时间**: ${new Date().toLocaleString()}`,
            timestamp: eventTime,
            workflowId: data.workflowId
          })
          break
        }

      case 'workflow_failed':
      case 'workflow_error':
        {
 message = ` 工作流失败: ${data.workflowId} - ${data.error}`
          status = 'error'
          // 更新任务状态为 failed
          const wfIdx = tasks.value.findIndex(t => t.id === data.workflowId)
          if (wfIdx >= 0) {
            const workflowTask = tasks.value[wfIdx]!
            const updated = { ...workflowTask, status: 'failed' as const, error: data.error || '工作流执行失败' }
            const updatedTasks = [...tasks.value]
            updatedTasks[wfIdx] = updated
            tasks.value = updatedTasks
            console.log(`[Workflow] Task ${data.workflowId} status updated to failed`)
          }
          // 通知监听方（原重复 case 里的语义合并至此）
          window.dispatchEvent(new CustomEvent('workflow-failed', { detail: data }))
          // 发送工作流失败消息到聊天面板
          writeMsg({
            id: `wf-failed-${data.workflowId}-${Date.now()}`,
            role: 'assistant',
            type: 'system',
 content: ` 工作流执行失败\n\n**任务ID**: ${data.workflowId}\n**错误**: ${data.error || '未知错误'}`,
            timestamp: eventTime,
            workflowId: data.workflowId
          })
          break
        }

      case 'workflow_timeout':
        {
          message = `⏰ 工作流超时: ${data.workflowId} - ${data.message || '执行超时'}`
          status = 'error'
          // 更新任务状态为 failed（超时也算失败）
          const wfIdx = tasks.value.findIndex(t => t.id === data.workflowId)
          if (wfIdx >= 0) {
            const workflowTask = tasks.value[wfIdx]!
            const updated = { ...workflowTask, status: 'failed' as const, error: data.message || '工作流执行超时' }
            const updatedTasks = [...tasks.value]
            updatedTasks[wfIdx] = updated
            tasks.value = updatedTasks
            console.log(`[Workflow] Task ${data.workflowId} status updated to failed (timeout)`)
          }
          break
        }

      case 'executor_completed':
 message = ` 执行器完成: ${data.executorId}`
        status = 'success'
        break

      case 'agent_started':
        // 工作流阶段开始，创建流式消息占位
        if (data.workflowId && data.agentId) {
          const agentMessage: ChatMessage = {
            id: `${data.workflowId}-${data.agentId}-${Date.now()}`,
            role: 'assistant',
            type: 'agent',
 content: data.message || ` ${data.agentId} 开始执行...`,
            timestamp: data.timestamp || new Date().toISOString(),
            agentName: data.agentId ? (data.agentId.replace('test-', '').replace(/-/g, ' ')) : '智能体',
            agentIcon: getAgentEmoji(data.agentId || 'unknown'),
            agentId: data.agentId,
            isStreaming: true,
            thinking: [],
            workflowId: data.workflowId,
            stage: data.stage
          }
          writeMsg(agentMessage)
        }
        return

      case 'agent_completed':
        {
          // 智能体执行完成，查找对应的消息并附加输出物
          const msgId = data.streamMsgId || (data.agentId && data.workflowId ? `${data.workflowId}-${data.agentId}` : null)
          // 根据 panel 确定搜索哪个消息列表
          const targetMessages = panel === 'workflow' ? workflowMessages.value : messages.value
          let target = msgId ? targetMessages.find(m => m.id === msgId) : null
          // 兜底：streamMsgId/workflowId 都缺失时，匹配该智能体最后一条流式消息
          if (!target && data.agentId) {
            const candidates = targetMessages.filter(m => m.agentId === data.agentId && m.isStreaming)
            if (candidates.length > 0) target = candidates[candidates.length - 1]
          }
          if (target) {
            target.isStreaming = false
            if (data.result && data.result.trim()) {
              target.content = data.result
            }
            if (data.artifacts && data.artifacts.length > 0) {
              target.artifacts = data.artifacts
            } else if (data.result) {
              // 后端未传artifacts时前端自行提取（含 markdown 报告）
              target.artifacts = extractArtifacts(data.result)
            }
          } else if (data.result) {
            // 没找到任何可附加的消息，作为新消息展示完整输出
            const agentMessage: ChatMessage = {
              id: `agent-comp-${Date.now()}`,
              role: 'assistant',
              type: 'agent',
              content: data.result,
              timestamp: data.timestamp || new Date().toISOString(),
              agentName: data.agentId ? (data.agentId.replace('test-', '').replace(/-/g, ' ')) : '智能体',
              agentIcon: getAgentEmoji(data.agentId || 'unknown'),
              agentId: data.agentId,
              isStreaming: false,
              thinking: [],
              artifacts: data.artifacts
            }
            writeMsg(agentMessage)
          } else {
 message = ` ${data.agentId || '智能体'} 执行完成`
            status = 'success'
          }
        }
        break

      case 'parallel_review_completed':
 message = ` 并行审核完成: ${data.taskId}`
        status = 'success'
        break

      // 人机交互模式：已改为自动重试，移除用户决策等待
      // case 'step_passed_wait_user': // 不再需要，后端自动重试
      //   break

      case 'workflow_manual_processing':
 message = ` 工作流进入人工处理模式: ${data.workflowId}`
        status = 'info'
        break

      case 'workflow_stopped':
 message = `⏹ 工作流已停止: ${data.workflowId}`
        status = 'info'
        break

      // ==================== 人机交互模式自动重试事件 ====================
      
      case 'workflow_review_failed':
 message = ` AI审核未通过，将自动重新执行\n原因：${data.reason || '审核不通过'}\n${data.reviewResults ? `审核结果：${data.reviewResults.map((r: any) => r.reviewerName + ': ' + r.score + '分').join(', ')}` : ''}`
        status = 'warning'
        console.log(`[SSE] Workflow ${data.workflowId} review failed, auto retry triggered`);
        break

      case 'workflow_auto_retry':
 message = ` 自动重新执行当前阶段（第 ${data.retryCount}/${data.maxRetries} 次尝试）...`
        status = 'warning'
        console.log(`[SSE] Workflow ${data.workflowId} auto retry ${data.retryCount}/${data.maxRetries}`);
        // 可以通过自定义事件通知前端显示重试进度
        window.dispatchEvent(new CustomEvent('workflow-auto-retry', { detail: data }));
        break


      case 'workflow_consensus_passed':
 message = ` 共识通过: ${data.workflowId}`
        status = 'success'
        break

      case 'kb_updated':
 message = ` 知识库更新: ${data.doc?.name || '文档'} 已${data.action === 'upload' ? '上传' : '更新'}`
        status = 'success'
        break

      case 'kb_vectorized':
 message = ` 文档已向量化: ${data.docId}`
        status = 'success'
        break

      case 'debug_test':
 message = ` 测试广播: ${data.message}`
        status = 'info'
        break

      // ==================== 流式输出消息 ====================
      case 'agent_stream_event':
        // 后端 auto-with-review / executeAutoNativeWorkflow 用 agent_stream_event 包裹真实类型
        if (data.event && data.event.type) {
          const inner = { ...data.event, workflowId: data.workflowId, streamMsgId: data.event.streamMsgId || data.streamMsgId, agentId: data.event.agentId || data.agentId, agentName: data.event.agentName || data.agentName };
          handleRealtimeEvent(inner);
        }
        return

      case 'agent_stream_start':
        {
          const streamMsg: ChatMessage = {
            id: data.streamMsgId || Date.now().toString(),
            role: 'assistant',
            type: 'agent',
            content: '',
            timestamp: eventTime,
            agentName: data.agentName || (data.agentId ? (data.agentId.replace('test-', '').replace(/-/g, ' ')) : '智能体'),
            agentIcon: getAgentEmoji(data.agentId || 'unknown'),
            agentId: data.agentId,
            isStreaming: true,
            thinking: [],
            // 携带 workflowId，供 PerfTestExecutor 等按 workflowId 过滤实时面板内容
            workflowId: data.workflowId,
          }
          writeMsg(streamMsg)
          // 自动滚动到底部
          nextTick(() => {
            const container = document.querySelector('.messages-container')
            if (container) container.scrollTop = container.scrollHeight
          })
        }
        return

      case 'agent_stream_chunk':
        {
          // 流式消息可能写入 messages（单任务/security）或 workflowMessages（perf-wf-/perf-single- 等工作流），两处都找
          const target = messages.value.find(m => m.id === data.streamMsgId)
            || workflowMessages.value.find(m => m.id === data.streamMsgId)
          if (!target) return
          // 兼容两种字段名：后端发 content/chunkText，前端期望 chunkType/chunkText
          const chunkType = data.chunkType || 'content'
          const chunkText = data.chunkText || data.content || ''
          if (chunkType === 'tool_call') {
            // 后端每个 delta 都会回传「截至当前的完整 arguments」。这里不能逐帧
            // 解析渲染（实测 45 秒 2391 帧 / 19MB，主线程占满），只把最新快照
            // 交给 150ms 缓冲，由 flushStreamBuffer 替换同名工具的最后一步。
            scheduleStreamUpdate(target.id, 'tool_call', chunkText, undefined, eventTime)
          } else if (chunkType === 'thinking') {
            scheduleStreamUpdate(target.id, 'thinking', chunkText)
          } else {
            scheduleStreamUpdate(target.id, 'content', chunkText, data.fullContent)
          }
        }
        return

      case 'agent_stream_end':
        {
          let target = messages.value.find(m => m.id === data.streamMsgId)
            || workflowMessages.value.find(m => m.id === data.streamMsgId)
          // 兜底：streamMsgId 未匹配时，取该智能体最后一条流式消息
          if (!target && data.agentId) {
            const candidates = [...messages.value, ...workflowMessages.value].filter(m => m.agentId === data.agentId && m.isStreaming)
            if (candidates.length > 0) target = candidates[candidates.length - 1]
          }
          if (target) {
            // 先应用节流缓冲，避免最后 150ms 的 thinking/content 丢失
            flushStreamBuffer(target.id)
            target.isStreaming = false
            // 如果有完整内容，覆盖（确保最终结果一致）
            // 兼容两种字段名
            if ((data.fullContent || data.content) && (data.fullContent || data.content).trim()) {
              target.content = data.fullContent || data.content
            }
            // 单任务的交付物统一由 task-output-<taskId> 承载（含服务端 md/docx/xlsx）；
            // 这里不再从流式文本提取占位 md 卡片，避免审核期间先显示“只有 md”再重复挂载。
            if (target.workflowId && (!target.artifacts || target.artifacts.length === 0)) {
              target.artifacts = extractArtifacts(target.content)
            }
          }
        }
        return

      case 'agent_artifacts':
        // 智能体生成的输出物
        console.log(`[SSE] Artifacts from ${data.agentId}:`, data.artifacts)
        {
          const target = messages.value.find(m => m.id === data.streamMsgId)
            || workflowMessages.value.find(m => m.id === data.streamMsgId)
          if (target && data.artifacts && data.artifacts.length > 0) {
            target.artifacts = data.artifacts
          }
        }
        return

      // ==================== 任务实时交互消息 ====================
      case 'task_user_message':
        // 用户发送到任务的消息（已在handleSendTask中添加，这里避免重复）
        console.log(`[SSE] User message for task ${data.taskId}: ${data.message}`)
        break

      case 'task_agent_message':
        {
          // 智能体发送到前端的消息
          console.log(`[SSE] Agent message for task ${data.taskId}: ${data.message}`)
          // 将智能体消息添加到消息列表
          const agentMessage: ChatMessage = {
            id: Date.now().toString(),
            role: 'assistant',
            type: 'agent',
            content: data.message,
            timestamp: data.timestamp || new Date().toISOString(),
            agentName: data.agentId || '智能体',
            agentIcon: getAgentEmoji(data.agentId || 'unknown')
          }
          writeMsg(agentMessage)
        }
        break

      case 'kb_learn_progress':
        {
          const kb = useKnowledgeStore()
          kb.updateLearnProgress(data)
        }
        return

      case 'kb_learn_done':
        {
          const kb = useKnowledgeStore()
          kb.finishLearn(data)
 message = ` 知识学习完成：共 ${data.total} 篇文档，覆盖 ${data.learnedAgents} 个智能体`
          status = 'success'
        }
        break

      default:
        // 未处理的事件类型只留一句可读提示。以前这里把整个事件对象序列化后截断，
        // 一旦有人把它接到面板上就是一屏花括号；事件类型本身就是最有用的信息。
        message = `收到事件：${data.type || '未知类型'}`
        status = 'info'
    }

    addRealtimeLog({
      type: data.type,
      agentId: data.agentId,
      taskId: data.taskId,
      message,
      timestamp,
      status
    })
  }

  // ==================== Workflow 聊天消息持久化 ====================
  const WF_STORAGE_KEY = 'wf_messages_store'
  const WF_TTL = 7 * 24 * 3600 * 1000 // 7 天

  // 所有任务的聊天消息
  const workflowMessages = ref<ChatMessage[]>([])

  // ==================== 流式更新节流 ====================
  // 后端按 token 推送 chunk；若每个 token 都触发 Vue 更新，长报告+思考过程会把主线程拖死
  // （实测 13KB 需求文档任务在流式 5-10 秒后页面无响应）。
  // 这里把 thinking/content/tool_call 统一合并到 150ms 一次刷新。
  //
  // tool_call 原来逐帧即时处理：后端每个参数 delta 都回传「截至当前的完整
  // arguments」，实测任务 27f33982 45 秒发来 2391 个 tool_call 帧、单帧最大
  // 16KB（合计 19MB）。每帧都要 JSON.parse + describeToolCall + 遍历 thinking
  // 数组，主线程被占满，界面表现为「停在某一行不动、没有实时信息」。
  // 现在只保留最新快照，随缓冲一起落盘（快照本来就是「替换」语义）。
  const STREAM_FLUSH_MS = 150
  const streamUpdateBuffers = new Map<string, {
    thinking: string
    content: string
    contentMode: 'full' | 'delta' | null
    toolCall: { text: string; ts: string } | null
    timer: ReturnType<typeof setTimeout> | null
  }>()

  function appendThinkingText(target: any, text: string) {
    if (!text) return
    if (target.thinking && target.thinking.length > 0) {
      const last = target.thinking[target.thinking.length - 1]
      if (last && last.type === 'thinking') {
        last.content += text
      } else {
        target.thinking.push({
          id: `think-${Date.now()}`,
          type: 'thinking',
          content: text,
          timestamp: new Date().toISOString()
        })
      }
    } else {
      target.thinking = [{
        id: `think-${Date.now()}`,
        type: 'thinking',
        content: text,
        timestamp: new Date().toISOString()
      }]
    }
  }

  /**
   * 应用一次工具调用快照（替换语义）
   *
   * chunkText 形如 {"name":"9dem_executor","arguments":"{...累计参数...}"}，
   * 后端每个 delta 都会回传截至当前的完整参数，所以同名工具只更新最后一步，
   * 不能再 push 新步骤，否则一次调用会生成几百个重复条目。
   */
  function applyToolCallChunk(target: any, chunkText: string, ts: string) {
    try {
      const toolInfo = JSON.parse(chunkText)
      if (!target.thinking) target.thinking = []
      const toolName = toolInfo.name || toolInfo.tool || 'unknown'
      const rawArgs = typeof toolInfo.arguments === 'string'
        ? toolInfo.arguments
        : (toolInfo.arguments ?? toolInfo)
      const displayArgs = describeToolCall(toolName, rawArgs)
      const lastToolStep = [...target.thinking].reverse().find((s: any) => s.type === 'tool_call' && s.toolName === toolName)
      if (lastToolStep) {
        lastToolStep.content = displayArgs
      } else {
        target.thinking.push({
          id: `tool-${Date.now()}`,
          type: 'tool_call',
          content: displayArgs,
          timestamp: ts,
          toolName
        })
      }
    } catch {
      // 参数不是合法 JSON（被截断的中间态）：先落到正文，等下一个完整快照覆盖
      target.content = (target.content || '') + chunkText
    }
  }

  function flushStreamBuffer(key: string) {
    const buf = streamUpdateBuffers.get(key)
    if (!buf) return
    if (buf.timer) clearTimeout(buf.timer)
    streamUpdateBuffers.delete(key)
    const target = messages.value.find(m => m.id === key)
      || workflowMessages.value.find(m => m.id === key)
    if (!target) return
    if (buf.thinking) appendThinkingText(target, buf.thinking)
    if (buf.content) {
      if (buf.contentMode === 'full') target.content = buf.content
      else target.content = (target.content || '') + buf.content
    }
    // 工具调用放最后：与原来「先 flush 思考/正文，再落工具步骤」的顺序一致
    if (buf.toolCall) applyToolCallChunk(target, buf.toolCall.text, buf.toolCall.ts)
  }

  function scheduleStreamUpdate(key: string, chunkType: string, chunkText: string, fullContent?: string, ts?: string) {
    let buf = streamUpdateBuffers.get(key)
    if (!buf) {
      buf = { thinking: '', content: '', contentMode: null, toolCall: null, timer: null }
      streamUpdateBuffers.set(key, buf)
    }
    if (chunkType === 'thinking') {
      buf.thinking += chunkText
    } else if (chunkType === 'tool_call') {
      // 快照替换语义：只保留最新一次，避免重复解析与重复渲染
      buf.toolCall = { text: chunkText, ts: ts || new Date().toISOString() }
    } else if (typeof fullContent === 'string') {
      buf.content = fullContent
      buf.contentMode = 'full'
    } else {
      buf.content += chunkText
      buf.contentMode = 'delta'
    }
    if (buf.timer) return
    buf.timer = setTimeout(() => flushStreamBuffer(key), STREAM_FLUSH_MS)
  }

  // 重构后：store 自动持久化 workflowMessages（防抖 500ms）
  let _wfPersistTimer: ReturnType<typeof setTimeout> | null = null
  watch(() => workflowMessages.value.length, () => {
    if (_wfPersistTimer) clearTimeout(_wfPersistTimer)
    _wfPersistTimer = setTimeout(() => persistWorkflowMessages(), 500)
  })

  /** 从 localStorage 恢复所有任务的聊天消息 */
  function restoreWorkflowMessages() {
    const raw = localStorage.getItem(WF_STORAGE_KEY)
    if (!raw) return
    try {
      const data = JSON.parse(raw)
      if (Date.now() - data.savedAt > WF_TTL) {
        localStorage.removeItem(WF_STORAGE_KEY)
        workflowMessages.value = []
        return
      }
      workflowMessages.value = data.messages || []
    } catch {
      workflowMessages.value = []
    }
  }

  // 【修复】启动时从 localStorage 恢复 workflowMessages（性能测试/工作流的历史处理过程），
  // 否则刷新页面后 workflowMessages 为空，性能测试页「处理过程信息」无法回显历史。
  restoreWorkflowMessages()

  /** 持久化聊天消息到 localStorage */
  function persistWorkflowMessages(messages?: ChatMessage[]) {
    const msgs = messages ?? workflowMessages.value
    const payload = { messages: msgs, savedAt: Date.now() }
    localStorage.setItem(WF_STORAGE_KEY, JSON.stringify(payload))
  }

  // 断开实时事件连接
  function disconnectRealtimeEvents() {
    if (eventSource) {
      eventSource.close()
      eventSource = null
    }
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer)
      sseReconnectTimer = null
    }
    if (statsInterval) {
      clearInterval(statsInterval)
      statsInterval = null
    }
  }

  // ==================== 统计刷新 ====================
  async function fetchStats() {
    statsLoading.value = true
    try {
      const response = await fetch('/api/stats', { headers: { ...getAuthHeaders() } })
      if (response.ok) {
        stats.value = await response.json()
      }
    } catch (error) {
      console.error('获取统计信息失败:', error)
    } finally {
      statsLoading.value = false
    }
  }

  function startStatsRefresh() {
    // 立即获取一次
    fetchStats()
    // 每 3 分钟刷新一次
    statsInterval = setInterval(fetchStats, 3 * 60 * 1000)
  }

  return {
    // 用户状态
    user,
    token,
    ssoConfig,
    refreshToken,
    isLoggedIn,
    isAdmin,

    // 状态
    agents,
    tasks,
    knowledgeDocs,
    currentAgent,
    messages,
    isLoading,
    wsConnected,

    // 实时事件
    realtimeLogs,
    realtimeSkillResult,
    realtimeCaseQuality,
    stats,
    statsLoading,

    // 计算属性
    agentCount,
    taskCount,
    completedCount,
    runningCount,
    avgTaskTime,

    // 用户方法
    setUser,
    logout,
    loadUserFromStorage,
    loadSsoConfig,
    ssoLogin,
    handleSsoCallback,
    refreshAccessToken,

    // 方法
    loadAgents,
    loadTasks,
    loadKnowledgeDocs,
    loadConversationHistory,
    loadRecentTaskResults,
    restoreTaskTimeline,
    createTask,
    addMessage,
    clearMessages,
    clearMessagesForAgent,
    clearAllMessages,
    setCurrentAgent,
    messagesByAgent,
    setWsConnected,

    // 实时事件
    connectRealtimeEvents,
    disconnectRealtimeEvents,
    workflowMessages,
    restoreWorkflowMessages,
    persistWorkflowMessages,
    addRealtimeLog,
    handleRealtimeEvent,

    // 统计
    fetchStats,
    startStatsRefresh,
    startTokenRefresh,
  }
})