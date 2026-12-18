<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { CircleAlert, Download, ListFilter, RefreshCw, Search, TriangleAlert } from "@lucide/vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import ChatResultContent from "@/components/chat/ChatResultContent.vue"
import { getResultDetailRows } from "@/lib/resultDetails"
import { getResultCellValue, getResultColumnLabel } from "@/lib/resultColumns"
import { evaluationEvidenceResponse } from "@/lib/evaluation"
import ChatMarkdown from "@/components/chat/ChatMarkdown.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseDrawer from "@/components/ui/BaseDrawer.vue"
import LoadingSkeleton from "@/components/ui/LoadingSkeleton.vue"
import AuditOwnerSummary from "./AuditOwnerSummary.vue"
import LogRegressionDialog from "./LogRegressionDialog.vue"
import QueryLogInspector from "./QueryLogInspector.vue"
import InquiryDiagnosticsView from "./InquiryDiagnosticsView.vue"
import { dateOptions, diagnosticOptions, matchingTurn } from "@/lib/auditSessions"
import { diagnosticStatus, diagnosticExecutionAnomaly } from "@/lib/diagnosticPresentation"
import { getDiagnosticSession, getQueryLogSession, exportDiagnostic } from "@/lib/agentApi"
import { logDate, logDuration, logStatusText } from "@/lib/queryLogPresentation"
import { keepReadingPosition } from "@/lib/readingPosition"
import type { DiagnosticSessionDetail, DiagnosticRound } from "@/types/inquiryDiagnostics"
import type { LogSession, LogRound } from "@/types/queryLogs"

const props = defineProps<{
  sessionId: string
  search?: string
  admin: boolean
  diagnostic: boolean
  canEvaluate: boolean
}>()
defineEmits<{ close: []; restoreFocus: [event: Event] }>()
const route = useRoute(),
  router = useRouter()
const drawer = ref<{ scrollElement?: HTMLElement }>(),
  inspectorDrawer = ref<{ scrollElement?: HTMLElement }>()
const evidence = ref<{ refresh: () => Promise<void>; detailBusy: boolean }>()
const session = ref<LogSession>(),
  diagnosis = ref<DiagnosticSessionDetail>()
const initialized = ref(false)
const busy = ref(false),
  error = ref(""),
  logError = ref(""),
  diagnosticError = ref("")
const mode = ref<"log" | "diagnostic">("log")
const selectedKey = ref(""),
  directRequest = ref("")
const regressionRound = ref(""),
  showFilters = ref(false)
const roundSearch = ref(""),
  roundRange = ref("all"),
  roundStatus = ref("all")
const exporting = ref(false),
  format = ref<"txt" | "json">("txt")
const formatOptions = [
  { value: "txt", label: "TXT" },
  { value: "json", label: "JSON" },
] as const
const inspector = computed(() => session.value?.rounds.find((r) => r.id === route.query.round))
function replaceQuery(values: Record<string, string | undefined>) {
  void router.replace({ query: { ...route.query, ...values } }).catch(() => {
    error.value = "页面切换未完成，请重试。"
  })
}
const inspectorTab = computed({
  get: () => (route.query.tab === "request" ? "request" : "process"),
  set: (value: string) => replaceQuery({ tab: value === "request" ? value : undefined }),
})
function resetFilters() {
  directRequest.value = ""
  roundSearch.value = ""
  roundStatus.value = "all"
  roundRange.value = "all"
}
const matches = (round: DiagnosticRound, filter: string) =>
  filter === "all" ||
  (filter === "anomaly" && diagnosticExecutionAnomaly(round)) ||
  (filter === "failed" && diagnosticStatus(round) === "failed") ||
  (["running", "cancelled", "unknown"].includes(filter) && diagnosticStatus(round) === filter) ||
  (filter === "recovered" &&
    diagnosticExecutionAnomaly(round) &&
    diagnosticStatus(round) === "success") ||
  (filter === "normal" &&
    !diagnosticExecutionAnomaly(round) &&
    diagnosticStatus(round) === "success")
const since = (filter: string) =>
  filter === "all"
    ? 0
    : Date.parse(
        new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) + "T00:00:00+08:00",
      ) - (filter === "7d" ? 6 * 86400000 : 0)

interface Turn {
  key: string
  number: number
  log?: LogRound
  record?: DiagnosticRound
  request: string
  started: number | null
}
// 同一会话内请求和执行都一致才配对，缺失时不按序号补配。
const extraRecord = ref<DiagnosticRound>()
function matchOlderRecord(record: DiagnosticRound) {
  if (
    record.session_id !== props.sessionId ||
    record.request_id !== requestId.value ||
    !diagnosis.value
  )
    return
  if (diagnosis.value.rounds.some((r) => r.request_id === record.request_id)) return
  // 早于最近 100 轮的诊断，单轮接口返回执行身份后再定位原问题。
  extraRecord.value = record
  const match = turns.value.find((t) => t.record?.request_id === record.request_id)
  if (match) {
    selectedKey.value = match.key
    directRequest.value = ""
  }
}
const turns = computed(() => {
  const records = diagnosis.value?.rounds ?? []
  const index = new Map(records.map((record) => [record.request_id, record]))
  const extra = extraRecord.value
  if (extra && !index.has(extra.request_id)) index.set(extra.request_id, extra)
  const entries: Turn[] = (session.value?.rounds ?? []).map((log) => {
    const request = log.request_id || ""
    const candidate = index.get(request)
    const record =
      log.operation_id && candidate?.operation_id === log.operation_id ? candidate : undefined
    if (record) index.delete(request)
    return { key: log.id, number: log.number, request, started: log.started_at, log, record }
  })
  for (const record of index.values()) {
    entries.push({
      key: "record:" + record.request_id,
      number: 0,
      request: record.request_id,
      record,
      started: record.started_at,
    })
  }
  if (!session.value?.rounds.length) {
    for (const missing of diagnosis.value?.missing_rounds ?? []) {
      if (index.has(missing.request_id)) continue
      entries.push({
        key: "missing:" + missing.request_id,
        request: missing.request_id,
        number: 0,
        started: missing.started_at,
      })
    }
    entries.sort((a, b) => (a.started ?? 0) - (b.started ?? 0))
  }
  return entries
})
const filtered = computed(() => {
  if (mode.value === "log") return turns.value.filter((t) => t.log)
  const q = roundSearch.value.trim().toLowerCase()
  const start = since(roundRange.value)
  return turns.value.filter(
    (t) =>
      (t.started ?? 0) >= start &&
      (roundStatus.value === "all" || Boolean(t.record && matches(t.record, roundStatus.value))) &&
      [String(t.number), t.log?.question, t.record?.model_name, t.request].some((value) =>
        value?.toLowerCase().includes(q),
      ),
  )
})
const hasIssue = (t: Turn) => Boolean(t.record && diagnosticExecutionAnomaly(t.record))
const alerts = computed(() =>
  filtered.value.filter((t) => hasIssue(t) || t.log?.status === "failed"),
)
const current = computed(
  () =>
    filtered.value.find((t) => t.key === selectedKey.value) ??
    (props.diagnostic && !selectedKey.value ? alerts.value[0] : undefined) ??
    filtered.value[0],
)
const status = computed(() => {
  const turn = current.value
  if (turn?.record && mode.value === "diagnostic") return diagnosticStatus(turn.record)
  return turn?.log?.status ?? "unknown"
})
const duration = computed(() =>
  mode.value === "diagnostic"
    ? current.value?.record?.duration_ms
    : current.value?.log?.duration_ms,
)
const recordedIds = computed(() => filtered.value.filter((t) => t.record).map((t) => t.request))
const canDiagnose = computed(() => props.admin && !session.value?.legacy)
const requestId = computed(() =>
  initialized.value
    ? directRequest.value ||
      current.value?.record?.request_id ||
      (diagnosis.value?.more && current.value?.log ? current.value.request : "")
    : "",
)
const transcript = computed(() =>
  turns.value.flatMap((turn) => {
    if (!turn.log) return []
    const attachments = turn.log.access_restricted
      ? []
      : (turn.log.attachments ?? []).flatMap((e, i) => {
          const response = evaluationEvidenceResponse(e, turn.key + "-" + i)
          if (!response) return []
          const table = response.result?.table
          // 旧版或自定义列保留原表头与原值，避免按标准指标列重排后显示整行空值。
          const original =
            table?.columns.length &&
            getResultDetailRows(table.rows).some((row) => row.metric_value === undefined)
              ? table
              : null
          return [
            {
              response: original ? { ...response, result: null } : response,
              original,
              partial: e.truncated || (e.row_count ?? 0) > (table?.rows.length ?? 0),
            },
          ]
        })
    return [{ ...turn, log: turn.log, attachments }]
  }),
)
const canAdd = (log: LogRound) =>
  props.canEvaluate &&
  !session.value?.legacy &&
  !log.access_restricted &&
  ["success", "failed", "waiting_user"].includes(log.status)
function scrollToTurn(key: string) {
  void nextTick(() => {
    const container = drawer.value?.scrollElement
    if (!container) return
    if (mode.value === "diagnostic") {
      container.scrollTop = 0
      return
    }
    const node = Array.from(container.querySelectorAll<HTMLElement>("[data-turn]")).find(
      (item) => item.dataset.turn === key,
    )
    node?.scrollIntoView({ block: "start" })
  }).catch(() => {
    error.value = "未能定位到所选轮次，请在会话中查看。"
  })
}
function inspect(log: LogRound) {
  selectedKey.value = log.id
  replaceQuery({ round: log.id, tab: undefined })
}
function diagnose(turn: Turn) {
  resetFilters()
  mode.value = "diagnostic"
  selectTurn(turn)
}
function selectTurn(turn: Turn) {
  selectedKey.value = turn.key
  directRequest.value = ""
  if (props.diagnostic) replaceQuery({ diagnosticRound: turn.request || undefined })
  scrollToTurn(turn.key)
}
function changeMode(next: "log" | "diagnostic") {
  selectedKey.value = current.value?.key || ""
  directRequest.value = ""
  resetFilters()
  showFilters.value = false
  mode.value = next
  scrollToTurn(selectedKey.value)
}
function locate() {
  const index = alerts.value.findIndex((t) => t === current.value)
  const next = alerts.value[(index + 1) % alerts.value.length]
  if (next) selectTurn(next)
}
function restoreInspectorFocus(event: Event) {
  event.preventDefault()
  document.getElementById("audit-inspect-" + selectedKey.value)?.focus({ preventScroll: true })
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : "无法加载记录")
let controller: AbortController | undefined
async function load() {
  controller?.abort()
  controller = new AbortController()
  const { signal } = controller,
    id = props.sessionId
  if (!id) return
  error.value = ""
  busy.value = true
  const loadLog = async () => {
    try {
      const data = await getQueryLogSession(id, signal)
      if (!signal.aborted) {
        session.value = data
        logError.value = ""
      }
    } catch (cause) {
      if (!signal.aborted) {
        session.value = undefined
        logError.value = message(cause)
      }
    }
  }
  const loadDiagnostics = async () => {
    try {
      const data = await getDiagnosticSession(id, signal)
      if (!signal.aborted) {
        extraRecord.value = undefined
        diagnosis.value = data
        diagnosticError.value = ""
      }
    } catch (cause) {
      if (!signal.aborted) {
        diagnosis.value = undefined
        diagnosticError.value = message(cause)
      }
    }
  }
  try {
    if (props.diagnostic) {
      await loadDiagnostics()
      if (signal.aborted) return
      if (diagnosis.value?.can_read_log ?? diagnosis.value?.own) await loadLog()
      else session.value = undefined
    } else {
      await loadLog()
      if (!signal.aborted && session.value && canDiagnose.value) await loadDiagnostics()
    }
    if (signal.aborted) return
    if (!selectedKey.value && inspector.value) selectedKey.value = inspector.value.id
    if (
      !initialized.value &&
      session.value &&
      !props.diagnostic &&
      !selectedKey.value &&
      props.search
    ) {
      const match = matchingTurn(session.value.rounds, props.search)
      if (match) {
        selectedKey.value = match.id
        scrollToTurn(match.id)
      }
    }
    const request = route.query.diagnosticRound
    if (
      props.diagnostic &&
      mode.value === "diagnostic" &&
      typeof request === "string" &&
      !directRequest.value
    ) {
      const match = turns.value.find((t) => t.record?.request_id === request)
      if (match) selectedKey.value = match.key
      if (!match?.record) directRequest.value = request
    }
  } finally {
    if (!signal.aborted) {
      busy.value = false
      initialized.value = true
    }
  }
}
watch(
  () => [props.sessionId, props.admin, props.diagnostic],
  () => {
    controller?.abort()
    initialized.value = false
    extraRecord.value = undefined
    session.value = undefined
    diagnosis.value = undefined
    error.value = ""
    logError.value = ""
    diagnosticError.value = ""
    mode.value = props.diagnostic ? "diagnostic" : "log"
    selectedKey.value = ""
    directRequest.value = ""
    regressionRound.value = ""
    showFilters.value = false
    resetFilters()
    if (props.sessionId) return load()
  },
  { immediate: true },
)
onBeforeUnmount(() => controller?.abort())
async function refresh() {
  const key = route.fullPath
  await keepReadingPosition(
    [drawer.value?.scrollElement, inspectorDrawer.value?.scrollElement],
    () => Promise.all([load(), evidence.value?.refresh()]),
    () => route.fullPath === key,
  )
}
async function download(ids?: string[]) {
  const id = props.sessionId
  exporting.value = true
  error.value = ""
  try {
    await exportDiagnostic(id, format.value, ids)
  } catch (cause) {
    if (props.sessionId === id) error.value = message(cause)
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <BaseDrawer
    ref="drawer"
    :open="!!sessionId"
    :title="mode === 'log' ? '会话详情' : '运行诊断详情'"
    :description="session?.title || diagnosis?.title"
    content-class="query-log-page diagnostic-page audit-drawer"
    @update:open="!$event && $emit('close')"
    @close-auto-focus="$emit('restoreFocus', $event)"
  >
    <template #actions>
      <BaseButton
        v-if="alerts.length && (mode === 'log' || alerts.length > 1 || !alerts.includes(current!))"
        variant="ghost"
        @click="locate"
        ><CircleAlert />定位异常</BaseButton
      >
      <BaseButton
        variant="ghost"
        size="icon"
        aria-label="刷新会话"
        :disabled="busy || evidence?.detailBusy"
        @click="refresh"
      >
        <RefreshCw :class="{ 'animate-spin': busy || evidence?.detailBusy }" />
      </BaseButton>
    </template>
    <BaseAlert
      v-if="error || logError || (mode === 'diagnostic' && diagnosticError)"
      :title="error ? '操作未完成' : '记录加载失败'"
      variant="destructive"
      role="alert"
    >
      {{ error || logError || diagnosticError
      }}<BaseButton v-if="!error" variant="link" @click="refresh">重试</BaseButton>
    </BaseAlert>
    <LoadingSkeleton v-if="busy && !session && !diagnosis" variant="table" />
    <template v-if="session || diagnosis">
      <AuditOwnerSummary
        :owner="session?.owner || diagnosis?.owner"
        :last-active="session?.last_active_at ?? diagnosis?.last_active_at"
        :name="diagnosis?.owner_display_name"
        :username="diagnosis?.owner_username"
      />
      <div v-if="mode === 'log' && session" class="audit-transcript">
        <p class="mt-4 text-xs text-muted-foreground">
          创建于 {{ logDate(session.created_at) }} · 共 {{ session.rounds.length }} 轮问答
        </p>
        <article
          v-for="turn in transcript"
          :key="turn.key"
          :data-turn="turn.key"
          :class="{ 'is-target': selectedKey === turn.key }"
        >
          <div class="audit-meta">
            <strong>第 {{ turn.number }} 轮</strong>
            <span>{{ logDate(turn.started) }}</span>
            <span class="am-badge" :class="'is-' + turn.log.status">{{
              logStatusText[turn.log.status]
            }}</span>
            <span v-if="hasIssue(turn)" class="audit-count"><TriangleAlert />过程异常</span>
            <span class="ml-auto">{{ logDuration(turn.log.duration_ms) }}</span>
          </div>
          <h2>{{ turn.log.question || "未记录问题" }}</h2>
          <div class="am-message audit-reply">
            <ChatMarkdown v-for="(answer, i) in turn.log.answers" :key="i" :source="answer" />
            <p v-if="!turn.log.answers.length" class="am-muted">
              {{ turn.log.status === "running" ? "本轮尚未完成回答。" : "本轮未记录系统回答。" }}
            </p>
          </div>
          <BaseDisclosure
            v-if="turn.attachments.length"
            class="mb-3 text-sm"
            content-class="mt-3 space-y-3"
          >
            <template #trigger>查询结果与图表 · {{ turn.attachments.length }} 项</template>
            <section v-for="item in turn.attachments" :key="item.response.message_id">
              <p v-if="item.partial" class="am-muted">历史记录仅保存部分数据</p>
              <ChatResultContent
                v-if="!item.original || item.response.analysis_report"
                :response="item.response"
                :report-export-enabled="false"
              />
              <div v-if="item.original" class="max-h-72 overflow-auto rounded-md border">
                <table class="w-full text-left text-sm">
                  <thead class="sticky top-0 bg-muted">
                    <tr>
                      <th v-for="column in item.original.columns" :key="column" class="px-3 py-2">
                        {{ getResultColumnLabel(column) }}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(record, i) in item.original.rows" :key="i" class="border-t">
                      <td v-for="column in item.original.columns" :key="column" class="px-3 py-2">
                        {{ getResultCellValue(record, column) ?? "—" }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </section>
          </BaseDisclosure>
          <div class="audit-actions">
            <BaseButton
              :id="'audit-inspect-' + turn.key"
              variant="ghost"
              size="sm"
              @click="inspect(turn.log)"
              >{{ turn.log.task_ids.length ? "执行详情与 SQL" : "执行详情" }}</BaseButton
            >
            <BaseButton v-if="canDiagnose" variant="ghost" size="sm" @click="diagnose(turn)"
              >查看运行诊断</BaseButton
            >
            <BaseButton
              v-if="canAdd(turn.log)"
              variant="ghost"
              size="sm"
              @click="regressionRound = turn.log.id"
              >加入回归集</BaseButton
            >
          </div>
        </article>
      </div>
      <template v-if="mode === 'diagnostic'">
        <p v-if="directRequest" class="mt-4 break-words text-sm">请求 ID · {{ directRequest }}</p>
        <div v-if="filtered.length > 1" class="audit-rounds" role="group" aria-label="选择轮次">
          <button
            v-for="turn in filtered"
            :key="turn.key"
            type="button"
            :aria-pressed="current === turn && !directRequest"
            @click="selectTurn(turn)"
          >
            {{ turn.number ? "第 " + turn.number + " 轮" : turn.request
            }}<TriangleAlert
              v-if="hasIssue(turn) || turn.log?.status === 'failed'"
              aria-label="有异常"
            />
          </button>
        </div>
        <section v-if="current && !directRequest" class="audit-question">
          <h2>
            {{
              current.log && !current.log.access_restricted
                ? current.log.question
                : "问题不可用 · " + current.request
            }}
          </h2>
          <div class="audit-meta">
            <strong v-if="current.number">第 {{ current.number }} 轮</strong>
            <span class="am-badge" :class="'is-' + status">{{ logStatusText[status] }}</span>
            <span v-if="hasIssue(current)" class="audit-count"><TriangleAlert />过程异常</span>
            <span v-if="current.log?.retry_count">重试 {{ current.log.retry_count }} 次</span>
            <span>{{ logDate(current.started) }}</span>
            <span class="ml-auto"
              >本轮耗时 {{ duration == null ? "—" : logDuration(duration) }}</span
            >
          </div>
        </section>
        <div class="audit-heading">
          <div class="audit-actions">
            <BaseButton v-if="session" variant="ghost" size="sm" @click="changeMode('log')"
              >查看原会话</BaseButton
            >
            <BaseButton
              v-if="!directRequest && current?.log && canAdd(current.log)"
              size="sm"
              variant="ghost"
              @click="regressionRound = current.log.id"
              >加入回归集</BaseButton
            >
          </div>
          <BaseButton
            v-if="diagnosis"
            variant="ghost"
            size="sm"
            :aria-expanded="showFilters"
            @click="showFilters = !showFilters"
            ><ListFilter />轮次筛选与导出</BaseButton
          >
        </div>
        <template v-if="diagnosis">
          <div v-if="showFilters" class="audit-tools">
            <label class="am-search"
              ><Search /><input
                v-model="roundSearch"
                placeholder="搜索轮次、问题或请求 ID"
                aria-label="搜索轮次、问题或请求 ID"
            /></label>
            <BaseSelect v-model="roundRange" :options="dateOptions" aria-label="轮次日期" />
            <BaseSelect
              v-model="roundStatus"
              :options="diagnosticOptions"
              aria-label="轮次状态"
              content-width="13rem"
            />
            <BaseButton variant="link" @click="resetFilters">清空筛选</BaseButton>
            <div class="audit-export">
              <BaseSelect v-model="format" :options="formatOptions" aria-label="导出格式" />
              <BaseButton
                variant="outline"
                :disabled="exporting || !requestId"
                @click="download([requestId])"
                ><Download />导出本轮</BaseButton
              >
              <BaseButton
                variant="outline"
                :disabled="exporting || !recordedIds.length || recordedIds.length > 100"
                @click="download(recordedIds)"
                >导出筛选（{{ recordedIds.length }}）</BaseButton
              >
              <BaseButton
                variant="outline"
                :disabled="exporting || !diagnosis.rounds.length || diagnosis.more"
                @click="download()"
                >导出会话</BaseButton
              >
            </div>
            <p v-if="diagnosis.more" class="diagnostic-notice">
              默认显示最近 100 轮 · 更早记录可按完整请求 ID 查询 · 单次最多导出 100 轮
              <BaseButton
                v-if="roundSearch.trim() && !recordedIds.length"
                variant="link"
                @click="directRequest = roundSearch.trim()"
                >按请求 ID 查询</BaseButton
              >
            </p>
          </div>
          <InquiryDiagnosticsView
            v-if="requestId"
            ref="evidence"
            @loaded="matchOlderRecord"
            :session-id="sessionId"
            :request-id="requestId"
            :selected-number="directRequest ? 0 : (current?.number ?? 0)"
            :original="directRequest ? undefined : current?.log"
          />
          <p v-else-if="!busy" class="diagnostic-empty">
            {{ current ? "本轮诊断未记录或已清理" : "没有符合条件的轮次" }}
          </p>
        </template>
      </template>
      <p v-if="!busy && mode === 'log' && !current" class="am-muted">此会话暂无对话记录</p>
    </template>
    <LogRegressionDialog
      v-if="session && regressionRound"
      :key="regressionRound"
      :session-id="sessionId"
      :round-id="regressionRound"
      @close="regressionRound = ''"
    />
    <BaseDrawer
      ref="inspectorDrawer"
      :open="Boolean(inspector)"
      :title="`第 ${inspector?.number ?? ''} 轮 · 执行详情`"
      :description="session?.title"
      content-class="query-log-page am-reading-drawer"
      @update:open="!$event && replaceQuery({ round: undefined, tab: undefined })"
      @close-auto-focus="restoreInspectorFocus"
    >
      <template #actions
        ><BaseButton variant="outline" :disabled="busy" aria-label="刷新本轮详情" @click="refresh"
          ><RefreshCw />刷新</BaseButton
        ></template
      >
      <QueryLogInspector
        v-if="inspector"
        v-model:tab="inspectorTab"
        :session-id="sessionId"
        :round="inspector"
      />
    </BaseDrawer>
  </BaseDrawer>
</template>
