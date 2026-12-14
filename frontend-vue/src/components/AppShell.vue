<script setup lang="ts">
import brandMark from "@/assets/ask-data.svg?no-inline"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { LogOut, PanelLeftClose, PanelLeftOpen, UserRound } from "@lucide/vue"
import { RouterLink, useRoute } from "vue-router"

import BaseButton from "@/components/ui/BaseButton.vue"
import { useSidebarPreference } from "@/composables/useSidebarPreference"
import { navigationItems } from "@/config/navigation"
import { useAuth } from "@/composables/useAuth"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import { computed, ref, watch } from "vue"
import { useRouter } from "vue-router"

/**
 * AppShell 同时服务普通内容页和后续问数全屏页。
 * fullBleed 开启后移除内容最大宽度与背景光晕，供聊天等需要占满空间的页面使用。
 */
const props = withDefaults(
  defineProps<{
    fullBleed?: boolean
    contentClassName?: string
    contentPadding?: boolean
    compactNavigation?: boolean
  }>(),
  {
    fullBleed: false,
    contentClassName: "",
    contentPadding: true,
    compactNavigation: false,
  },
)

const route = useRoute()
const router = useRouter()
const auth = useAuth()
const logoutError = ref("")
const loggingOut = ref(false)
const organizationName = computed(() => auth.user.value?.org_name?.trim())
const accountRole = computed(() => auth.user.value?.role_code === "SYSTEM_ADMIN" ? "系统管理员" : "普通用户")
const accountScope = computed(() => auth.user.value?.can_query_all_organizations ? "全行可查" : "本机构可查")
const accountTitle = computed(() => `账号：${auth.user.value?.username || ""}\n所属机构：${organizationName.value || "未提供"}\n查询范围：${accountScope.value}`)
const visibleNavigationItems = computed(() => navigationItems.filter((item) => !item.adminOnly || auth.user.value?.role_code === "SYSTEM_ADMIN"))
const { isSidebarCollapsed: sidebarPreference, toggleSidebarCollapsed } = useSidebarPreference()
// 执行详情需要横向空间；临时收起不写入用户的导航偏好，关闭后自动恢复。
const inspectionNavigationExpanded = ref(false)
watch(() => props.compactNavigation, () => { inspectionNavigationExpanded.value = false })
const isSidebarCollapsed = computed(() => props.compactNavigation ? !inspectionNavigationExpanded.value : sidebarPreference.value)
function toggleNavigation() {
  if (props.compactNavigation) inspectionNavigationExpanded.value = !inspectionNavigationExpanded.value
  else toggleSidebarCollapsed()
}

/** 子路由也应高亮所属的一级导航，例如 /metrics/123 仍属于指标术语。 */
function isNavigationActive(href: string) {
  return route.path === href || route.path.startsWith(`${href}/`)
}

async function handleLogout() {
  if (loggingOut.value) return
  loggingOut.value = true
  logoutError.value = ""
  try {
    await auth.logout()
    await router.replace("/login")
  } catch {
    logoutError.value = "退出登录未完成，请检查连接后重试。"
  } finally {
    loggingOut.value = false
  }
}
</script>

<template>
  <div class="flex h-full min-h-0 overflow-hidden bg-background text-foreground [--workspace-header-height:4rem]">
    <!-- 桌面端侧边栏：宽度、留白、边框和动画与原 Next.js 版本逐项对齐。 -->
    <aside
      class="hidden shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-200 ease-out lg:flex"
      :class="isSidebarCollapsed ? 'w-20' : 'w-64'"
    >
      <!-- 品牌、会话入口和聊天标题共用高度，折叠时保持分隔线对齐。 -->
      <div class="flex h-[var(--workspace-header-height)] shrink-0 flex-col justify-center border-b border-sidebar-border" :class="isSidebarCollapsed ? 'px-3' : 'px-5'">
        <div class="flex items-center" :class="isSidebarCollapsed ? 'justify-center' : 'justify-between gap-3'">
          <!-- 折叠后悬停或键盘聚焦品牌标识，显示展开按钮。 -->
          <div v-if="isSidebarCollapsed" class="group/brand relative size-10">
            <img
              :src="brandMark"
              alt=""
              class="size-10 rounded-lg shadow-sm transition-opacity group-hover/brand:opacity-0 group-focus-within/brand:opacity-0 dark:invert"
            />
            <BaseButton
              variant="ghost"
              size="icon"
              class="absolute inset-0 opacity-0 transition-opacity group-hover/brand:opacity-100 group-focus-within/brand:opacity-100"
              aria-label="展开侧边栏"
              :aria-pressed="isSidebarCollapsed"
              @click="toggleNavigation"
            >
              <PanelLeftOpen />
            </BaseButton>
          </div>

          <template v-else>
            <RouterLink to="/chat" class="flex min-w-0 items-center gap-3" aria-label="Ask Data，进入指标问数">
              <img :src="brandMark" alt="" class="size-10 shrink-0 rounded-lg shadow-sm dark:invert" />
              <span class="min-w-0">
                <span class="block text-base leading-5 font-semibold">Ask Data</span>
                <span class="block text-xs text-muted-foreground">智能问数工作台</span>
              </span>
            </RouterLink>
            <BaseButton
              variant="ghost"
              size="icon"
              class="text-muted-foreground hover:text-foreground"
              aria-label="折叠侧边栏"
              :aria-pressed="isSidebarCollapsed"
              @click="toggleNavigation"
            >
              <PanelLeftClose />
            </BaseButton>
          </template>
        </div>
      </div>

      <!-- 桌面导航使用真实路由状态，不再依赖数组下标模拟选中项。 -->
      <nav class="flex flex-1 flex-col gap-1 p-3" :class="isSidebarCollapsed && 'items-center'" aria-label="主导航">
        <RouterLink
          v-for="item in visibleNavigationItems"
          :key="item.href"
          :to="item.href"
          class="group/nav relative flex items-center rounded-lg text-sm transition-colors"
          :class="[
            isSidebarCollapsed ? 'w-14 flex-col justify-center gap-1 px-1 py-2' : 'w-full gap-3 px-3 py-2.5',
            isNavigationActive(item.href)
              ? 'bg-primary text-primary-foreground shadow-sm'
              : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
          ]"
          :aria-label="isSidebarCollapsed ? item.label : undefined"
          :aria-current="isNavigationActive(item.href) ? 'page' : undefined"
        >
          <component :is="item.icon" class="size-4 shrink-0" />
          <span class="min-w-0" :class="isSidebarCollapsed && 'w-full'">
            <span
              class="block font-medium leading-5"
              :class="isSidebarCollapsed && 'truncate text-center text-[11px] leading-4'"
            >
              {{ item.label }}
            </span>
            <span
              class="block truncate text-xs"
              :class="[
                isSidebarCollapsed && 'hidden',
                isNavigationActive(item.href) ? 'text-primary-foreground/70' : 'text-muted-foreground',
              ]"
            >
              {{ item.description }}
            </span>
          </span>
        </RouterLink>
      </nav>

      <div class="border-t border-sidebar-border p-3">
        <BaseTooltip v-if="isSidebarCollapsed" :content="`${accountTitle}\n退出登录`"><button type="button" class="mx-auto flex size-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" aria-label="退出登录" @click="handleLogout">
          <UserRound class="size-5" />
        </button></BaseTooltip>
        <!-- 与导航共用图标和文字对齐线，账号信息直接融入侧栏，不再套独立卡片。 -->
        <div v-else class="flex items-center gap-3 px-3 py-2">
          <UserRound class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <BaseTooltip :content="accountTitle"><p tabindex="0" class="truncate text-sm font-medium leading-5">{{ organizationName || "当前账号" }}</p></BaseTooltip>
            <p class="mt-0.5 text-xs leading-4 text-muted-foreground">{{ accountRole }} · {{ accountScope }}</p>
          </div>
          <BaseTooltip content="退出登录"><BaseButton variant="ghost" size="icon" class="size-8 shrink-0 text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground" aria-label="退出登录" @click="handleLogout"><LogOut class="size-4" /></BaseButton></BaseTooltip>
        </div>
      </div>
    </aside>

    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <!-- lg 断点以下切换为原版紧凑顶部导航，当前路由同样提供选中反馈。 -->
      <header class="shrink-0 border-b bg-background/95 lg:hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <RouterLink to="/" class="flex items-center gap-2 font-semibold whitespace-nowrap">
            <img :src="brandMark" alt="" class="size-6 dark:invert" />
            Ask Data
          </RouterLink>
          <div class="ml-auto flex min-w-0 max-w-full items-center gap-2">
            <BaseTooltip :content="accountTitle">
              <BaseBadge tabindex="0" variant="secondary" class="min-w-0 gap-1">
                <span class="truncate">{{ organizationName || "当前账号" }}</span>
                <span class="shrink-0">· {{ accountScope }}</span>
              </BaseBadge>
            </BaseTooltip>
            <BaseButton variant="ghost" size="icon" class="shrink-0" aria-label="退出登录" @click="handleLogout"><LogOut /></BaseButton>
          </div>
          <nav class="flex w-full items-center justify-between gap-1 overflow-x-auto" aria-label="移动端导航">
            <BaseTooltip v-for="item in visibleNavigationItems" :key="item.href" :content="item.label"><RouterLink
              :to="item.href"
              class="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors"
              :class="isNavigationActive(item.href) && 'bg-primary text-primary-foreground'"
              :aria-current="isNavigationActive(item.href) ? 'page' : undefined"
            >
              <component :is="item.icon" class="size-4" />
              <span class="sr-only">{{ item.label }}</span>
            </RouterLink></BaseTooltip>
          </nav>
        </div>
      </header>

      <!-- 页面内容独立滚动，保证侧边栏和移动端顶部导航固定在应用框架内。 -->
      <main
        class="min-h-0 flex-1 overflow-y-auto"
        :class="fullBleed ? 'flex' : 'app-workspace-bg'"
      >
        <div
          class="min-h-0 w-full"
          :class="[
            fullBleed
              ? ['flex flex-1 flex-col', contentPadding && 'p-3']
              : 'mx-auto flex max-w-7xl flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8 lg:py-8',
            contentClassName,
          ]"
        >
          <p v-if="logoutError" role="alert" class="px-3 py-2 text-sm text-destructive">{{ logoutError }}</p>
          <slot />
        </div>
      </main>
    </div>
  </div>
</template>
