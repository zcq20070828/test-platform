/**
 * 用户隔离的本地存储（2026-12-10）
 *
 * 问题：同一个浏览器换用户登录后，还能看到上一个用户的任务/工作流「历史输出」。
 *
 * 实测（dev，admin 用过这台浏览器后换 qiaoqiao 登录）：
 *   · 后端隔离是对的——qiaoqiao 调 /api/tasks 返回 0 条、
 *     /api/sessions 返回空、访问 admin 的会话与任务详情都 403；
 *   · 所以串台只可能来自前端 localStorage。
 *   · logout() 只清了 token/user/authSource/refreshToken/wf_messages_store/activeSessionId，
 *     而各执行器还各自存了「上一个用的任务/工作流 ID」：
 *       current_workflow_id / domain_executor_current_wf_* / perf_executor_current_wf
 *       / compat_executor_current_task* / script_executor_current_task / selectedAgentId
 *     这些 key 没有用户归属，换人登录后组件挂载时仍会读到上个用户的 ID，
 *     拿它去过滤/恢复面板内容，就会出现「看到别人的历史输出」。
 *
 * 做法：
 *   ① 所有用户级 key 统一加 `<userId>:` 前缀 —— 不同用户天然不共享同一条记录，
 *      即使某个登出路径漏了清理，也读不到别人的数据（这是兜底，不是替代清理）；
 *   ② 登出时按前缀批量清掉当前用户的全部 key（见 cleanupUserStorage）。
 *
 * 用法：
 *   scopedKey('script_executor_current_task')       → 'u:<id>:script_executor_current_task'
 *   scopedGet('script_executor_current_task')       → 值或 null（未登录时返回 null）
 *   scopedSet('script_executor_current_task', id)
 *   cleanupUserStorage()                            → 登出时清掉当前用户前缀下所有 key
 */

const PREFIX = 'u:'

/** 当前登录用户 id（从 localStorage 的 user 解析；失败返回空串） */
export function currentUserId(): string {
  try {
    const raw = localStorage.getItem('user')
    if (!raw) return ''
    const u = JSON.parse(raw)
    return u && u.id ? String(u.id) : ''
  } catch {
    return ''
  }
}

/** 拼出带用户归属的 key。未登录时返回空串，调用方据此跳过读写。 */
export function scopedKey(key: string): string {
  const uid = currentUserId()
  if (!uid) return ''
  return `${PREFIX}${uid}:${key}`
}

export function scopedGet(key: string): string | null {
  const k = scopedKey(key)
  if (!k) return null
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}

export function scopedSet(key: string, value: string): void {
  const k = scopedKey(key)
  if (!k) return
  try {
    localStorage.setItem(k, value)
  } catch { /* 隐私模式 / 配额满：忽略，内存态仍然可用 */ }
}

export function scopedRemove(key: string): void {
  const k = scopedKey(key)
  if (!k) return
  try {
    localStorage.removeItem(k)
  } catch { /* 忽略 */ }
}

/**
 * 清掉当前用户前缀下的所有 key（登出时调用）
 *
 * 为什么按前缀批量清，而不是逐个 removeItem：
 *   执行器的 key 带动态后缀（如 domain_executor_current_wf_<domain>、
 *   compat_executor_current_task_<storageKey>），逐个列举必然漏。
 *   前缀清理对「以后新增的执行器」自动生效。
 *
 * 注意必须先取 userId 再调用——它读的是 localStorage.user，
 * 而调用方的清理流程会把 user 删掉。
 */
export function cleanupUserStorage(): number {
  const uid = currentUserId()
  if (!uid) return 0
  const prefix = `${PREFIX}${uid}:`
  const toRemove: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k && k.startsWith(prefix)) toRemove.push(k)
    }
    for (const k of toRemove) localStorage.removeItem(k)
  } catch {
    return 0
  }
  return toRemove.length
}
