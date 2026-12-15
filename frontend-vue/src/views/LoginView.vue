<script setup lang="ts">
import {
  ArrowLeft,
  ArrowRight,
  CircleAlert,
  Eye,
  EyeOff,
  LoaderCircle,
  LockKeyhole,
  UserRound,
} from "@lucide/vue"
import { computed, onMounted, ref } from "vue"
import { useRoute, useRouter } from "vue-router"

import brandMark from "@/assets/ask-data.svg?no-inline"
import loginWave from "@/assets/login-wave.webp"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { useAuth } from "@/composables/useAuth"
import { consumeAuthFailureReason } from "@/lib/authSession"
import { getLoginOptions } from "@/lib/api"

const route = useRoute()
const router = useRouter()
const { login } = useAuth()
const username = ref("")
const password = ref("")
const showPassword = ref(false)
const loading = ref(false)
const error = ref(consumeAuthFailureReason())
const administrator = computed(() => route.name === "admin-login")
const loginMode = ref<"loading" | "password" | "sso" | "unavailable">("loading")
const passwordAction = computed(() => (showPassword.value ? "隐藏密码" : "显示密码"))
const redirect = computed(() => {
  const target = route.query.redirect
  return typeof target === "string" && target.startsWith("/") && !target.startsWith("//")
    ? target
    : administrator.value
      ? "/llm"
      : "/chat"
})

async function loadOptions() {
  // 超级管理员使用独立的密码入口，不依赖普通用户的登录方式配置。
  if (administrator.value) return
  loginMode.value = "loading"
  try {
    const { sso_enabled } = await getLoginOptions()
    if (typeof sso_enabled !== "boolean") throw new Error("登录方式无效")
    loginMode.value = sso_enabled ? "sso" : "password"
  } catch {
    loginMode.value = "unavailable"
  }
}

onMounted(loadOptions)

async function submit() {
  if (!username.value.trim() || !password.value || loading.value) return
  loading.value = true
  error.value = ""
  try {
    await login(username.value.trim(), password.value, administrator.value)
    await router.replace(redirect.value)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "登录失败，请检查账号和密码。"
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main
    class="flex h-full overflow-y-auto bg-[#f5f6f8] p-5 text-foreground sm:p-8 dark:bg-background"
  >
    <section
      class="m-auto grid w-full max-w-[944px] shrink-0 overflow-hidden rounded-[20px] border border-black/[0.07] bg-card shadow-[0_18px_60px_-15px_rgba(24,38,56,0.13),0_2px_6px_rgba(24,38,56,0.03)] md:min-h-[512px] md:grid-cols-2 dark:border-border"
      aria-labelledby="login-heading"
    >
      <div
        class="relative overflow-hidden px-7 pt-8 sm:px-12 md:bg-gradient-to-b md:from-[#f9fafb] md:to-[#e9eef4] md:pt-16 lg:px-14 dark:md:from-neutral-800 dark:md:to-neutral-900"
      >
        <div class="relative z-10 flex items-center gap-3.5 md:gap-4">
          <img :src="brandMark" alt="" class="size-11 rounded-[20%] md:size-14 dark:invert" />
          <div>
            <p class="text-2xl leading-none font-semibold tracking-[-0.04em] md:text-[32px]">
              Ask Data
            </p>
            <p
              class="mt-2 text-sm leading-none tracking-[0.06em] text-muted-foreground md:text-[15px]"
            >
              智能问数工作台
            </p>
          </div>
        </div>
        <img
          :src="loginWave"
          alt=""
          class="pointer-events-none absolute inset-x-0 bottom-0 hidden w-full select-none md:block dark:invert"
        />
      </div>

      <div class="flex flex-col justify-center px-7 py-10 sm:px-12 md:px-10 lg:px-16 lg:py-14">
        <h1 id="login-heading" class="text-2xl font-semibold tracking-tight md:text-[26px]">
          {{ administrator ? "超级管理员登录" : "用户登录" }}
        </h1>
        <BaseAlert v-if="error" class="mt-5" title="无法登录" variant="destructive">
          <template #icon><CircleAlert /></template>
          {{ error }}
        </BaseAlert>

        <form
          v-if="administrator || loginMode === 'password'"
          class="mt-8"
          :aria-busy="loading"
          @submit.prevent="submit"
        >
          <label class="form-field gap-2" for="username">
            用户名
            <span class="relative">
              <UserRound aria-hidden="true" class="field-icon" />
              <input
                id="username"
                v-model="username"
                class="form-control h-12"
                autocomplete="username"
                autocapitalize="none"
                :spellcheck="false"
                autofocus
              />
            </span>
          </label>

          <div class="form-field mt-5 gap-2">
            <label for="password">密码</label>
            <div class="relative">
              <LockKeyhole aria-hidden="true" class="field-icon" />
              <input
                id="password"
                v-model="password"
                class="form-control h-12"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="current-password"
              />
              <BaseTooltip :content="passwordAction">
                <button
                  type="button"
                  class="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  :aria-label="passwordAction"
                  aria-controls="password"
                  @click="showPassword = !showPassword"
                >
                  <EyeOff v-if="showPassword" class="size-[18px]" />
                  <Eye v-else class="size-[18px]" />
                </button>
              </BaseTooltip>
            </div>
          </div>

          <BaseButton
            class="mt-7 h-12 w-full text-[15px] disabled:opacity-70"
            type="submit"
            :disabled="loading || !username.trim() || !password"
          >
            <LoaderCircle v-if="loading" aria-hidden="true" class="motion-safe:animate-spin" />
            {{ loading ? "登录中…" : "登录" }}
          </BaseButton>
        </form>

        <div v-else-if="loginMode === 'unavailable'" class="mt-8">
          <p role="alert" class="text-sm">暂时无法获取登录方式。</p>
          <BaseButton variant="outline" class="mt-4" @click="loadOptions">重新加载</BaseButton>
        </div>
        <p v-else class="mt-8 text-sm leading-6 text-muted-foreground" role="status">
          {{ loginMode === "sso" ? "请从数字农商工作台进入智能问数。" : "正在读取登录方式…" }}
        </p>

        <RouterLink
          :to="administrator ? '/login' : '/admin/login'"
          class="mt-5 inline-flex min-h-9 items-center gap-1.5 self-center rounded-md px-2 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ArrowLeft v-if="administrator" class="size-4" aria-hidden="true" />
          {{ administrator ? "返回用户入口" : "超级管理员入口" }}
          <ArrowRight v-if="!administrator" class="size-4" aria-hidden="true" />
        </RouterLink>
      </div>
    </section>
  </main>
</template>

<style scoped>
.form-control {
  padding-inline-start: 2.75rem;
}

#password {
  padding-inline-end: 3rem;
}

.field-icon {
  position: absolute;
  top: 50%;
  left: 0.9375rem;
  width: 1.125rem;
  height: 1.125rem;
  color: var(--muted-foreground);
  pointer-events: none;
  transform: translateY(-50%);
}
</style>
