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
  Users,
  MessageCircle,
  MessagesSquare,
  MessageSquareText,
  SearchX,
  TriangleAlert,
  X,
} from "@lucide/vue"
import PageHeader from "@/components/PageHeader.vue"
import AppShell from "@/components/AppShell.vue"
import DiagnosticRoundTable from "@/components/query-logs/DiagnosticRoundTable.vue"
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
import { listQueryLogSessions, listDiagnosticRounds } from "@/lib/agentApi"
import {
  dateOptions,
  durationOptions,
  issueOptions,
  stageOptions,
  resultOptions,
  logOptions,
  presentSession,
  usageStat,
} from "@/lib/auditSessions"
import { logDate, logStatusText } from "@/lib/queryLogPresentation"
import { keepReadingPosition } from "@/lib/readingPosition"
import type { LogSessionList } from "@/types/queryLogs"
import type { DiagnosticRoundList } from "@/types/inquiryDiagnostics"
import "@/styles/queryLogs.css"
import "@/styles/auditSessions.css"

const route = useRoute(),
  router = useRouter()
const auth = useAuth()
const admin = computed(() => canAccess(auth.user.value, "query-runs"))
// KeepAlive 会保留日志页，聊天页的 session 和搜索参数不能触发日志查询或详情抽屉。
const logQuery = computed(() =>
  route.name === "query-runs" && admin.value ? route.query : undefined,
)
const diagnostic = computed(() => logQuery.value?.view === "diagnostics")
const text = (key: string) => {
  const value = logQuery.value?.[key]
  return typeof value === "string" ? value : ""
}
// 共用筛选条件，同时识别旧诊断页面的独立链接。
const filterValue = (key: string, previous: string) =>
  (diagnostic.value && text(previous)) || text(key)
const diagnosticFilters = computed(() => {
  const old = text("diagnosticStatus")
  const preset = new Map([
    ["anomaly", "anomaly"],
    ["recovered", "anomaly"],
    ["normal", "normal"],
  ])
  return {
    kind:
      text("kind") ||
      preset.get(old) ||
      (["running", "cancelled", "unknown", "waiting_user"].includes(old) ? "all" : "attention"),
    status: old === "recovered" ? "success" : preset.get(old) ? "all" : old || "all",
    stage: text("stage") || "all",
    duration: text("duration") || "0",
  }
})
const filters = computed(() => {
  const range = filterValue("range", "diagnosticRange")
  return {
    search: filterValue("q", "diagnosticSearch"),
    range: dateOptions.find((item) => item.value === range)?.value ?? ("7d" as const),
    status: diagnostic.value ? diagnosticFilters.value.status : text("status") || "all",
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
const searchHint = computed(() => (diagnostic.value ? "搜索问题或请求 ID" : "搜索会话或对话内容"))
const page = ref<HTMLElement>()
const logs = ref<LogSessionList>()
const diagnostics = ref<DiagnosticRoundList>()
const hasProcessCounts = ref(true)
const loading = ref(false),
  error = ref("")
const result = computed(() => (diagnostic.value ? diagnostics.value : logs.value))
const pageNumber = computed(() => result.value?.page ?? 1)
const pages = computed(() =>
  Math.max(1, Math.ceil((result.value?.total ?? 0) / (result.value?.page_size || 10))),
)
const hasNext = computed(() => pageNumber.value < pages.value)
const facets = computed(() => result.value?.facets)
const selected = computed(() => (diagnostic.value ? text("diagnosticSession") : text("session")))
const rows = computed(() => (logs.value?.items ?? []).map(presentSession))
const stats = computed(() => {
  if (diagnostic.value) {
    const d = diagnostics.value?.stats
    return [
      {
        icon: CircleX,
        title: "执行失败",
        value: d?.failed,
        tone: d?.failed ? ("danger" as const) : undefined,
      },
      {
        icon: TriangleAlert,
        title: "过程异常",
        value: d?.anomalies,
        tone: d?.anomalies ? ("warning" as const) : undefined,
        hint: "按筛选范围统计轮次。一轮可能同时出现多种问题，已完成的问答也可能有过程异常。",
      },
      {
        icon: Clock3,
        title: "响应过慢",
        value: d?.slow,
        hint: d ? "整轮耗时达到 " + d.slow_ms / 1000 + " 秒，仅作排查提示。" : undefined,
      },
      { icon: MessagesSquare, title: "涉及会话", value: d?.sessions },
    ]
  }
  const s = logs.value?.stats,
    ms = s?.average_duration_ms
  return [
    { icon: MessagesSquare, title: "会话总数", value: s?.sessions },
    { icon: MessageCircle, title: "问答总轮数", value: s?.rounds },
    { icon: Users, ...usageStat(logs.value) },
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
    kind: undefined,
    stage: undefined,
    duration: undefined,
    errors: undefined,
    issues: undefined,
    org_code: undefined,
    org_search: undefined,
    user_id: undefined,
    user_search: undefined,
  })
}
function setStatus(value: string) {
  if (diagnostic.value)
    change({
      diagnosticStatus: value,
      kind: ["running", "waiting_user", "cancelled", "unknown"].includes(value)
        ? "all"
        : diagnosticFilters.value.kind,
    })
  else
    change({
      status: value === "has_failure" ? undefined : value,
      errors: value === "has_failure" ? "true" : undefined,
    })
}
let trigger: HTMLElement | null = null
function openSession(id: string, event: MouseEvent, request?: string) {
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
        diagnosticRound: request,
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
  change({ page: String(pageNumber.value + step) })
}
function toggleOrder() {
  change({ order: filters.value.order === "desc" ? "asc" : undefined })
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
      const response = await listDiagnosticRounds(
        {
          ...common,
          ...diagnosticFilters.value,
          search: search.trim(),
          page: text("page") || "1",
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
    logQuery.value &&
    JSON.stringify([
      auth.user.value?.id,
      admin.value,
      diagnostic.value,
      filters.value,
      diagnostic.value && diagnosticFilters.value,
      text("page"),
    ]),
  (key) => {
    if (!key) {
      clearTimeout(timer)
      controller?.abort()
      return
    }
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
          </button>
        </div>
      </PageHeader>
      <div class="audit-toolbar list-toolbar" :class="{ 'audit-filter-rounds': diagnostic }">
        <BaseSearch v-model="search" :label="searchHint" :maxlength="4000" />
        <div class="audit-date">
          <CalendarDays />
          <BaseSelect
            :model-value="filters.range"
            :options="dateOptions"
            aria-label="时间范围"
            @update:model-value="change({ range: $event })"
          />
        </div>
        <template v-if="diagnostic">
          <BaseSelect
            class="audit-kind"
            aria-label="异常类型"
            :model-value="diagnosticFilters.kind"
            :options="issueOptions"
            @update:model-value="
              change({
                kind: $event,
                diagnosticStatus: undefined,
                stage: ['all', 'normal', 'denied'].includes($event)
                  ? undefined
                  : diagnosticFilters.stage,
              })
            "
          />
          <BaseSelect
            class="audit-stage"
            aria-label="发生环节"
            :model-value="diagnosticFilters.stage"
            :options="stageOptions"
            @update:model-value="change({ stage: $event })"
          />
          <BaseSelect
            class="audit-duration"
            aria-label="耗时下限"
            :model-value="diagnosticFilters.duration"
            :options="durationOptions"
            @update:model-value="change({ duration: $event })"
          />
        </template>
        <BaseSelect
          class="audit-status"
          aria-label="执行状态"
          :model-value="filters.errors ? 'has_failure' : filters.status"
          :options="diagnostic ? resultOptions : logOptions"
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
          v-if="!diagnostic"
          class="list-switch"
          :label="admin && hasProcessCounts ? '仅看异常' : '仅看失败'"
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
        <DiagnosticRoundTable
          v-if="diagnostic && diagnostics"
          :items="diagnostics.items"
          :order="filters.order"
          @sort="toggleOrder"
          @select="(row, event) => openSession(row.session_id, event, row.request_id)"
        />
        <table v-else aria-label="会话日志" :class="{ 'audit-admin': admin }">
          <thead>
            <tr>
              <th>会话主题</th>
              <th v-if="admin" class="audit-name">提问人</th>
              <th v-if="admin" class="audit-org">
                <BaseTooltip content="会话创建时提问人所属机构，资料来源可在详情查看"
                  ><span>所属机构</span></BaseTooltip
                >
              </th>
              <th class="audit-number">轮数</th>
              <th class="audit-final">最后状态</th>
              <th
                class="audit-time"
                :aria-sort="filters.order === 'asc' ? 'ascending' : 'descending'"
              >
                <button type="button" @click="toggleOrder">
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
                  <BaseTooltip :content="row.title">
                    <button type="button">
                      <span>{{ row.title }}</span>
                    </button>
                  </BaseTooltip>
                  <BaseTooltip
                    v-if="(row.issues || row.failed) && row.status !== 'failed'"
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
        <div v-if="!result.items.length" class="audit-empty">
          <SearchX />{{ diagnostic ? "没有符合条件的诊断轮次" : "没有符合条件的会话" }}
          <BaseButton
            v-if="diagnostic && diagnosticFilters.kind !== 'all'"
            variant="link"
            @click="
              change({
                kind: 'all',
                diagnosticStatus: undefined,
                stage: undefined,
                duration: undefined,
              })
            "
            >查看全部轮次</BaseButton
          ><BaseButton variant="link" @click="clearFilters">清空筛选</BaseButton>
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
        <span>{{ pageNumber }} / {{ pages }}</span>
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
        :search="diagnostic ? '' : filters.search"
        :admin="admin"
        :can-evaluate="canAccess(auth.user.value, 'evaluations')"
        :diagnostic="diagnostic"
        @close="closeSession"
        @restore-focus="restoreFocus"
      />
    </div>
  </AppShell>
</template>
