<script setup lang="ts">
import { canAccess } from "@/config/navigation"
import { computed, onBeforeUnmount, ref, watch } from "vue"
import { useRoute, useRouter, type LocationQueryRaw } from "vue-router"
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleX,
  Clock3,
  ListChecks,
  MessageCircle,
  MessagesSquare,
  MessageSquareText,
  SearchX,
  TriangleAlert,
  X,
} from "@lucide/vue"
import PageHeader from "@/components/PageHeader.vue"
import AppShell from "@/components/AppShell.vue"
import AuditOwnershipFilters from "@/components/query-logs/AuditOwnershipFilters.vue"
import AuditSessionDrawer from "@/components/query-logs/AuditSessionDrawer.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSearch from "@/components/ui/BaseSearch.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import LoadingSkeleton from "@/components/ui/LoadingSkeleton.vue"
import { useAuth } from "@/composables/useAuth"
import { listQueryLogSessions, listDiagnosticSessions } from "@/lib/agentApi"
import { dateOptions, diagnosticOptions, logOptions, presentSession } from "@/lib/auditSessions"
import { logDate, logStatusText } from "@/lib/queryLogPresentation"
import { keepReadingPosition } from "@/lib/readingPosition"
import type { LogSessionList } from "@/types/queryLogs"
import type { DiagnosticSessionList } from "@/types/inquiryDiagnostics"
import "@/styles/queryLogs.css"
import "@/styles/auditSessions.css"

const route = useRoute(),
  router = useRouter()
const auth = useAuth()
const admin = computed(() => canAccess(auth.user.value, "query-runs"))
// KeepAlive 会保留日志页，聊天页的 session 和搜索参数不能触发日志查询或详情抽屉。
const logQuery = computed(() => route.name === "query-runs" && admin.value ? route.query : undefined)
const diagnostic = computed(() => logQuery.value?.view === "diagnostics")
const text = (key: string) => {
  const value = logQuery.value?.[key]
  return typeof value === "string" ? value : ""
}
// 共用筛选条件，同时识别旧诊断页面的独立链接。
const filterValue = (key: string, previous: string) =>
  (diagnostic.value && text(previous)) || text(key)
const filters = computed(() => {
  const range = filterValue("range", "diagnosticRange")
  return {
    search: filterValue("q", "diagnosticSearch"),
    range: dateOptions.find((item) => item.value === range)?.value ?? ("7d" as const),
    status: text(diagnostic.value ? "diagnosticStatus" : "status") || "all",
    org_code: filterValue("org_code", "diagnosticOrg"),
    org_search: filterValue("org_search", "diagnosticOrgSearch"),
    user_id: filterValue("user_id", "diagnosticUser"),
    user_search: filterValue("user_search", "diagnosticUsername"),
    errors: !diagnostic.value && text("errors") === "true",
    issues: text("issues") === "true",
    order: text("order") === "asc" ? ("asc" as const) : ("desc" as const),
  }
})
const search = ref(filters.value.search)
const searchHint = computed(() => (diagnostic.value ? "搜索会话名称" : "搜索会话或对话内容"))
const page = ref<HTMLElement>()
const logs = ref<LogSessionList>()
const diagnostics = ref<DiagnosticSessionList>()
const hasProcessCounts = ref(true)
const loading = ref(false),
  error = ref("")
const cursors = ref<string[]>([])
const pageNumber = computed(() =>
  diagnostic.value ? cursors.value.length + 1 : (logs.value?.page ?? 1),
)
const logPages = computed(() =>
  Math.max(1, Math.ceil((logs.value?.total ?? 0) / (logs.value?.page_size || 10))),
)
const hasNext = computed(() =>
  diagnostic.value ? Boolean(diagnostics.value?.next_cursor) : pageNumber.value < logPages.value,
)
const result = computed(() => (diagnostic.value ? diagnostics.value : logs.value))
const facets = computed(() => result.value?.facets)
const selected = computed(() => (diagnostic.value ? text("diagnosticSession") : text("session")))
const rows = computed(() => {
  const items = (result.value?.items ?? []).map(presentSession)
  // 旧版服务不接受时间排序。仅当结果完整时才在本地排序，不能把本页当全量。
  if (!hasNext.value && pageNumber.value === 1) {
    items.sort((a, b) => (filters.value.order === "asc" ? a.time - b.time : b.time - a.time))
  }
  return items
})
const warningCount = computed(
  () => diagnostics.value?.anomaly_sessions ?? rows.value.filter((r) => r.issues).length,
)
const stats = computed(() => {
  if (diagnostic.value) {
    const count = (key: "rounds" | "issues") =>
      result.value ? rows.value.reduce((sum, row) => sum + (row[key] ?? 0), 0) : undefined
    return [
      { icon: MessagesSquare, title: "本页会话", value: result.value?.items.length },
      { icon: ListChecks, title: "本页诊断轮次", value: count("rounds") },
      {
        icon: TriangleAlert,
        title: "本页过程异常轮次",
        value: count("issues"),
        tone: count("issues") ? ("warning" as const) : undefined,
      },
    ]
  }
  const s = logs.value?.stats,
    ms = s?.average_duration_ms
  return [
    { icon: MessagesSquare, title: "会话数", value: s?.sessions },
    { icon: MessageCircle, title: "问答轮数", value: s?.rounds },
    {
      icon: CircleX,
      title: "失败轮数",
      value: s?.failed_rounds,
      tone: s?.failed_rounds ? ("danger" as const) : undefined,
    },
    {
      icon: Clock3,
      title: "平均响应耗时",
      value: ms === null || ms === undefined ? undefined : (ms / 1000).toFixed(1),
      unit: ms === null || ms === undefined ? "" : "秒",
    },
  ]
})
const chips = computed(() => {
  const f = filters.value
  return [
    {
      key: "org_code",
      label: facets.value?.organizations.find((i) => i.value === f.org_code)?.label || f.org_code,
    },
    { key: "org_search", label: f.org_search && "机构 · " + f.org_search },
    {
      key: "user_id",
      label: facets.value?.users.find((i) => i.value === f.user_id)?.label || f.user_id,
    },
    { key: "user_search", label: f.user_search && "提问人 · " + f.user_search },
  ].filter((item) => item.label)
})
function navigationError() {
  error.value = "页面切换未完成，请重试。"
}
function change(values: LocationQueryRaw) {
  if (!logQuery.value) return
  const f = filters.value
  void router
    .replace({
      query: {
        ...route.query,
        page: undefined,
        diagnosticOrg: undefined,
        diagnosticOrgSearch: undefined,
        diagnosticUser: undefined,
        diagnosticUsername: undefined,
        diagnosticSearch: undefined,
        diagnosticRange: undefined,
        q: f.search || undefined,
        range: f.range,
        org_code: f.org_code || undefined,
        org_search: f.org_search || undefined,
        user_id: f.user_id || undefined,
        user_search: f.user_search || undefined,
        ...values,
      },
    })
    .catch(navigationError)
}
function switchView(toDiagnostics: boolean) {
  if (toDiagnostics === diagnostic.value) return
  change({ view: toDiagnostics ? "diagnostics" : undefined, q: search.value || undefined })
}
function setOwner(kind: "org" | "user", value: string, fuzzy: boolean) {
  const user = { user_id: undefined, user_search: undefined }
  if (kind === "org")
    change({ ...user, org_code: fuzzy ? undefined : value, org_search: fuzzy ? value : undefined })
  else change({ user_id: fuzzy ? undefined : value, user_search: fuzzy ? value : undefined })
}
function clearFilters() {
  search.value = ""
  change({
    q: undefined,
    range: undefined,
    status: undefined,
    diagnosticStatus: undefined,
    errors: undefined,
    issues: undefined,
    org_code: undefined,
    org_search: undefined,
    user_id: undefined,
    user_search: undefined,
  })
}
function setStatus(value: string) {
  if (diagnostic.value) change({ diagnosticStatus: value })
  else
    change({
      status: value === "has_failure" ? undefined : value,
      errors: value === "has_failure" ? "true" : undefined,
    })
}
let trigger: HTMLElement | null = null
function openSession(id: string, event: MouseEvent) {
  const target = event.currentTarget as HTMLElement
  trigger = target.querySelector("button")
  void router
    .push({
      query: {
        ...route.query,
        session: diagnostic.value ? undefined : id,
        diagnosticSession: diagnostic.value ? id : undefined,
        round: undefined,
        tab: undefined,
        diagnosticRound: undefined,
      },
    })
    .catch(navigationError)
}
function closeSession() {
  if (!logQuery.value) return
  void router
    .replace({
      query: {
        ...route.query,
        session: undefined,
        round: undefined,
        tab: undefined,
        diagnosticSession: undefined,
        diagnosticRound: undefined,
      },
    })
    .catch(navigationError)
}
function restoreFocus(event: Event) {
  if (trigger?.isConnected) {
    event.preventDefault()
    trigger.focus({ preventScroll: true })
  }
}
function movePage(step: number) {
  if (!diagnostic.value) return change({ page: String(pageNumber.value + step) })
  if (step < 0) cursors.value.pop()
  else if (diagnostics.value?.next_cursor) cursors.value.push(diagnostics.value.next_cursor)
  return load()
}
let controller: AbortController | undefined
async function load(refresh = false) {
  controller?.abort()
  controller = new AbortController()
  const { signal } = controller
  loading.value = true
  error.value = ""
  if (!refresh) {
    logs.value = undefined
    diagnostics.value = undefined
  }
  const { errors, issues, status, search, ...common } = filters.value
  try {
    if (diagnostic.value) {
      const response = await listDiagnosticSessions(
        {
          ...common,
          session_name: search.trim(),
          username: common.user_search,
          cursor: cursors.value[cursors.value.length - 1] || "",
          status: issues && status === "all" ? "anomaly" : status,
          anomalies_only: String(issues),
        },
        signal,
      )
      if (!signal.aborted) diagnostics.value = response
    } else {
      const params = {
        ...common,
        search,
        status,
        errors_only: errors || (issues && (!admin.value || !hasProcessCounts.value)),
        include_anomalies: admin.value,
        anomalies_only: admin.value && issues && hasProcessCounts.value,
        page: Math.max(1, Number(text("page")) || 1),
        page_size: 10,
      }
      let response = await listQueryLogSessions(params, signal)
      if (signal.aborted) return
      if (admin.value && response.items.length) {
        hasProcessCounts.value = response.items[0]?.anomaly_count !== undefined
        if (params.anomalies_only && !hasProcessCounts.value) {
          response = await listQueryLogSessions(
            { ...params, anomalies_only: false, errors_only: true },
            signal,
          )
        }
      }
      if (!signal.aborted) logs.value = response
    }
  } catch (cause) {
    if (!signal.aborted) {
      logs.value = undefined
      diagnostics.value = undefined
      error.value = cause instanceof Error ? cause.message : "数据加载失败，请重试。"
    }
  } finally {
    if (!signal.aborted) loading.value = false
  }
}
function refresh() {
  const key = route.fullPath
  return keepReadingPosition(
    [page.value],
    () => load(true),
    () => key === route.fullPath,
  )
}
let timer: ReturnType<typeof setTimeout> | undefined
watch(search, (value) => {
  clearTimeout(timer)
  if (logQuery.value && value !== filters.value.search)
    timer = setTimeout(() => change({ q: value || undefined }), 300)
})
watch(
  () => filters.value.search,
  (value) => {
    search.value = value
  },
)
watch(
  () =>
    logQuery.value && JSON.stringify([
      auth.user.value?.id,
      admin.value,
      diagnostic.value,
      filters.value,
      text("page"),
    ]),
  (key) => {
    if (!key) {
      clearTimeout(timer)
      controller?.abort()
      return
    }
    cursors.value = []
    return load()
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  clearTimeout(timer)
  controller?.abort()
})
</script>

<template>
  <AppShell>
    <div ref="page" class="query-log-page">
      <PageHeader title="问数日志" :stats="stats" :refreshing="loading" @refresh="refresh">
        <div class="workspace-tabs" role="group" aria-label="日志视图">
          <button type="button" :aria-pressed="!diagnostic" @click="switchView(false)">
            会话日志
          </button>
          <button v-if="admin" type="button" :aria-pressed="diagnostic" @click="switchView(true)">
            运行诊断
            <BaseTooltip
              v-if="warningCount"
              :content="
                (diagnostics?.anomaly_sessions == null ? '本页' : '当前筛选中') +
                warningCount +
                ' 个会话有过程异常'
              "
            >
              <span class="audit-count">{{ warningCount }}</span>
            </BaseTooltip>
          </button>
        </div>
      </PageHeader>
      <div class="audit-toolbar list-toolbar">
        <BaseSearch v-model="search" :label="searchHint" :maxlength="diagnostic ? 255 : 4000" />
        <div class="audit-date">
          <CalendarDays />
          <BaseSelect
            :model-value="filters.range"
            :options="dateOptions"
            aria-label="时间范围"
            @update:model-value="change({ range: $event })"
          />
        </div>
        <BaseSelect
          class="audit-status"
          aria-label="执行状态"
          :model-value="filters.errors ? 'has_failure' : filters.status"
          :options="diagnostic ? diagnosticOptions : logOptions"
          content-width="13rem"
          @update:model-value="setStatus"
        />
        <AuditOwnershipFilters
          v-if="admin"
          :facets="facets"
          :org-code="filters.org_code"
          :user-id="filters.user_id"
          :count="chips.length"
          @select="setOwner"
        />
        <BaseSwitch
          class="list-switch"
          :label="admin && (diagnostic || hasProcessCounts) ? '仅看异常' : '仅看失败'"
          :model-value="filters.issues"
          @update:model-value="change({ issues: $event ? 'true' : undefined })"
        />
      </div>
      <div v-if="admin && chips.length" class="audit-chips">
        <button
          v-for="chip of chips"
          :key="chip.key"
          type="button"
          :aria-label="'移除 ' + chip.label"
          @click="change({ [chip.key]: undefined })"
        >
          <span>{{ chip.label }}</span
          ><X />
        </button>
        <BaseButton variant="link" size="sm" @click="clearFilters">清空筛选</BaseButton>
      </div>
      <BaseAlert v-if="error" title="加载失败" variant="destructive" role="alert"
        >{{ error }}
        <BaseButton variant="link" @click="refresh">重试</BaseButton>
      </BaseAlert>
      <LoadingSkeleton v-if="loading && !result" variant="table" />
      <div v-else-if="result" :aria-busy="loading" class="audit-list">
        <table :aria-label="diagnostic ? '运行诊断' : '会话日志'" :class="{ 'audit-admin': admin }">
          <thead>
            <tr>
              <th>会话主题</th>
              <th v-if="admin" class="audit-name">提问人</th>
              <th v-if="admin" class="audit-org">
                <BaseTooltip content="会话创建时提问人所属机构，资料来源可在详情查看"
                  ><span>所属机构</span></BaseTooltip
                >
              </th>
              <th class="audit-number">{{ diagnostic ? "轮次" : "轮数" }}</th>
              <th v-if="diagnostic" class="audit-issues">过程异常</th>
              <th class="audit-final">最后状态</th>
              <th
                class="audit-time"
                :aria-sort="filters.order === 'asc' ? 'ascending' : 'descending'"
              >
                <button
                  type="button"
                  @click="change({ order: filters.order === 'desc' ? 'asc' : undefined })"
                >
                  最近活动<ArrowUp v-if="filters.order === 'asc'" /><ArrowDown v-else />
                </button>
              </th>
              <th class="audit-go" aria-label="查看详情"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id" @click="openSession(row.id, $event)">
              <td>
                <div class="audit-topic">
                  <MessageSquareText />
                  <BaseTooltip :content="[row.title, row.caption].filter(Boolean).join('\n')">
                    <button type="button">
                      <span>{{ row.title }}</span
                      ><small v-if="row.caption">{{ row.caption }}</small>
                    </button>
                  </BaseTooltip>
                  <BaseTooltip
                    v-if="!diagnostic && (row.issues || row.failed) && row.status !== 'failed'"
                    :content="row.failed ? '含失败轮次' : '有过程异常'"
                  >
                    <span
                      class="audit-warning"
                      :aria-label="row.failed ? '含失败轮次' : '有过程异常'"
                      ><TriangleAlert
                    /></span>
                  </BaseTooltip>
                </div>
              </td>
              <td v-if="admin">
                <BaseTooltip :content="row.username || row.name"
                  ><span class="audit-ellipsis">{{ row.name }}</span></BaseTooltip
                >
              </td>
              <td v-if="admin" class="audit-owner">
                <BaseTooltip :content="[row.org, row.code].filter(Boolean).join(' · ')"
                  ><span class="audit-ellipsis">{{ row.org }}</span></BaseTooltip
                >
              </td>
              <td class="audit-number">{{ row.rounds }}</td>
              <td v-if="diagnostic" class="audit-issues">
                <span v-if="row.issues" class="audit-count"><TriangleAlert />{{ row.issues }}</span
                ><span v-else class="am-muted">—</span>
              </td>
              <td>
                <span class="am-badge" :class="'is-' + row.status">{{
                  logStatusText[row.status]
                }}</span>
              </td>
              <td class="audit-time">{{ logDate(row.time) }}</td>
              <td class="audit-go"><ChevronRight /></td>
            </tr>
          </tbody>
        </table>
        <div v-if="!rows.length" class="audit-empty">
          <SearchX />没有符合条件的会话<BaseButton variant="link" @click="clearFilters"
            >清空筛选</BaseButton
          >
        </div>
      </div>
      <div v-if="!loading && (pageNumber > 1 || hasNext)" class="audit-pagination">
        <span v-if="result?.total != null">共 {{ result.total }} 条</span>
        <BaseButton
          size="icon"
          variant="outline"
          aria-label="上一页"
          :disabled="pageNumber <= 1"
          @click="movePage(-1)"
          ><ChevronLeft
        /></BaseButton>
        <span
          >{{ pageNumber }}<template v-if="!diagnostic"> / {{ logPages }}</template></span
        >
        <BaseButton
          size="icon"
          variant="outline"
          aria-label="下一页"
          :disabled="!hasNext"
          @click="movePage(1)"
          ><ChevronRight
        /></BaseButton>
      </div>
      <AuditSessionDrawer
        :session-id="selected"
        :admin="admin"
        :can-evaluate="canAccess(auth.user.value, 'evaluations')"
        :diagnostic="diagnostic"
        @close="closeSession"
        @restore-focus="restoreFocus"
      />
    </div>
  </AppShell>
</template>
