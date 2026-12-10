<template>
  <div class="profile-container">
    <el-card class="profile-card">
      <template #header>
        <div class="card-header">
          <span class="title"><MsIcon name="person" :size="20" /> 个人信息</span>
        </div>
      </template>

      <el-form
        ref="formRef"
        :model="form"
        :rules="rules"
        label-width="100px"
        size="large"
      >
        <el-form-item label="用户名">
          <el-input
            :model-value="form.username"
            disabled>
            <template #prefix><MsIcon name="person" :size="16" /></template>
          </el-input>
        </el-form-item>

        <el-form-item label="姓名" prop="name" required>
          <el-input
            v-model="form.name"
            placeholder="请输入姓名">
            <template #prefix><MsIcon name="edit" :size="16" /></template>
          </el-input>
        </el-form-item>

        <el-form-item label="当前角色">
          <el-tag :type="form.role === 'admin' ? 'danger' : 'info'" disable-transitions>
            {{ form.role === 'admin' ? '管理员' : '普通用户' }}
          </el-tag>
          <span class="form-tip">角色不可自助修改</span>
        </el-form-item>

        <el-form-item label="当前密码" prop="currentPassword">
          <div class="password-wrapper">
            <el-input
              v-model="form.currentPassword"
              :type="showCurrentPassword ? 'text' : 'password'"
              :disabled="!canChangePassword"
              :placeholder="canChangePassword ? '修改密码时必填' : '统一身份认证账号，密码请在身份平台修改'"
            />
            <span
              v-if="canChangePassword"
              class="password-toggle"
              @click="showCurrentPassword = !showCurrentPassword"
              :class="{ 'is-active': form.currentPassword }"
              style="display:inline-flex;cursor:pointer;align-items:center"
            ><MsIcon :name="showCurrentPassword ? 'visibility' : 'visibility_off'" :size="18" /></span>
          </div>
          <div v-if="!canChangePassword" class="form-tip-block">
            当前账号通过统一身份认证（SSO）登录，密码由身份平台管理，此处不可修改。
          </div>
        </el-form-item>

        <el-form-item label="新密码" prop="password">
          <div class="password-wrapper">
            <el-input
              v-model="form.password"
              :type="showPassword ? 'text' : 'password'"
              :disabled="!canChangePassword"
              placeholder="留空则不修改密码"
            />
            <span
              v-if="canChangePassword"
              class="password-toggle"
              @click="showPassword = !showPassword"
              :class="{ 'is-active': form.password }"
              style="display:inline-flex;cursor:pointer;align-items:center"
            ><MsIcon :name="showPassword ? 'visibility' : 'visibility_off'" :size="18" /></span>
          </div>
        </el-form-item>

        <el-form-item label="确认密码" prop="passwordConfirm">
          <div class="password-wrapper">
            <el-input
              v-model="form.passwordConfirm"
              :type="showConfirmPassword ? 'text' : 'password'"
              :disabled="!canChangePassword"
              placeholder="再次输入新密码"
              @keyup.enter="handleSave"
            />
            <span
              v-if="canChangePassword"
              class="password-toggle"
              @click="showConfirmPassword = !showConfirmPassword"
              :class="{ 'is-active': form.passwordConfirm }"
              style="display:inline-flex;cursor:pointer;align-items:center"
            ><MsIcon :name="showConfirmPassword ? 'visibility' : 'visibility_off'" :size="18" /></span>
          </div>
        </el-form-item>

        <el-form-item>
          <div class="action-row">
            <el-button type="primary" :loading="saving" @click="handleSave">
              保存
            </el-button>
            <el-button @click="loadCurrent">重置</el-button>
            <el-button @click="handleClose">关闭</el-button>
          </div>
        </el-form-item>
      </el-form>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted } from 'vue'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { useRouter } from 'vue-router'
import { useMainStore } from '@/stores/main'
import { authApi } from '@/api'
import MsIcon from '@/components/MsIcon.vue'

const router = useRouter()
const mainStore = useMainStore()
const formRef = ref<FormInstance>()
const saving = ref(false)
const showPassword = ref(false)
const showConfirmPassword = ref(false)
const showCurrentPassword = ref(false)
// 能否自助改密码：SSO 账号的密码在身份平台，本地改了不生效（后端也会拒绝）
const canChangePassword = ref(true)

const form = reactive({
  id: '',
  username: '',
  name: '',
  role: 'user',
  currentPassword: '',
  password: '',
  passwordConfirm: '',
})

const validatePasswordConfirm = (_: unknown, value: string, callback: (err?: Error) => void) => {
  if (form.password && value !== form.password) {
    callback(new Error('两次输入的密码不一致'))
  } else {
    callback()
  }
}

const validateCurrentPassword = (_: unknown, value: string, callback: (err?: Error) => void) => {
  // 只有「要改密码」时才要求填当前密码
  if (form.password && !value) {
    callback(new Error('修改密码需要输入当前密码'))
  } else {
    callback()
  }
}

const rules: FormRules = {
  name: [
    { required: true, message: '请输入姓名', trigger: 'blur' },
    { min: 2, max: 20, message: '姓名长度为2-20个字符', trigger: 'blur' }
  ],
  currentPassword: [{ validator: validateCurrentPassword, trigger: 'blur' }],
  password: [
    {
      validator: (_: unknown, value: string, callback: (err?: Error) => void) => {
        if (value && value.length < 6) {
          callback(new Error('密码长度至少 6 位'))
        } else {
          callback()
        }
      },
      trigger: 'blur',
    },
  ],
  passwordConfirm: [{ validator: validatePasswordConfirm, trigger: 'blur' }],
}

function loadCurrent() {
  const u = mainStore.user
  if (!u) {
    router.push('/login')
    return
  }
  form.id = (u as any).id || ''
  form.username = (u as any).username || ''
  form.name = (u as any).name || ''
  form.role = (u as any).role || 'user'
  form.currentPassword = ''
  form.password = ''
  form.passwordConfirm = ''
  // authSource 缺失时按本地账号处理（老版本 store 可能没这个字段）
  const src = (u as any).authSource
  canChangePassword.value = src ? src !== 'keycloak' : true
}

async function handleSave() {
  if (!formRef.value) return
  const valid = await formRef.value.validate().catch(() => false)
  if (!valid) return

  saving.value = true
  try {
    const data: Record<string, any> = { name: form.name }
    if (form.password) {
      data.newPassword = form.password
      data.currentPassword = form.currentPassword
    }

    // 走「改自己」的接口（PUT /api/auth/me）；PUT /api/users/:id 需要管理员权限，
    // 普通用户用它必然 403 —— 这正是改不了的原因
    const res = await authApi.updateProfile(data)
    if (res?.success) {
      ElMessage.success('个人信息已更新')
      // 同步 store 里的姓名（顶部栏/侧边栏都读它）
      if (mainStore.user) {
        ;(mainStore.user as any).name = res.name || form.name
      }
      form.currentPassword = ''
      form.password = ''
      form.passwordConfirm = ''
    } else {
      ElMessage.error(res?.error || '更新失败')
    }
  } catch (e: any) {
    ElMessage.error(e?.message || '更新失败')
  } finally {
    saving.value = false
  }
}

function handleClose() {
  // 如果有上一级路由则返回，否则回首页
  if (window.history.length > 1) {
    router.back()
  } else {
    router.push('/')
  }
}

onMounted(loadCurrent)
</script>

<style scoped>
.profile-container {
  display: flex;
  justify-content: center;
  align-items: center;
  min-height: 100vh;
  padding: 24px;
  background: linear-gradient(135deg, #F5F5F7 0%, #EAF2FE 100%);
}

.profile-card {
  width: 560px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.1);
}

.profile-card :deep(.el-form-item) {
  margin-bottom: 18px;
}

.profile-card :deep(.el-card__body) {
  padding: 20px 28px 28px;
}

.card-header {
  text-align: center;
}

.title {
  font-size: 24px;
  font-weight: bold;
  color: #0B1B32;
}

.form-tip {
  margin-left: 12px;
  color: #909399;
  font-size: 12px;
}

.form-tip-block {
  margin-top: 6px;
  color: #909399;
  font-size: 12px;
  line-height: 1.5;
}

/* 密码框 + 眼睛按钮：眼睛在输入框紧外右 */
.password-wrapper {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}
.password-wrapper .el-input {
  flex: 1;
  min-width: 0;
}
.password-toggle {
  cursor: pointer;
  color: #c0c4cc;
  font-size: 18px;
  transition: color 0.2s;
  flex-shrink: 0;
}
.password-toggle.is-active {
  color: #409eff;
}
.password-toggle:hover {
  color: #409eff;
}

/* 按钮一行三个 */
.action-row {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
</style>
