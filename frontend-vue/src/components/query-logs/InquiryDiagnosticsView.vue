<script setup lang="ts">
import ReportRevisions from "./ReportRevisions.vue"
import { computed, onBeforeUnmount, ref, watch, nextTick, useId } from "vue"
import { useRoute, useRouter } from "vue-router"
import {
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  Download,
  RefreshCw,
  Search,
  Bot,
  UserRound,
} from "@lucide/vue"
import { TabsRoot, TabsList, TabsTrigger, TabsContent } from "reka-ui"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseDrawer from "@/components/ui/BaseDrawer.vue"
import KnowledgeHits from "./KnowledgeHits.vue"
import AuditOwnerSummary from "./AuditOwnerSummary.vue"
import AuditOwnershipFilters from "./AuditOwnershipFilters.vue"
import { diagnosticMethodUsage, diagnosticStatus, diagnosticStatusLabel as label, diagnosticStatusTone, diagnosticDeliveryLabel, diagnosticExecutionAnomaly } from "@/lib/diagnosticPresentation"
import { keepReadingPosition } from "@/lib/readingPosition"
import {
  AgentApiError,
  exportDiagnostic,
  getDiagnosticRound,
  getDiagnosticSession,
  getQueryLogSession,
  listDiagnosticSessions,
} from "@/lib/agentApi"
import { logDate, logDuration } from "@/lib/queryLogPresentation"
import type {
  DiagnosticDetail,
  DiagnosticRound,
  DiagnosticSessionDetail,
  DiagnosticSessionList,
} from "@/types/inquiryDiagnostics"
import type { LogRound } from "@/types/queryLogs"
import "@/styles/inquiryDiagnostics.css"

defineEmits<{ close: [] }>()
const route = useRoute(),
  router = useRouter()
const filterId = useId()
const selectedId = computed(() =>
  typeof route.query.diagnosticSession === "string" ? route.query.diagnosticSession : "",
)
const selectedRequest = computed(() =>
  typeof route.query.diagnosticRound === "string" ? route.query.diagnosticRound : "",
)
const list = ref<DiagnosticSessionList>(),
  session = ref<DiagnosticSessionDetail>(),
  detail = ref<DiagnosticDetail>()
const originalRounds = ref<LogRound[]>([])
const queryValue=(key:string,fallback="")=>typeof route.query[key]==="string"?route.query[key]:fallback
const search = ref(queryValue("diagnosticSearch")),
  owner = ref(queryValue("diagnosticUsername")),
  range = ref(queryValue("diagnosticRange","7d")),
  status = ref(queryValue("diagnosticStatus","all"))
const ownerOrg = ref(queryValue("diagnosticOrg",queryValue("org_code"))), ownerUser = ref(queryValue("diagnosticUser",queryValue("user_id"))), orgSearch = ref(queryValue("diagnosticOrgSearch"))
function selectOrg(code:string) { ownerOrg.value=code;ownerUser.value="";return loadList(true) }
const roundSearch = ref(""),
  roundStatus = ref("all"),
  roundRange = ref("all"),
  tab = ref("explanation"),
  eventFilter = ref("key")
const format = ref<"txt" | "json">("txt")
const page = ref<HTMLElement>(), drawer = ref<{ scrollElement?: HTMLElement }>()
const expanded = ref(new Set<string>())
const readingStates = new Map<string, {tab: string; filter: string; expanded: Set<string>}>()
let lastRequest = "", refreshVersion = 0
const cursor = ref(""),
  previousCursors = ref<string[]>([])
const error = ref(""),
  busy = ref(false),
  detailBusy = ref(false),
  exporting = ref(false)
let listAbort: AbortController | undefined,
  sessionAbort: AbortController | undefined,
  roundAbort: AbortController | undefined
const dateOptions = [
  { value: "today", label: "今天" },
  { value: "7d", label: "近 7 天" },
  { value: "all", label: "全部日期" },
]
const statusOptions = [
  { value: "all", label: "全部状态" },
  { value: "anomaly", label: "有过程异常" },
  { value: "failed", label: "执行失败" },
  { value: "recovered", label: "已完成 · 有过程记录" },
  { value: "normal", label: "已完成 · 无过程异常" },
  { value: "running", label: "执行中" },
  { value: "cancelled", label: "已取消" },
  { value: "unknown", label: "状态未记录" },
]
const formatOptions = [
  { value: "txt" as const, label: "TXT" },
  { value: "json" as const, label: "JSON" },
]
const eventOptions = [
  { value: "key", label: "关键过程" },
  { value: "all", label: "全部事件" },
  { value: "model", label: "模型" },
  { value: "tool", label: "工具" },
  { value: "backend", label: "后端" },
  { value: "failure", label: "异常事件" },
]
const matches = (round: DiagnosticRound, filter: string) =>
  filter === "all" ||
  (filter === "anomaly" && diagnosticExecutionAnomaly(round)) ||
  (filter === "failed" && diagnosticStatus(round) === "failed") ||
  (["running", "cancelled", "unknown"].includes(filter) && diagnosticStatus(round) === filter) ||
  (filter === "recovered" &&
    diagnosticExecutionAnomaly(round) &&
    diagnosticStatus(round) === "success") ||
  (filter === "normal" && !diagnosticExecutionAnomaly(round) && diagnosticStatus(round) === "success")
const visibleItems = computed(() => list.value?.items ?? [])
const since = (filter: string) =>
  filter === "all"
    ? 0
    : Date.parse(
        new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) + "T00:00:00+08:00",
      ) - (filter === "7d" ? 6 * 86400000 : 0)
const visibleRounds = computed(
  () =>
    session.value?.rounds.filter(
      (round, index) => {
        const history = original(round.request_id)
        const keyword = roundSearch.value.trim().toLowerCase()
        const text = [String(history?.number ?? index + 1), history?.question ?? "", round.model_name, round.request_id]
        return matches(round, roundStatus.value) && round.started_at >= since(roundRange.value) &&
          text.some(value => value.toLowerCase().includes(keyword))
      },
    ) ?? [],
)
const missingRounds = computed(() =>
  originalRounds.value.filter(
    (round) => !session.value?.more && !session.value?.rounds.some((item) => item.request_id === round.request_id),
  ),
)
const anomalies = computed(() => visibleRounds.value.filter(diagnosticExecutionAnomaly))
const anomalyIndex = computed(() =>
  anomalies.value.findIndex((round) => round.request_id === selectedRequest.value),
)
const showLocate = computed(
  () => anomalies.value.length > 1 || (anomalies.value.length === 1 && anomalyIndex.value < 0),
)
const events = computed(
  () =>
    detail.value?.events.filter(
      (event) =>
        eventFilter.value === "all" ||
        (eventFilter.value === "key" && keyEventIds.value.has(event.event_id)) ||
        (eventFilter.value === "failure"
          ? ["failed", "warning"].includes(event.outcome)
          : event.event_type.startsWith(eventFilter.value + ".")),
    ) ?? [],
)
const keyEventIds = computed(() => {
  const record = detail.value
  const issues = new Set(record?.assessment?.issues.map(issue => issue.event_id) ?? [])
  return new Set(record?.events.filter(event => issues.has(event.event_id) || [
    "request.start", "request.resume", "tool.finished", "query.task.failed", "retry.start",
    "delivery.result", "run.end",
  ].includes(event.event_type)).map(event => event.event_id) ?? [])
})
const modelCalls = computed(
  () =>
    detail.value?.events
      .filter((event) => event.event_type === "model.call.start")
      .map((event) => ({
        start: event,
        events: detail.value!.events.filter(
          (item) => item.fields.model_call_id === event.fields.model_call_id,
        ),
      })) ?? [],
)
const failureEvidence = computed(() => {
  const record = detail.value
  const issue = record?.assessment?.issues[0]
  if (issue) return [issue.explanation, issue.evidence].filter(Boolean).join("。")
  const failure = record?.events.find(
    (event) => event.event_type === "model.stream.end" && event.outcome === "failed",
  )
  if (!failure) return ""
  const transport = record?.events.find(
    (event) =>
      event.event_type === "model.transport" &&
      event.fields.model_call_id === failure.fields.model_call_id,
  )
  const facts: string[] = []
  if (typeof transport?.fields.status === "number")
    facts.push("模型网关返回 HTTP " + transport.fields.status)
  if (failure.fields.error_code === "MODEL_FIRST_RESPONSE_TIMEOUT") facts.push("首次有效输出未收到")
  else if (failure.fields.error_code === "MODEL_STREAM_IDLE_EXCEEDED")
    facts.push("有效输出中途停顿")
  if (typeof failure.fields.duration_ms === "number")
    facts.push("调用耗时 " + logDuration(failure.fields.duration_ms))
  if (failure.fields.timeout_source === "agent_progress_watchdog")
    facts.push("Agent 进度计时器触发")
  return facts.join("，")
})
const trace = computed(() => detail.value?.context?.trace)
const knowledge = computed(() => detail.value?.context_trace ??
  detail.value?.events.find(event => event.event_type === "context.ready")?.fields)
const methodUsage = computed(() => detail.value ? diagnosticMethodUsage(detail.value) : null)
const eventTime = (value: number) =>
  logDate(value, true) + "." + String(value % 1000).padStart(3, "0")
const fieldTitle: Record<string, string> = {
  session_id: "会话 ID",
  request_id: "请求 ID",
  operation_id: "执行 ID",
  model_name: "模型名称",
  first_output_ms: "首次有效输出 (ms)",
  last_output_ms: "最后有效输出 (ms)",
  response_headers_ms: "响应头 (ms)",
  context_tokens_estimated: "上下文估算 Token",
  context_window: "上下文窗口",
  max_tokens: "输出上限",
  input_tokens: "输入 Token",
  output_tokens: "输出 Token",
  total_tokens: "总 Token",
  error_code: "错误码",
  failure_stage: "失败阶段",
  provider_request_ids: "上游请求编号",
  duration_ms: "耗时 (ms)",
  status: "状态",
  model_call_id: "模型调用 ID",
  actual_days: "实际日期跨度（天）",
  max_days: "日期跨度上限（天）",
  reason_code: "具体原因码",
  error_type: "异常类型",
  exception_type: "异常类型",
  frames: "代码位置",
  error_reference: "后端错误关联号",
  task_id: "查询任务 ID",
  tool_call_id: "工具调用 ID",
  effective_events: "有效输出次数",
  first_response_timeout_ms: "首次有效输出阈值（ms）",
  stream_idle_timeout_ms: "输出停顿阈值（ms）",
  timeout_source: "超时触发来源",
  stop_reason: "结束原因",
  http_status: "HTTP 状态",
  selection: "取数策略",
  date_preset: "日期策略",
  row_count: "已生成数据条数",
  failed_queries: "失败查询数",
  unfinished_queries: "未完成项数",
  delivery_result: "业务结果状态",
  tool: "工具",
  route: "后端接口",
  method: "请求方法",
  retryable: "是否可重试",
  org_count: "机构数量",
  metric_count: "指标数量",
  max_retries: "重试上限",
  connection_ready_ms: "连接就绪（ms）",
  body_sent_ms: "请求体发送（ms）",
  headers_sent_ms: "请求头发送（ms）",
  fetch_ms: "HTTP 请求耗时（ms）",
  connection_reused: "是否复用连接",
  socket_idle_ms: "连接空闲时长（ms）",
  usage_unknown_calls: "用量未知的模型调用数",
  known_total_tokens: "已知 Token 合计",
  usage_known_calls: "用量已知的模型调用数",
  model_calls: "模型调用数",
  tool_calls: "工具调用数",
  retries: "重试次数",
  compactions: "上下文压缩次数",
}
const eventTitle: Record<string, string> = {
  "request.start": "接纳请求",
  "request.resume": "恢复请求",
  "harness.run.start": "Harness 开始执行",
  "harness.run.resume": "Harness 恢复执行",
  "context.prepare": "准备上下文",
  "model.call.start": "发起模型调用",
  "model.payload": "模型请求组装",
  "model.transport": "模型网关传输",
  "model.stream.end": "模型输出结束",
  "model.response": "模型返回",
  "model.usage": "模型 Token 用量",
  "tool.proposed": "提出工具调用",
  "tool.arguments_normalized": "自动调整参数结构",
  "tool.schema_failed": "参数校验未通过",
  "tool.admitted": "工具准入",
  "tool.blocked": "工具调用拦截",
  "tool.executed": "执行工具",
  "tool.finished": "工具执行结束",
  "query.task.failed": "内部查询失败",
  "delivery.result": "生成业务结果",
  "context.ready": "上下文已就绪",
  "skill.context": "分析方法目录和自动提供的正文",
  "skill.read": "通过工具读取分析方法",
  "harness.turn.start": "开始执行本轮步骤",
  "harness.turn.end": "本轮步骤结束",
  "backend.response": "后端响应",
  "backend.failed": "后端调用失败",
  "retry.scheduled": "安排重试",
  "retry.start": "自动重试",
  "retry.end": "重试结束",
  "compaction.start": "上下文压缩开始",
  "compaction.end": "上下文压缩结束",
  "run.end": "本轮结束",
}
const display = (value: unknown) =>
  value === null || value === undefined
    ? "未知"
    : typeof value === "string"
      ? value
      : JSON.stringify(value)
const original = (id: string) => originalRounds.value.find((round) => round.request_id === id)
const selectedNumber = computed(() => original(selectedRequest.value)?.number ??
  (session.value?.rounds.findIndex(round => round.request_id === selectedRequest.value) ?? -1) + 1)
function setExpanded(key: string, event: Event) {
  const node = event.target
  if (!(node instanceof HTMLDetailsElement) || !node.isConnected) return
  const next = new Set(expanded.value)
  if (node.open) next.add(key)
  else next.delete(key)
  expanded.value = next
}
function restoreFocus(event: Event) {
  event.preventDefault()
  document.getElementById("inspect-diagnostic-" + lastRequest)?.focus({ preventScroll: true })
}
async function locateEvent(id: string) {
  eventFilter.value = "all"
  tab.value = "timeline"
  expanded.value = new Set([...expanded.value, "event:" + id])
  await nextTick()
  const node = document.getElementById("diagnostic-event-" + id) as HTMLDetailsElement | null
  if (!node) return
  node.scrollIntoView({ block: "center", behavior: "smooth" })
  node.querySelector("summary")?.focus()
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : "运行诊断暂不可用")
function go(id?: string, requestId?: string) {
  void router
    .push({
      query: {
        ...route.query,
        view: "diagnostics",
        diagnosticSession: id || undefined,
        diagnosticRound: requestId || undefined,
      },
    })
    .catch((cause) => (error.value = message(cause)))
}
async function loadList(reset = false) {
  if (reset) {
    cursor.value = ""
    previousCursors.value = []
    await router.replace({query:{...route.query,diagnosticSearch:search.value||undefined,diagnosticUsername:owner.value||undefined,
      diagnosticOrg:ownerOrg.value||undefined,diagnosticUser:ownerUser.value||undefined,diagnosticOrgSearch:orgSearch.value||undefined,
      diagnosticRange:range.value,diagnosticStatus:status.value}})
  }
  listAbort?.abort()
  const controller = new AbortController()
  listAbort = controller
  busy.value = true
  error.value = ""
  try {
    const result = await listDiagnosticSessions(
      {
        session_name: search.value.trim(),
        username: owner.value.trim(),
        range: range.value,
        cursor: cursor.value,
        status: status.value,
        org_code:ownerOrg.value,user_id:ownerUser.value,org_search:orgSearch.value,
      },
      controller.signal,
    )
    if (!controller.signal.aborted) list.value = result
  } catch (cause) {
    if (!controller.signal.aborted) {
      if (cause instanceof AgentApiError && [401, 403, 404].includes(cause.status)) list.value = undefined
      error.value = message(cause)
    }
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}
async function loadSession() {
  sessionAbort?.abort()
  const controller = new AbortController()
  sessionAbort = controller
  const id = selectedId.value
  error.value = ""
  busy.value = true
  try {
    const result = await getDiagnosticSession(id, controller.signal)
    if (controller.signal.aborted) return
    session.value = result
    if (result.can_read_log ?? result.own) {
      try {
        const log = await getQueryLogSession(id, controller.signal)
        if (!controller.signal.aborted) originalRounds.value = log.rounds
      } catch (cause) {
        if (!controller.signal.aborted && cause instanceof AgentApiError && [401, 403, 404].includes(cause.status)) originalRounds.value = []
        /* 业务日志独立授权，诊断仍可读取。 */
      }
    } else originalRounds.value = []
  } catch (cause) {
    if (!controller.signal.aborted) {
      if (cause instanceof AgentApiError && [401, 403, 404].includes(cause.status)) {
        session.value = undefined; originalRounds.value = []; detail.value = undefined
      }
      error.value = message(cause)
    }
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}
async function loadRound() {
  roundAbort?.abort()
  error.value = ""
  if (!selectedId.value || !selectedRequest.value) { detailBusy.value = false; return }
  const controller = new AbortController()
  roundAbort = controller
  detailBusy.value = true
  try {
    const record = await getDiagnosticRound(
      selectedId.value,
      selectedRequest.value,
      controller.signal,
    )
    if (!controller.signal.aborted) detail.value = record
  } catch (cause) {
    if (!controller.signal.aborted) {
      if (cause instanceof AgentApiError && [401, 403, 404].includes(cause.status)) detail.value = undefined
      error.value = message(cause)
    }
  } finally {
    if (!controller.signal.aborted) detailBusy.value = false
  }
}
watch(selectedId, (id) => {
  if (id) listAbort?.abort()
  else sessionAbort?.abort()
  session.value = undefined
  originalRounds.value = []
  return id ? loadSession() : loadList()
}, { immediate: true })
watch([selectedId, selectedRequest], ([id, request], previous) => {
  if (previous?.[0] && previous[1]) readingStates.set(previous.join("/"), {
    tab: tab.value, filter: eventFilter.value, expanded: new Set(expanded.value),
  })
  if (request) lastRequest = request
  const state = readingStates.get([id, request].join("/"))
  tab.value = state?.tab ?? "explanation"
  eventFilter.value = state?.filter ?? "key"
  expanded.value = new Set(state?.expanded)
  detail.value = undefined
  return loadRound()
}, { immediate: true })
async function refresh() {
  const key = route.fullPath
  const revision = ++refreshVersion
  await keepReadingPosition([page.value, drawer.value?.scrollElement], () => selectedId.value
    ? Promise.all([loadSession(), selectedRequest.value ? loadRound() : Promise.resolve()])
    : loadList(), () => route.fullPath === key && revision === refreshVersion)
}
onBeforeUnmount(() => {
  listAbort?.abort()
  sessionAbort?.abort()
  roundAbort?.abort()
})
function nextPage() {
  if (!list.value?.next_cursor) return
  previousCursors.value.push(cursor.value)
  cursor.value = list.value.next_cursor
  return loadList()
}
function prevPage() {
  cursor.value = previousCursors.value.pop() ?? ""
  return loadList()
}
async function locate() {
  const round = anomalies.value[(anomalyIndex.value + 1) % anomalies.value.length]
  if (!round) return
  go(selectedId.value, round.request_id)
  await nextTick()
  document
    .getElementById("diagnostic-" + round.request_id)
    ?.scrollIntoView({ block: "nearest", behavior: "smooth" })
}
async function download(requests?: string[]) {
  exporting.value = true
  error.value = ""
  try {
    await exportDiagnostic(selectedId.value, format.value, requests)
  } catch (cause) {
    error.value = message(cause)
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <div ref="page" class="query-log-page diagnostic-page">
    <div class="am-topbar">
      <div class="am-topbar-left">
        <span>工作台</span><ChevronRight /><button class="diagnostic-link" @click="$emit('close')">
          问数日志</button
        ><ChevronRight /><span>运行诊断</span
        ><template v-if="selectedId"><ChevronRight /><span>会话详情</span></template>
      </div>
    </div>
    <div class="am-body">
      <BaseAlert v-if="error" title="运行诊断读取失败" variant="destructive" class="mb-4">{{
        error
      }}</BaseAlert>
      <template v-if="!selectedId">
        <div class="am-page-heading">
          <div>
            <h1>运行诊断</h1>
            <p class="am-description">查看请求执行、模型调用及异常证据</p>
          </div>
          <BaseButton variant="outline" :disabled="busy" @click="refresh"
            ><RefreshCw />刷新</BaseButton
          >
        </div>
        <div class="diagnostic-tabs">
          <button @click="$emit('close')">会话日志</button
          ><button aria-pressed="true">运行诊断</button>
        </div>
        <div class="am-stats">
          <div class="am-stat">
            <p class="am-stat-label">当前页会话</p>
            <p class="am-stat-number">{{ list?.items.length ?? "—" }}</p>
          </div>
          <div class="am-stat">
            <p class="am-stat-label">当前页诊断轮次</p>
            <p class="am-stat-number">
              {{ list?.items.reduce((sum, item) => sum + item.round_count, 0) ?? "—" }}
            </p>
          </div>
          <div class="am-stat">
            <p class="am-stat-label">有过程异常的轮次</p>
            <p class="am-stat-number">
              {{ list?.items.reduce((sum, item) => sum + item.anomaly_count, 0) ?? "—" }}
            </p>
          </div>
        </div>
        <form class="am-toolbar diagnostic-toolbar" @submit.prevent="loadList(true)">
          <div class="diagnostic-filter-field diagnostic-filter-search">
            <label :for="`${filterId}-session`">会话名称</label>
            <div class="am-search"><Search aria-hidden="true" /><input :id="`${filterId}-session`" v-model="search" placeholder="名称关键词" aria-label="会话名称" /></div>
          </div>
          <div class="diagnostic-filter-field diagnostic-filter-range">
            <label :for="`${filterId}-range`">时间范围</label>
            <BaseSelect :id="`${filterId}-range`" v-model="range" :options="dateOptions" aria-label="日期范围" />
          </div>
          <div class="diagnostic-filter-field diagnostic-filter-status">
            <label :for="`${filterId}-status`">状态</label>
            <BaseSelect :id="`${filterId}-status`" v-model="status" :options="statusOptions" aria-label="异常状态" />
          </div>
          <AuditOwnershipFilters :facets="list?.facets" :org-code="ownerOrg" :user-id="ownerUser" v-model:org-search="orgSearch"
            v-model:user-search="owner" :disabled="busy" @update:org-code="selectOrg" @update:user-id="ownerUser=$event;loadList(true)" />
          <BaseButton class="diagnostic-filter-submit" variant="outline" size="lg" type="submit" :disabled="busy">查询</BaseButton>
        </form>
        <div v-if="busy && !list" class="diagnostic-empty">正在读取诊断记录…</div>
        <div v-else class="diagnostic-table-wrap" :aria-busy="busy">
          <table class="am-table diagnostic-table">
            <thead>
              <tr>
                <th>会话名称</th>
                <th>创建用户与归属机构</th>
                <th>诊断轮次</th>
                <th>过程异常轮次</th>
                <th>最后状态</th>
                <th>最近活动时间</th>
                <th scope="col" class="text-center!">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in visibleItems" :key="item.session_id">
                <td>
                  <button class="diagnostic-name" @click="go(item.session_id)">
                    {{ item.title }}</button>
                </td>
                <td>
                  <AuditOwnerSummary v-if="item.owner" :owner="item.owner" />
                  <span v-else>{{ item.owner_username || item.owner_display_name || "账号未记录" }}</span>
                </td>
                <td>{{ item.round_count }}{{ item.more ? "+" : "" }}</td>
                <td>
                  {{ item.anomaly_count }}
                </td>
                <td>
                  <span
                    v-if="item.latest"
                    class="diagnostic-badge"
                    :class="diagnosticStatusTone(item.latest)"
                    >{{ label(item.latest) }}</span
                  ><span v-else>无诊断记录</span>
                </td>
                <td>{{ logDate(item.last_active_at) }}</td>
                <td class="text-center">
                  <BaseButton
                    variant="ghost"
                    size="sm"
                    :aria-label="`查看会话：${item.title}`"
                    @click="go(item.session_id)"
                    >查看</BaseButton
                  >
                </td>
              </tr>
              <tr v-if="!visibleItems.length">
                <td colspan="7" class="diagnostic-empty">当前页没有符合条件的会话</td>
              </tr>
            </tbody>
          </table>
          <div class="diagnostic-pagination">
            <div>
              <BaseButton variant="outline" :disabled="!previousCursors.length" @click="prevPage"
                >上一页</BaseButton
              ><BaseButton variant="outline" :disabled="!list?.next_cursor" @click="nextPage"
                >下一页</BaseButton
              >
            </div>
          </div>
        </div>
      </template>
      <template v-else>
        <BaseButton variant="ghost" class="mb-4" @click="go()"
          ><ArrowLeft />返回会话列表</BaseButton
        >
        <div v-if="busy && !session" class="diagnostic-empty">正在读取会话…</div>
        <template v-else-if="session">
          <div class="am-page-heading">
            <div>
              <h1>{{ session.title }}</h1>
              <AuditOwnerSummary :owner="session.owner" />
              <p class="am-description">
                <template v-if="!session.owner">{{ session.owner_username || session.owner_display_name || "账号未记录" }}
                <template v-if="session.owner_username && session.owner_display_name && session.owner_display_name !== session.owner_username"> · {{ session.owner_display_name }}</template></template>
                · {{ session.rounds.length }} 轮诊断
                <span v-if="anomalies.length" class="diagnostic-badge info"
                  >{{ anomalies.length }} 轮含过程记录</span
                >
              </p>
            </div>
            <div class="diagnostic-actions">
              <BaseButton variant="outline" :disabled="busy || detailBusy" @click="refresh"><RefreshCw />刷新</BaseButton>
              <BaseButton v-if="showLocate" variant="outline" @click="locate"
                ><CircleAlert />{{
                  anomalyIndex < 0
                    ? "查看过程记录（" + anomalies.length + "）"
                    : "下一处记录（" + (anomalyIndex + 1) + "/" + anomalies.length + "）"
                }}</BaseButton
              >
              <BaseSelect v-model="format" :options="formatOptions" aria-label="导出格式" />
              <BaseButton
                variant="outline"
                :disabled="exporting || !session.rounds.length || session.more"
                @click="download()"
                ><Download />导出会话</BaseButton
              >
            </div>
          </div>
          <div class="diagnostic-toolbar diagnostic-round-toolbar">
            <span>对话记录 · {{ visibleRounds.length }} 轮</span>
            <div class="diagnostic-actions">
              <label class="am-search"
                ><Search /><input
                  v-model="roundSearch"
                  placeholder="搜索轮次、问题或请求 ID"
                  aria-label="搜索轮次、问题或请求 ID" /></label
              ><BaseSelect
                v-model="roundRange"
                :options="dateOptions"
                aria-label="轮次日期"
              /><BaseSelect
                v-model="roundStatus"
                :options="statusOptions"
                aria-label="轮次状态"
              /><BaseButton
                variant="ghost"
                :disabled="!visibleRounds.length || exporting"
                @click="download(visibleRounds.map((round) => round.request_id))"
                >导出筛选</BaseButton
              >
            </div>
          </div>
          <p v-if="session.more" class="diagnostic-notice">
            当前显示最近 100 条诊断。可输入完整请求 ID 查阅更早的记录。
            <BaseButton v-if="roundSearch.trim() && !visibleRounds.length" variant="outline" @click="go(selectedId,roundSearch.trim())">按请求 ID 查询</BaseButton>
          </p>
          <div class="diagnostic-grid" :aria-busy="busy">
            <div>
              <article
                v-for="round in visibleRounds"
                :id="'diagnostic-' + round.request_id"
                :key="round.request_id"
                class="diagnostic-turn"
                :class="{ selected: round.request_id === selectedRequest }"
              >
                <div class="diagnostic-turn-head">
                  <span
                    ><Clock />第
                    {{ original(round.request_id)?.number ?? session.rounds.indexOf(round) + 1 }} 轮
                    · {{ logDate(round.started_at) }}</span
                  ><span class="diagnostic-badge" :class="diagnosticStatusTone(round)">{{
                    label(round)
                  }}</span>
                </div>
                <div v-if="(session.can_read_log ?? session.own) && original(round.request_id)" class="diagnostic-message">
                  <UserRound />
                  <div>
                    <small>用户提问</small>
                    <p>{{ original(round.request_id)?.question }}</p>
                  </div>
                </div>
                <div v-if="(session.can_read_log ?? session.own) && original(round.request_id)" class="diagnostic-message">
                  <Bot />
                  <div>
                    <small>系统回答</small>
                    <p v-for="answer in original(round.request_id)?.answers" :key="answer">
                      {{ answer }}
                    </p>
                  </div>
                </div>
                <div v-else class="diagnostic-message">
                  <Bot />
                  <div>
                    <small>执行模型</small>
                    <p>{{ round.model_name }}</p>
                    <p v-if="round.error_code">{{ round.error_code }}</p>
                  </div>
                </div>
                <div class="diagnostic-turn-foot">
                  <span
                    >{{ logDuration(round.duration_ms) }} · {{ round.summary.retries }} 次重试 ·
                    {{ round.capture_level === "detailed" ? "详细记录" : "正常摘要" }}</span
                  ><BaseButton :id="'inspect-diagnostic-' + round.request_id" variant="ghost" :aria-expanded="selectedRequest === round.request_id" @click="go(selectedId, round.request_id)"
                    >{{ selectedRequest === round.request_id ? "正在查看" : "运行诊断"
                    }}<ChevronRight
                  /></BaseButton>
                </div>
              </article>
              <template v-if="roundStatus === 'all' && roundRange === 'all' && !roundSearch"
                ><article v-for="round in missingRounds" :key="round.id" class="diagnostic-turn">
                  <div class="diagnostic-turn-head">
                    <span>第 {{ round.number }} 轮 · {{ round.question }}</span
                    ><span>未记录或已清理</span>
                  </div>
                </article>
                <template v-if="!(session.can_read_log ?? session.own) || !originalRounds.length"
                  ><article
                    v-for="round in session.missing_rounds"
                    :key="round.request_id"
                    class="diagnostic-turn"
                  >
                    <div class="diagnostic-turn-head">
                      <span>{{ logDate(round.started_at) }} · 对话记录</span
                      ><span>未记录或已清理</span>
                    </div>
                  </article></template
                ></template
              >
              <p
                v-if="
                  !visibleRounds.length && !missingRounds.length && !session.missing_rounds.length
                "
                class="diagnostic-empty"
              >
                没有可用的诊断记录
              </p>
            </div>
          </div>
          <BaseDrawer ref="drawer" :open="Boolean(selectedRequest)" :title="`第 ${selectedNumber || '—'} 轮 · 运行诊断`"
            description="执行状态、业务结果与过程证据分别记录" content-class="query-log-page diagnostic-page am-reading-drawer"
            @update:open="!$event && go(selectedId)" @close-auto-focus="restoreFocus">
            <template #actions><BaseButton variant="outline" :disabled="busy || detailBusy" aria-label="刷新本轮诊断" @click="refresh"><RefreshCw />刷新</BaseButton></template>
            <BaseAlert v-if="error" title="诊断更新未完成" variant="destructive" class="mb-4">{{ error }}</BaseAlert>
            <aside class="diagnostic-inspector" :aria-busy="detailBusy" aria-label="本轮运行诊断">
              <div class="diagnostic-inspector-head">
                <div>
                  <p class="am-description">节点：{{ detail?.node_id ?? (detailBusy ? "正在读取诊断" : "未记录") }}</p>
                </div>
                <div class="diagnostic-actions">
                  <BaseButton
                    variant="outline"
                    :disabled="!detail || exporting"
                    @click="download([selectedRequest])"
                    ><Download />导出本轮</BaseButton
                  >
                </div>
              </div>
              <div v-if="detailBusy && !detail" class="diagnostic-empty">正在读取本轮诊断…</div>
              <template v-else-if="detail">
                <div
                  class="diagnostic-summary"
                  :class="diagnosticStatusTone(detail)"
                >
                  <strong
                    >{{ label(detail) }} ·
                    {{ detail.capture_level === "detailed" ? "详细记录" : "正常摘要" }}</strong
                  >
                  <p v-if="diagnosticExecutionAnomaly(detail)" class="diagnostic-process-note">{{ diagnosticStatus(detail) === 'success' ? '本轮已正常结束，过程中的异常和恢复记录保留如下。' : '过程记录保留如下，执行状态以本轮终态为准。' }}</p>
                  <p v-if="!detail.assessment && failureEvidence">{{ failureEvidence }}</p>
                  <p>业务结果：{{ detail.assessment?.delivery_label ?? diagnosticDeliveryLabel(detail) }}。</p>
                  <p v-if="detail.assessment">{{ detail.assessment.delivery }}</p>
                  <p v-if="original(selectedRequest)?.access_restricted">
                    历史结果当前不可访问，不能据此确认用户已看到回答。执行记录与结果访问状态分别保留。
                  </p>
                  <p v-if="detail.truncated || detail.capture_warnings.length">
                    记录可能不完整 · {{ detail.dropped_event_count }} 条省略 ·
                    {{ detail.capture_warnings.join("、") }}
                  </p>
                </div>
                <div class="diagnostic-metrics">
                  <div>
                    <small>总耗时</small><strong>{{ logDuration(detail.duration_ms) }}</strong>
                  </div>
                  <div>
                    <small>模型调用</small><strong>{{ detail.summary.model_calls }} 次</strong>
                  </div>
                  <div>
                    <small>重试</small><strong>{{ detail.summary.retries }} 次</strong>
                  </div>
                  <div>
                    <small>总 Token</small
                    ><strong>{{ detail.summary.total_tokens?.toLocaleString() ?? "未知" }}</strong>
                  </div>
                </div>
                <TabsRoot v-model="tab"
                  ><TabsList class="am-detail-tabs"
                    ><TabsTrigger value="explanation" class="am-detail-tab">流程诊断说明</TabsTrigger
                    ><TabsTrigger value="timeline" class="am-detail-tab">技术时间线</TabsTrigger
                    ><TabsTrigger value="model" class="am-detail-tab">模型与 Token</TabsTrigger
                    ><TabsTrigger value="request" class="am-detail-tab"
                      >请求信息</TabsTrigger
                    ></TabsList
                  >
                  <TabsContent value="explanation" class="diagnostic-explanation">
                    <section><h4>用户原问</h4><p>{{ detail.explanation?.business_goal ?? original(selectedRequest)?.question ?? '原问题未记录或当前不可访问' }}</p>
                      <p class="am-description">对话第 {{ (detail.context?.round_number ?? selectedNumber) || '未记录' }} 轮 · 本轮模型请求 {{ detail.summary.model_calls }} 次 · 工具 {{ detail.summary.tool_calls }} 次 · 自动重试 {{ detail.summary.retries }} 次</p>
                      <p>实际目标 · {{ trace?.goal || "未记录或当前不可访问" }}</p>
                      <p>继承目标 · {{ trace?.parent_round ? "第 " + trace.parent_round + " 轮" : "未记录可核实的来源轮次" }}</p>
                      <p v-if="trace?.parent_goal">原目标 · {{ trace.parent_goal }}</p>
                      <p v-for="item in detail.context?.history" :key="item.round_number" class="am-description">第 {{ item.round_number }} 轮原问 · {{ item.question }}</p>
                    </section>
                    <section class="break-words">
                      <h4>实际查询与回答来源</h4>
                      <p v-for="item in trace?.conditions" :key="item">{{ item }}</p>
                      <p v-if="!trace?.conditions.length">未记录可核实的机构、指标及统计日。</p>
                      <p>比较基期 · {{ trace?.bases.join("、") || "回执未单列，可在执行详情核对查询条件" }}</p>
                      <p>校验与异常 · {{ trace?.checks.join("、") || "无可用的异常回执" }}</p>
                      <p>交付来源 · {{ trace?.delivery || "未记录" }}</p>
                      <ReportRevisions :notes="trace?.revision_notes" />
                      <details v-if="trace?.sources.length"><summary>查看来源与段落引用</summary>
                        <p v-for="item in trace.sources" :key="item" class="break-all">{{ item }}</p>
                      </details>
                    </section>
                    <section>
                      <h4>调用与耗时</h4>
                      <p>已记录输入 {{ detail.summary.input_tokens ?? '未知' }} · 输出 {{ detail.summary.output_tokens ?? '未知' }} Token · 缺少用量 {{ detail.summary.usage_unknown_calls }} 次</p>
                      <p>服务端首段 {{ logDuration(trace?.first_visible_ms ?? null) }} · 模型合计 {{ logDuration(detail.execution?.model_ms ?? null) }}</p>
                      <p class="am-description">服务端首段不包含浏览器绘制时间。未独立采集的网络和渲染耗时无法拆分。</p>
                      <p>各次模型首个输出（毫秒） · {{ trace?.model_first_token_ms.join("、") || "未记录" }}</p>
                      <details v-if="trace?.steps.length"><summary>逐次调用与已记录用量</summary>
                        <p v-for="step in trace.steps" :key="step.id">{{ step.name }} · {{ step.note }} · {{ logDuration(step.duration_ms) }}<template v-if="step.usage"> · 输入 {{ step.usage.input_tokens ?? '未知' }} / 输出 {{ step.usage.output_tokens ?? '未知' }} / 缓存读 {{ step.usage.cache_read_tokens ?? '未知' }} / 缓存写 {{ step.usage.cache_write_tokens ?? '未知' }} Token</template></p>
                      </details>
                    </section>
                    <section class="break-all">
                      <h4>业务知识与查询方案</h4>
                      <p>知识修订 · {{ knowledge?.knowledge_revision || "未记录" }}</p>
                      <p>命中条目标识 · {{ knowledge?.knowledge_entry_hashes === "" ? "未命中" : knowledge?.knowledge_entry_hashes || "未记录" }}</p>
                      <KnowledgeHits v-if="knowledge" :key="detail.request_id" :fields="knowledge" />
                      <p>关联指标 {{ knowledge?.knowledge_metric_count ?? "未记录" }} · 可用方案 {{ knowledge?.knowledge_plan_count ?? "未记录" }}</p>
                      <p v-for="plan in trace?.plans" :key="plan">执行方案 · {{ plan }}</p>
                      <p v-if="!trace?.plans.length">未记录已执行方案，候选命中不能证明实际执行。</p>
                    </section>
                    <section>
                      <h4>提示词与分析方法</h4>
                      <p class="break-all">问数提示词 {{ detail.prompt_version_number ? 'v' + detail.prompt_version_number : '' }} · {{ detail.prompt_version ?? "未记录" }}</p>
                      <p class="break-all">Skill 版本 · {{ detail.skill_version ?? "未记录" }}</p>
                      <p class="am-description">首段上下文大小（字节） · 机构 {{ knowledge?.organization_bytes ?? "未记录" }} · 知识 {{ knowledge?.knowledge_bytes ?? "未记录" }} · 方法 {{ knowledge?.method_bytes ?? "未记录" }} · 历史 {{ knowledge?.history_source_bytes ?? "未记录" }} · 目标 {{ knowledge?.target_bytes ?? "未记录" }}</p>
                      <p v-if="methodUsage">可用目录 · {{ methodUsage.catalog }} · 自动提供正文 · {{ methodUsage.attached }} · 工具读取正文 · {{ methodUsage.read }}</p>
                      <p v-if="methodUsage?.incomplete" class="am-description">方法记录不完整，仅列出已确认的事件。未记录的内容无法判断是否提供或读取。</p>
                      <p class="am-description">读取记录仅说明本轮工具成功返回正文，回答是否正确应用方法仍需核对。</p>
                    </section>
                    <template v-if="detail.explanation">
                      <section v-for="issue in detail.explanation.issues" :key="issue.event_id">
                        <h4>{{ issue.location }}</h4><p><b>已确认事实：</b>{{ issue.confirmed_fact }}</p>
                        <p><b>预期：</b>{{ issue.expected }}</p><p><b>恢复过程：</b>{{ issue.recovery }}</p>
                        <p><b>{{ issue.cause_status === 'confirmed_constraint' ? '已确认约束' : '待核查原因' }}：</b>{{ issue.cause }}</p>
                        <BaseButton variant="ghost" size="sm" @click="locateEvent(issue.event_id)">查看对应证据</BaseButton>
                        <details><summary>技术标识与错误码</summary><p>{{ issue.code }} · {{ issue.event_id }}</p></details>
                      </section>
                      <section><h4>实际执行步骤与关键输入输出</h4>
                        <p v-if="!detail.explanation.steps.length">此记录未采集详细步骤，不能据此还原完整调用链。</p>
                        <ol><li v-for="step in detail.explanation.steps.slice(0,6)" :key="step.event_id">
                          <strong>{{ step.action }}<template v-if="step.model_request"> · {{ step.model_request.label }}</template></strong>
                          <p v-if="step.input">{{ step.input_summary }}</p><p>观察结果：{{ step.output.status || '状态未采集' }}<template v-if="step.output.rows !== null"> · {{ step.output.rows }} 条数据</template></p>
                          <BaseButton size="sm" variant="ghost" @click="locateEvent(step.event_id)">核对证据</BaseButton>
                        </li></ol><p v-if="detail.explanation.steps.length>6" class="am-description">先显示 6 / {{ detail.explanation.steps.length }} 个关键步骤；完整步骤及其输入输出可在技术时间线或导出文件中核查。</p>
                      </section>
                      <section><h4>最终影响与记录完整性</h4><p>{{ detail.explanation.business_result }}</p>
                        <p class="am-description">原始模型请求体、隐藏思考和业务结果行不采集；旧记录缺失的上下文或条件不会补造。</p>
                        <details><summary>查看缺失、截断及未采集项</summary><dl class="diagnostic-fields"><template v-for="(value,key) in detail.explanation.completeness" :key="key"><dt>{{ key }}</dt><dd>{{ display(value) }}</dd></template></dl></details>
                      </section>
                    </template>
                    <template v-else><section v-for="issue in detail.assessment?.issues" :key="issue.event_id"><h4>{{ issue.explanation }}</h4><p>已观察：{{ issue.evidence || '旧记录未采集具体输入输出' }}</p><p>待核查原因：现有证据不足以判定根因。</p><BaseButton variant="ghost" size="sm" @click="locateEvent(issue.event_id)">查看对应证据</BaseButton></section></template>
                  </TabsContent>
                  <TabsContent value="timeline">
                    <div class="diagnostic-event-toolbar">
                      <span>显示 {{ events.length }} / {{ detail.events.length }} 个事件 · 按执行顺序</span
                      ><BaseSelect
                        v-model="eventFilter"
                        :options="eventOptions"
                        aria-label="事件筛选"
                      />
                    </div>
                    <p v-if="!events.length" class="diagnostic-empty">
                      {{
                        detail.capture_level === "summary"
                          ? "正常轮次仅保存汇总统计"
                          : "暂无匹配事件"
                      }}
                    </p>
                    <details
                      v-for="event in events"
                      :key="event.event_id"
                      :id="'diagnostic-event-' + event.event_id"
                      class="diagnostic-event"
                      :class="diagnosticStatus(detail) === 'success' ? 'info' : event.outcome"
                      :open="expanded.has('event:' + event.event_id)"
                      @toggle="setExpanded('event:' + event.event_id, $event)"
                    >
                      <summary>
                        <span
                          ><small>{{ eventTime(event.occurred_at) }} · {{ event.node_id }}</small
                          ><strong>{{ eventTitle[event.event_type] ?? (event.event_type.startsWith('harness.') ? 'Harness 执行事件' : event.event_type) }}</strong
                          ><small v-if="event.fields.error_code">{{
                            event.fields.error_code
                          }}</small></span
                        ><ChevronRight />
                      </summary>
                      <small>{{ event.event_type }}</small>
                      <small> · 原始状态：{{ event.outcome }}</small>
                      <dl class="diagnostic-fields">
                        <template v-for="(value, key) in event.fields" :key="key"
                          ><dt>{{ fieldTitle[key] ?? key }}</dt>
                          <dd>{{ display(value) }}</dd></template
                        >
                      </dl>
                    </details>
                  </TabsContent>
                  <TabsContent value="model"
                    ><dl class="diagnostic-fields">
                      <template v-for="(value, key) in detail.summary" :key="key"
                        ><dt>{{ fieldTitle[key] ?? key }}</dt>
                        <dd>{{ display(value) }}</dd></template
                      >
                    </dl>
                    <details
                      v-for="(call, index) in modelCalls"
                      :key="call.start.event_id"
                      class="diagnostic-event"
                      :open="expanded.has('model:' + call.start.event_id)"
                      @toggle="setExpanded('model:' + call.start.event_id, $event)"
                    >
                      <summary>
                        <strong
                          >{{ typeof call.start.fields.model_request_number === 'number' ? '本轮模型请求序号 ' + call.start.fields.model_request_number : '本段已采集模型请求序号 ' + (index + 1) }} · {{ call.start.fields.model_name }} · {{ typeof call.start.fields.attempt === 'number' ? (call.start.fields.attempt > 1 ? '自动重试第 ' + (call.start.fields.attempt - 1) + ' 次' : '首次尝试') : '尝试序号未采集' }}</strong
                        ><ChevronRight />
                      </summary>
                      <div
                        v-for="event in call.events"
                        :key="event.event_id"
                        class="diagnostic-call"
                      >
                        <small>{{ eventTitle[event.event_type] ?? event.event_type }}</small>
                        <dl class="diagnostic-fields">
                          <template v-for="(value, key) in event.fields" :key="key"
                            ><dt>{{ fieldTitle[key] ?? key }}</dt>
                            <dd>{{ display(value) }}</dd></template
                          >
                        </dl>
                      </div>
                    </details></TabsContent
                  >
                  <TabsContent value="request"
                    ><dl class="diagnostic-fields">
                      <template
                        v-for="(value, key) in Object.fromEntries(
                          Object.entries(detail).filter(
                            ([key]) => !['events', 'summary'].includes(key),
                          ),
                        )"
                        :key="key"
                        ><dt>{{ fieldTitle[key] ?? key }}</dt>
                        <dd>{{ display(value) }}</dd></template
                      >
                    </dl></TabsContent
                  >
                </TabsRoot>
              </template>
              <p v-else class="diagnostic-empty">本轮诊断不可用</p>
            </aside>
          </BaseDrawer>
        </template>
      </template>
    </div>
  </div>
</template>
