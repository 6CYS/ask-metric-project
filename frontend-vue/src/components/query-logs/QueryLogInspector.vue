<script setup lang="ts">
import ReportRevisions from "./ReportRevisions.vue"
import { computed, onBeforeUnmount, ref, watch } from "vue"
import { CheckCircle2, Circle, CircleAlert } from "@lucide/vue"
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import { getQuerySqlDetail } from "@/lib/api"
import { logDuration, logStatusText } from "@/lib/queryLogPresentation"
import type { LogRound } from "@/types/queryLogs"
import type { QuerySqlDetail } from "@/types/querySql"

const props = defineProps<{ sessionId: string; round: LogRound; tab: string }>()
const emit = defineEmits<{ "update:tab": [value: string] }>()
const tab = computed({ get: () => props.tab, set: (value) => emit("update:tab", value) })
const sqlOpen = ref(false)
const queries = ref<Array<{ taskId: string; detail?: QuerySqlDetail; error?: string }>>([])
const loading = ref(false)
const formattedSql = ref<Record<string, string>>({})
watch([sqlOpen, queries], async ([open], _previous, onCleanup) => {
  formattedSql.value = {}
  if (!open || !queries.value.some((query) => query.detail?.sql_text)) return
  let current = true
  onCleanup(() => {
    current = false
  })
  try {
    // 排版工具沿用延迟分包；加载失败仍可核对接口返回的原始 SQL。
    const { formatSqlForDisplay } = await import("@/lib/sqlPresentation")
    if (current)
      formattedSql.value = Object.fromEntries(
        queries.value.flatMap((query) =>
          query.detail?.sql_text
            ? [[query.taskId, formatSqlForDisplay(query.detail.sql_text).text]]
            : [],
        ),
      )
  } catch {
    // 原始 SQL 由模板直接展示，排版不影响读取和关闭详情。
  }
})
let generation = 0
onBeforeUnmount(() => {
  generation += 1
})
watch(
  () => props.round.id,
  () => {
    sqlOpen.value = false
  },
  { immediate: true },
)
watch(
  () => JSON.stringify([props.round.id, props.round.task_ids]),
  async () => {
    const request = ++generation
    queries.value = []
    loading.value = true
    try {
      const records: typeof queries.value = []
      for (let offset = 0; offset < props.round.task_ids.length; offset += 4) {
        const batch = await Promise.all(
          props.round.task_ids.slice(offset, offset + 4).map(async (taskId) => {
            try {
              return { taskId, detail: await getQuerySqlDetail({ task_id: taskId }, 0, 1) }
            } catch (error) {
              return { taskId, error: error instanceof Error ? error.message : "查询详情加载失败" }
            }
          }),
        )
        if (request !== generation) return
        records.push(...batch)
      }
      queries.value = records
    } finally {
      if (request === generation) loading.value = false
    }
  },
  { immediate: true },
)
function queryDates(time: QuerySqlDetail["conditions"]["time"]) {
  const details: string[] = []
  if (typeof time.current_date === "string") details.push("本期 " + time.current_date)
  if (typeof time.base_date === "string") details.push("基期 " + time.base_date)
  if (Array.isArray(time.target_dates)) details.push(...time.target_dates.filter(day => typeof day === "string"))
  if (Array.isArray(time.time_windows)) {
    const windows: unknown[] = time.time_windows
    for (const window of windows) {
      if (window && typeof window === "object" && "start" in window && "end" in window &&
          typeof window.start === "string" && typeof window.end === "string")
        details.push(window.start + " 至 " + window.end)
    }
  }
  if (typeof time.time_mode === "string") details.push("取数方式 " + time.time_mode)
  return details
}
const context = computed(() => {
  const available = queries.value.flatMap((query) => (query.detail ? [query.detail] : []))
  const dates = available.flatMap((query) => {
    const time = query.conditions.time
    const start = typeof time.start === "string" ? time.start : null
    const end = typeof time.end === "string" ? time.end : null
    const details = queryDates(time)
    if (start && end) return [start === end ? start : `${start} 至 ${end}`, ...details]
    if (details.length) return details
    if (typeof time.date === "string") return [time.date]
    return [start, end].filter((value): value is string => Boolean(value))
  })
  return {
    organizations: [
      ...new Set(
        available.length
          ? available.flatMap((query) => query.conditions.orgs.map((org) => org.name ?? org.code))
          : props.round.context.organizations,
      ),
    ],
    metrics: [
      ...new Set(
        available.length
          ? available.flatMap((query) =>
              query.conditions.metrics.map((metric) => metric.name ?? metric.code),
            )
          : props.round.context.metrics,
      ),
    ],
    dates: [...new Set(dates.length ? dates : props.round.context.dates)],
  }
})
const summary = computed(() => logStatusText[props.round.status])
const processErrors = computed(() => props.round.steps.filter(step => step.status === "failed").length)
function pretty(value: unknown) {
  return JSON.stringify(value, null, 2) ?? "未记录"
}
</script>

<template>
  <aside
    id="query-log-inspector"
    class="am-inspector"
    aria-label="本轮执行详情"
  >
    <div class="am-inspector-summary" :class="{ 'is-error': round.status === 'failed' }">
      <p>{{ summary }}</p>
      <small>总耗时 {{ logDuration(round.duration_ms) }} · 重试 {{ round.retry_count }} 次</small>
      <p v-if="processErrors && round.status === 'success'" class="am-muted">过程中有 {{ processErrors }} 项异常记录，本轮最终已完成。</p>
      <p v-if="round.access_restricted" class="am-muted">本轮结果当前不可访问。</p>
    </div>
    <TabsRoot v-model="tab">
      <TabsList class="am-detail-tabs" aria-label="执行详情视图"
        ><TabsTrigger class="am-detail-tab" value="process">执行过程</TabsTrigger
        ><TabsTrigger class="am-detail-tab" value="request">请求信息</TabsTrigger></TabsList
      >
      <TabsContent value="process" class="outline-none">
        <div v-if="round.trace && !round.access_restricted" class="space-y-1 break-words text-xs leading-5">
          <p>实际目标 · {{ round.trace.goal || "未记录" }}</p>
          <p>服务端首段 · {{ logDuration(round.trace.first_visible_ms) }}</p>
          <p v-for="plan in round.trace.plans" :key="plan">执行方案 · {{ plan }}</p>
          <p>回答来源 · {{ round.trace.delivery || "未记录" }}</p>
        </div>
        <ReportRevisions :quality="round.access_restricted ? undefined : round.trace?.answer_quality" :notes="round.access_restricted ? undefined : round.trace?.revision_notes" />
        <ol class="am-steps">
          <li
            v-for="step in round.steps"
            :key="step.id"
            class="am-step"
            :class="{ 'is-error': step.status === 'failed' && round.status !== 'success', 'is-recovered': step.status === 'failed' && round.status === 'success' }"
          >
            <span class="am-step-icon"
              ><CircleAlert v-if="step.status === 'failed'" /><CheckCircle2
                v-else-if="step.status === 'success'" /><Circle v-else
            /></span>
            <div class="am-step-line">
              <span>{{ step.name }}</span
              ><span class="am-muted am-num">{{ logDuration(step.duration_ms) }}</span>
            </div>
            <p class="am-step-note">{{ step.note }}<template v-if="step.usage"> · 输入 {{ step.usage.input_tokens ?? '未知' }} / 输出 {{ step.usage.output_tokens ?? '未知' }} Token</template></p>
          </li>
        </ol>
        <p v-if="!round.query_started" class="am-not-started">本轮没有查询执行记录。</p>
        <p v-if="round.access_restricted" class="am-not-started">
          本轮结果当前不可访问，查询详情已隐藏。
        </p>
        <BaseDisclosure
          v-else-if="round.task_ids.length"
          v-model:open="sqlOpen"
          class="am-sql-details"
          content-class="am-sql-content"
          ><template #trigger
            >查看 SQL 与参数<span v-if="round.task_ids.length > 1"
              >（{{ round.task_ids.length }} 个查询任务）</span
            ></template
          >
          <p v-if="loading" role="status" class="am-muted">正在加载查询详情…</p>
          <div v-for="query in queries" :key="query.taskId" class="am-query">
            <p class="am-muted">任务 {{ query.taskId }}</p>
            <p v-if="query.error" role="alert" class="am-inline-error">{{ query.error }}</p>
            <template v-else-if="query.detail">
              <p v-if="queryDates(query.detail.conditions.time).length" class="am-step-note">{{ queryDates(query.detail.conditions.time).join(" · ") }}</p>
              <pre v-if="query.detail.sql_text">{{
                formattedSql[query.taskId] || query.detail.sql_text
              }}</pre>
              <p v-else class="am-muted">SQL 未记录</p>
              <pre v-if="query.detail.sql_params">{{ pretty(query.detail.sql_params) }}</pre>
              <p class="am-muted">
                {{
                  query.detail.row_count === null ? "行数未记录" : `${query.detail.row_count} 行`
                }}
                · {{ logDuration(query.detail.latency_ms) }}
              </p></template
            >
          </div>
        </BaseDisclosure>
      </TabsContent>
      <TabsContent value="request" class="outline-none"
        ><dl class="am-kv">
          <dt>会话 ID</dt>
          <dd>{{ sessionId }}</dd>
          <dt>操作 ID</dt>
          <dd>{{ round.operation_id || "未记录" }}</dd>
          <dt>请求 ID</dt>
          <dd>{{ round.request_id || "未记录" }}</dd>
          <dt>机构</dt>
          <dd>{{ context.organizations.join("、") || "未记录" }}</dd>
          <dt>统计日期</dt>
          <dd>{{ context.dates.join("、") || "未记录" }}</dd>
          <dt>指标</dt>
          <dd>{{ context.metrics.join("、") || "未记录" }}</dd>
          <dt>模型</dt>
          <dd>{{ round.model || "未记录" }}</dd>
          <dt>最终状态</dt>
          <dd>{{ logStatusText[round.status] }}</dd>
          <dt>错误码</dt>
          <dd>{{ round.error_code || "—" }}</dd>
        </dl>
        <p v-if="queries.some((query) => query.error)" class="am-muted">
          部分查询条件未能加载，可在执行过程中查看原因。
        </p></TabsContent
      >
    </TabsRoot>
    <p class="am-context-note">执行记录归属本轮，对话上下文保留在左侧。</p>
  </aside>
</template>
