<script setup lang="ts">
/**
 * 本机运行面板（2026-12-01）
 *
 * 对应技术方案第一节「日常触发」：选定已绑定的电脑和套件，点一次「本机运行」，
 * 中台创建任务，Runner 领取后在本机 Chromium 里执行，结果回到同一条任务。
 *
 * 这里只做三件事：
 *   1) 让用户看到自己有哪些电脑、在不在线、登记了哪些套件；
 *   2) 第一次使用时给出配对码（一次性，10 分钟有效）；
 *   3) 一键建单，并说明「任务已进入队列，等本机领取」。
 *
 * 不做的事：不在浏览器里执行测试，也不展示套件内容——
 * 套件与测试账号留在测试电脑上（方案第三节的权限边界）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import MsIcon from '@/components/MsIcon.vue'
import { localTestApi, type RunnerDevice } from '@/api'

const props = defineProps<{
  /** 当前选中的智能体；只有 UI/E2E 才显示本机运行入口 */
  agentId?: string
}>()

const emit = defineEmits<{
  (e: 'created', payload: { taskId: string; runId: string }): void
}>()

const loading = ref(false)
const runners = ref<RunnerDevice[]>([])
const selectedRunnerId = ref('')
const selectedSuiteKey = ref('')
const submitting = ref(false)

/** 配对码弹窗 */
const pairDialogVisible = ref(false)
const pairCode = ref('')
const pairExpiresAt = ref('')
const pairLoading = ref(false)

const availableRunners = computed(() => runners.value.filter((r) => r.status === 'active'))

const selectedRunner = computed(
  () => availableRunners.value.find((r) => r.id === selectedRunnerId.value) || null,
)

/** 只有设备登记过套件才允许建单：中台会按「预登记套件」校验版本 */
const suites = computed(() => {
  const list = selectedRunner.value?.capabilities?.suites
  return Array.isArray(list) ? list : []
})

const selectedSuite = computed(
  () => suites.value.find((s) => `${s.id}@${s.version}` === selectedSuiteKey.value) || null,
)

const canRun = computed(
  () => !!selectedRunner.value && !!selectedSuite.value && !submitting.value,
)

/** 这台智能体是否支持本机运行（首版只有 Web 套件） */
const visible = computed(() => props.agentId === 'ui-e2e-executor')

async function loadRunners() {
  loading.value = true
  try {
    const res = await localTestApi.listRunners()
    if (!res.success) {
      ElMessage.error(res.error || '读取本机设备失败')
      return
    }
    runners.value = res.data?.runners || []
    // 默认选第一台在线设备
    if (!selectedRunnerId.value || !runners.value.some((r) => r.id === selectedRunnerId.value)) {
      const first = availableRunners.value[0]
      selectedRunnerId.value = first ? first.id : ''
    }
  } finally {
    loading.value = false
  }
}

/** 设备变了要重选套件，否则会拿上一台设备的套件去建单 */
function onRunnerChange() {
  selectedSuiteKey.value = ''
  const first = suites.value[0]
  if (first) selectedSuiteKey.value = `${first.id}@${first.version}`
}

/**
 * 只在「选中 UI/E2E」时才拉设备。
 *
 * 组件是常驻挂载的（智能体下拉在同一个页面切换），首次挂载时通常还是
 * 需求分析，此时不必请求；用户切到 UI/E2E 才需要数据。
 * 之前只写在 onMounted 里，切过来时面板一直是空态，看着像「没有设备」。
 */
watch(
  visible,
  async (on) => {
    if (!on || runners.value.length) return
    await loadRunners()
    onRunnerChange()
  },
  { immediate: true },
)

onMounted(async () => {
  if (!visible.value) return
  await loadRunners()
  onRunnerChange()
})

async function generatePairCode() {
  pairLoading.value = true
  try {
    const res = await localTestApi.createPairCode()
    if (!res.success) {
      ElMessage.error(res.error || '生成配对码失败')
      return
    }
    pairCode.value = res.data!.code
    pairExpiresAt.value = res.data!.expiresAt
    pairDialogVisible.value = true
  } finally {
    pairLoading.value = false
  }
}

async function copyPairCode() {
  try {
    await navigator.clipboard.writeText(pairCode.value)
    ElMessage.success('配对码已复制')
  } catch {
    ElMessage.warning('复制失败，请手动选中复制')
  }
}

async function revoke(runner: RunnerDevice) {
  try {
    await ElMessageBox.confirm(
      `吊销后这台电脑需要重新配对才能领任务。确认吊销「${runner.name}」？`,
      '吊销设备',
      { type: 'warning', confirmButtonText: '吊销', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const res = await localTestApi.revokeRunner(runner.id)
  if (!res.success) {
    ElMessage.error(res.error || '吊销失败')
    return
  }
  ElMessage.success('已吊销')
  await loadRunners()
  onRunnerChange()
}

/**
 * 建单。
 *
 * requestId 在「一次点击」内生成一次：用户连点两下时，
 * 第二次会用同一个 id，中台据此复用原任务而不是建两条。
 */
async function runOnThisMachine() {
  if (!canRun.value) return
  const requestId = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const runner = selectedRunner.value!
  const suite = selectedSuite.value!

  submitting.value = true
  try {
    const res = await localTestApi.createRun({
      runnerId: runner.id,
      suiteId: suite.id,
      suiteVersion: suite.version,
      requestId,
      input: `在本机「${runner.name}」上执行套件 ${suite.name || suite.id}@${suite.version}`,
    })
    if (!res.success) {
      ElMessage.error(res.error || '建单失败')
      return
    }
    const { taskId, runId, reused } = res.data!
    ElMessage.success(reused ? '已复用刚才提交的任务' : `已提交到 ${runner.name}，等待领取`)
    emit('created', { taskId, runId })
    await loadRunners()
  } finally {
    submitting.value = false
  }
}

defineExpose({ loadRunners, runOnThisMachine })
</script>

<template>
  <div v-if="visible" class="local-runner pto-card pto-card--dense" data-testid="local-runner-panel">
    <div class="lr-head">
      <div class="pto-icon-tile pto-icon-tile--sm pto-icon-tile--teal">
        <MsIcon name="computer" :size="16" />
      </div>
      <span class="lr-title">本机运行</span>
      <span class="lr-hint">在已配对的电脑上打开本机地址的网页执行</span>
      <el-button text size="small" :loading="loading" @click="loadRunners">
        <MsIcon name="refresh" :size="14" /> 刷新
      </el-button>
    </div>

    <!-- 还没有任何设备：第一次使用，引导生成配对码 -->
    <div v-if="!loading && availableRunners.length === 0" class="lr-empty">
      <span class="lr-empty-text">还没有已配对的电脑。先生成配对码，在本机 Runner 里填入。</span>
      <el-button type="primary" size="small" :loading="pairLoading" @click="generatePairCode">
        <MsIcon name="key" :size="14" /> 生成配对码
      </el-button>
    </div>

    <template v-else>
      <div class="lr-row">
        <span class="lr-label">电脑</span>
        <el-select v-model="selectedRunnerId" size="small" class="lr-select" @change="onRunnerChange">
          <el-option v-for="r in availableRunners" :key="r.id" :label="r.name" :value="r.id">
            <div class="lr-option">
              <span class="lr-dot" :class="r.online ? 'is-online' : 'is-offline'" />
              <span class="lr-option-name">{{ r.name }}</span>
              <span class="lr-option-meta">{{ r.online ? '在线' : '离线' }}</span>
            </div>
          </el-option>
        </el-select>

        <span class="lr-label">套件</span>
        <el-select
          v-model="selectedSuiteKey"
          size="small"
          class="lr-select"
          placeholder="该设备未登记套件"
          :disabled="!suites.length"
        >
          <el-option
            v-for="s in suites"
            :key="`${s.id}@${s.version}`"
            :label="`${s.name || s.id} @ ${s.version}`"
            :value="`${s.id}@${s.version}`"
          />
        </el-select>

        <el-button type="primary" size="small" :disabled="!canRun" :loading="submitting" @click="runOnThisMachine">
          <MsIcon name="play_arrow" :size="14" /> 本机运行
        </el-button>

        <el-button text size="small" @click="generatePairCode">配对新电脑</el-button>
      </div>

      <!-- 设备登记了套件但当前离线：明确说清「任务会等它上线」 -->
      <div v-if="selectedRunner && !selectedRunner.online" class="lr-warn">
        <MsIcon name="schedule" :size="14" />
        这台电脑当前离线。点击后会建单排队，等它上线再领取（等待超时前有效）。
      </div>
      <div v-else-if="selectedRunner && !suites.length" class="lr-warn">
        <MsIcon name="info" :size="14" />
        这台电脑还没有登记套件。在它的 Runner 配置里添加 suites 后重新启动即可。
      </div>

      <!-- 设备列表（含吊销入口） -->
      <div v-if="runners.length > 1" class="lr-list">
        <el-tag
          v-for="r in runners"
          :key="r.id"
          size="small"
          :type="r.status === 'revoked' ? 'info' : r.online ? 'success' : 'warning'"
          class="lr-tag"
        >
          {{ r.name }} · {{ r.status === 'revoked' ? '已吊销' : r.online ? '在线' : '离线' }}
          <el-button
            v-if="r.status === 'active'"
            link
            size="small"
            class="lr-revoke"
            @click="revoke(r)"
          >吊销</el-button>
        </el-tag>
      </div>
    </template>

    <!-- 配对码 -->
    <el-dialog v-model="pairDialogVisible" title="配对码" width="420px">
      <div class="pair-body">
        <p class="pair-line">在这台电脑上执行：</p>
        <pre class="pair-cmd">node runner/index.js pair --server &lt;中台地址&gt; --code {{ pairCode }}</pre>
        <div class="pair-code-box">
          <span class="pair-code">{{ pairCode }}</span>
          <el-button size="small" @click="copyPairCode">复制</el-button>
        </div>
        <p class="pair-note">
          配对码 10 分钟内有效、只能用一次。过期时间：{{ pairExpiresAt ? new Date(pairExpiresAt).toLocaleString() : '—' }}
        </p>
      </div>
    </el-dialog>
  </div>
</template>

<style scoped>
.local-runner {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.lr-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.lr-title {
  font-weight: 600;
  font-size: 13px;
}
.lr-hint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  flex: 1;
}
.lr-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.lr-label {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
}
.lr-select {
  width: 190px;
}
.lr-option {
  display: flex;
  align-items: center;
  gap: 6px;
}
.lr-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.lr-dot.is-online {
  background: var(--el-color-success);
}
.lr-dot.is-offline {
  background: var(--el-color-info);
}
.lr-option-name {
  flex: 1;
}
.lr-option-meta {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.lr-empty {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.lr-empty-text {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.lr-warn {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--el-color-warning);
}
.lr-list {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.lr-revoke {
  margin-left: 4px;
  font-size: 11px;
}
.pair-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pair-line {
  margin: 0;
  font-size: 13px;
}
.pair-cmd {
  margin: 0;
  padding: 8px 10px;
  background: var(--el-fill-color-light);
  border-radius: 6px;
  font-size: 12px;
  overflow-x: auto;
}
.pair-code-box {
  display: flex;
  align-items: center;
  gap: 10px;
}
.pair-code {
  font-family: ui-monospace, monospace;
  font-size: 20px;
  letter-spacing: 2px;
} 
.pair-note {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
