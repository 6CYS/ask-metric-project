<script setup lang="ts">
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { Bug, Check, Clock3, ChevronRight, CircleAlert, LoaderCircle } from "@lucide/vue"
import { computed, onUnmounted, ref, useId, watch } from "vue"
import BackendNextDebugPanel from "@/components/chat/BackendNextDebugPanel.vue"
import ToolStepDetails from "@/components/chat/ToolStepDetails.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import { getBackendNextTask } from "@/lib/api"
import { currentRetryReason, useExecutionStageTitle } from "@/lib/executionStagePresentation"
import { groupBusinessSteps, toolCallLabel, type ToolCallStep, type ToolCallSummary } from "@/lib/toolCallSummary"
import type { BackendNextTaskResult } from "@/types/api"
import type {RoundExecutionSnapshot} from "@/types/roundExecution"

const props = defineProps<{
  question: string
  taskIds: string[]
  pending: boolean
  hasAnswer?: boolean
  execution?: RoundExecutionSnapshot
  modelWait?: "first_response" | "stream_idle" | null
  tools: ToolCallStep[]
  /** 理解问题阶段的非工具步骤（读取上下文、识别指标、模型分析），总在工具步骤之前 */
  activities?: { id: string; label: string; status: string; elapsedMs?: number; summary?: ToolCallSummary }[]
  /** run_terminal 携带的 agent-service 侧耗时（鉴权、各次模型调用、工具处理）；重连流或旧记录无此数据 */
  runTimings?: { auth_ms?: number; total_ms?: number; model_ms?: number[]; tool_ms?: number[];
    first_visible_ms?: number | null; model_first_token_ms?: number[] }
}>()
// 新提问和历史记录均默认展开；后续进度和完成状态不覆盖用户的选择。
const expanded = ref(true)
const currentStage = useExecutionStageTitle(props)
const running = computed(() => props.pending && typeof props.execution?.ended_at !== "number")
// 标题是唯一的实时进度；时间线只列已结束的步骤，进行中的步骤由标题说明，避免同一阶段出现两次。
// 理解阶段步骤的耗时仅在明显时显示，避免“12 毫秒”一类噪声。
const allSteps = computed(() => [
  ...(props.activities ?? []).map(item => ({ ...item, tool: "", elapsedMs: (item.elapsedMs ?? 0) >= 500 ? item.elapsedMs : undefined })),
  ...props.tools,
])
const finishedSteps = computed<ToolCallStep[]>(() => {
  const records = props.execution?.timeouts ?? []
  const retryingTimeout = running.value && currentRetryReason(props.execution) === "timeout"
  const timeouts = records.map((item, index) => {
    let label = "模型响应超时"
    if (item.recovery === "recovered") label += "，重试后已恢复"
    else if (item.recovery === "unrecovered") label += "，本次调用未完成"
    else if (retryingTimeout && index === records.length - 1)
      label += props.execution?.model_phase === "retry_wait" ? "，即将重试" : "，正在重试"
    return { id: item.id, tool: "model_timeout", status: "info", occurredAt: item.occurred_at, label }
  })
  const steps: ToolCallStep[] = [...allSteps.value, ...timeouts]
  steps.sort((a,b) => a.occurredAt !== undefined && b.occurredAt !== undefined ? a.occurredAt - b.occurredAt : 0)
  return groupBusinessSteps(steps)
})
const stepsId = useId()
const statusLabels: Record<string, string> = {
  running: "执行中", done: "已完成", error: "执行失败", interrupted: "已中断", unknown: "未记录执行结果",
}
function readableDuration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 1) return "0 秒"
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`
}
const mode = ref<"timing" | "debug" | null>(null)
const selectedId = ref("")
const taskOptions = computed(() => props.taskIds.map((value, index) => ({ value, label: `任务 ${index + 1} · ${value}` })))
const task = ref<BackendNextTaskResult>()
const loading = ref(false)
const error = ref("")
let requestVersion = 0
// 执行中只展示阶段；终态统计只读取同轮服务端最终快照，不以浏览器时间补算。
const finalExecution = computed(() => {
  const value = props.execution
  return !props.pending && value && typeof value.ended_at === "number"
    && Number.isFinite(value.ended_at) && value.ended_at >= value.started_at ? value : undefined
})
const reliableDuration = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
const elapsed = computed(() => {
  const value = finalExecution.value?.total_ms
  return reliableDuration(value) ? value : undefined
})
const modelElapsed = computed(() => {
  const value = finalExecution.value?.model_ms
  return reliableDuration(value) ? value : undefined
})
const finalTiming = computed(() => [
  elapsed.value === undefined ? "" : `本轮总耗时 ${readableDuration(elapsed.value)}`,
  modelElapsed.value === undefined ? "" : `其中模型耗时 ${readableDuration(modelElapsed.value)}`,
].filter(Boolean).join(" · "))
onUnmounted(() => { requestVersion += 1 })
watch(() => props.taskIds, (ids) => {
  if (!ids.includes(selectedId.value)) selectedId.value = ids[0] ?? ""
}, { immediate: true })

// 仅在用户展开诊断时读取任务；切换任务或关闭时使旧请求失效。
watch([mode, selectedId, () => props.pending], async () => {
  const version = ++requestVersion
  task.value = undefined
  error.value = ""
  loading.value = false
  if (!mode.value || !selectedId.value) return
  loading.value = true
  try {
    const result = await getBackendNextTask(selectedId.value)
    if (version !== requestVersion) return
    task.value = result
  } catch (reason) {
    if (version === requestVersion) error.value = reason instanceof Error ? reason.message : "读取任务详情失败"
  } finally {
    if (version === requestVersion) loading.value = false
  }
})

const timingTimelineDefinitions = [
  ["task_creation_ms", "查询任务创建", "bg-[#FFFFFF] border-[#D9E1EC]", "bg-[#91A4B7]", "包含会话检查、任务与消息写入等数据库操作。"],
  ["intent_model_ms", "大模型 API · 意图识别", "bg-[#F4F8FC] border-[#CFDCE8]", "bg-[#8EA8C0]", "使用关闭深度思考的快速模型调用识别问题意图。"],
  ["catalog_match_ms", "目录精确匹配", "bg-[#F8FAFC] border-[#D9E1EC]", "bg-[#8FA6BC]"],
  ["embedding_ms", "大模型 API · Embedding", "bg-[#F8F7FC] border-[#D8D2E6]", "bg-[#9A94B6]"],
  ["rerank_ms", "大模型 API · Rerank", "bg-[#FCF9F4] border-[#E3D8C6]", "bg-[#B19B78]"],
  ["chat_model_ms", "大模型 API · 语义分析", "bg-[#F4F8FC] border-[#CFDCE8]", "bg-[#8EA8C0]"],
  ["semantic_normalization_ms", "SlotFrame 规范化", "bg-[#F8FAFC] border-[#D9E1EC]", "bg-[#86A5AD]"],
  ["analysis_overhead_ms", "分析阶段 · 其他后端处理", "bg-[#FFF9F0] border-[#E7D5B8]", "bg-[#B99A68]", "分析总耗时扣除语义引擎耗时后的差值，主要包括读取任务、指标和机构目录，以及任务状态更新。"],
  ["query_planning_ms", "DSL 与 SQL 规划", "bg-[#FFFFFF] border-[#D9E1EC]", "bg-[#829EAA]"],
  ["sql_execution_ms", "SQL 执行", "bg-[#F2F8F4] border-[#BFD8C8]", "bg-[#5F8F72]"],
  ["result_formatting_ms", "结果整理", "bg-[#F2F8F4] border-[#BFD8C8]", "bg-[#5F8F72]"],
  ["answer_rendering_ms", "后端 · 事实回答生成", "bg-[#F2F8F4] border-[#BFD8C8]", "bg-[#5F8F72]", "机构、指标、日期、数值和单位均从查询事实中确定性填充，不经过大模型改写。"],
  ["answer_generation_ms", "大模型 API · 回答生成", "bg-[#F4F8FC] border-[#CFDCE8]", "bg-[#8EA8C0]"],
  ["execution_overhead_ms", "执行阶段 · 其他后端处理", "bg-[#FFF9F0] border-[#E7D5B8]", "bg-[#B99A68]", "执行总耗时扣除规划、SQL、结果整理和回答生成后的差值，主要包括权限检查及任务状态读写。"],
  ["total_ms", "后端累计处理耗时", "bg-[#EEF4FB] border-[#BFD2E5]", "bg-[#87A9C8]", "任务创建、分析请求和执行请求的墙钟耗时之和；包含模型、数据库、权限检查和状态处理。"],
] as const

function formatDuration(milliseconds: number) {
  return milliseconds >= 1000 ? `${(milliseconds / 1000).toFixed(2)} s` : `${milliseconds} ms`
}

function timingItems(timings?: Record<string, number>) {
  if (!timings) return []
  return timingTimelineDefinitions.flatMap(([key, label, panelClass, dotClass, description]) => {
    let value = timings[key]
    if (key === "analysis_overhead_ms" && typeof timings.analyze_total_ms === "number") {
      const semanticTime = (timings.semantic_total_ms ?? ["catalog_match_ms", "embedding_ms", "rerank_ms", "chat_model_ms", "semantic_normalization_ms"]
        .reduce((total, item) => total + (timings[item] ?? 0), 0)
      ) + (timings.intent_model_ms ?? 0)
      value = Math.max(0, timings.analyze_total_ms - semanticTime)
    }
    if (key === "execution_overhead_ms" && typeof timings.execution_total_ms === "number") {
      const measuredTime = ["query_planning_ms", "sql_execution_ms", "result_formatting_ms", "answer_rendering_ms", "answer_generation_ms"]
        .reduce((total, item) => total + (timings[item] ?? 0), 0)
      value = Math.max(0, timings.execution_total_ms - measuredTime)
    }
    return typeof value === "number" && (value > 0 || key === "total_ms")
      ? [{ key, label, description, value, formatted: formatDuration(value), panelClass, dotClass }]
      : []
  })
}

function timingValueClass(timing: ReturnType<typeof timingItems>[number]) {
  return timing.key === "total_ms" ? "text-[#466987]" : "text-[#52606D]"
}


const timings = computed(() => timingItems(task.value?.timings_ms))

// agent-service 侧的模型与编排耗时：用于解释“本轮总耗时”与后端任务耗时的差值。
type RunTimingRow = { key: string; label: string; formatted: string; total?: boolean; description?: string }
const runTimingRows = computed<RunTimingRow[]>(() => {
  const source = props.runTimings ?? {}
  if (!props.runTimings && !props.execution) return []
  const rows: RunTimingRow[] = []
  const push = (key: string, label: string, value: number, total = false, description?: string) => {
    rows.push({ key, label, formatted: formatDuration(Math.round(value)), total, description })
  }
  if (typeof source.auth_ms === "number") {
    push("auth", "请求鉴权", source.auth_ms, false, "agent-service 校验登录态与历史结果权限。")
  }
  if (typeof source.first_visible_ms === "number") {
    push("first-visible", "首字展示", source.first_visible_ms, false,
      "从接收提问到服务端首次发送回答正文，不含网络传输与浏览器渲染时间。")
  }
  source.model_first_token_ms?.forEach((value, index) => {
    if (typeof value === "number") push(`first-token-${index}`, `模型首个输出 · 第 ${index + 1} 次`, value)
  })
  const modelMs = (source.model_ms ?? []).filter((value): value is number => typeof value === "number")
  modelMs.forEach((value, index) => push(`model-${index}`, `大模型调用 · 第 ${index + 1} 次`, value))
  if (typeof props.execution?.model_ms === "number") {
    push("model-total", `模型调用及重试等待（${props.execution.model_calls} 次调用）`, props.execution.model_ms, true,
      "包含成功、失败、超时和取消的实际调用及自动重试退避；重叠区间只计算一次。超时事实以明确事件为准。")
  } else if (modelMs.length) {
    push("model-observed", `已记录的模型调用（${modelMs.length} 次）`, modelMs.reduce((sum, value) => sum + value, 0), false,
      "旧观测值可能缺少失败尝试或退避等待，不能当作完整模型耗时；数值接近阈值不代表发生超时。")
  }
  const toolMs = (source.tool_ms ?? []).filter((value): value is number => typeof value === "number")
  if (toolMs.length) {
    push("tool-total", `工具处理累计（${toolMs.length} 次）`, toolMs.reduce((sum, value) => sum + value, 0), true,
      "各次工具执行的耗时之和，包含工具内部对后端服务的请求。")
  }
  return rows
})
function toggle(next: "timing" | "debug") { mode.value = mode.value === next ? null : next }

function closeStepDisclosure(event: KeyboardEvent) {
  // 明细内也可能展开名单，Esc 每次只收起当前层，并把焦点还给对应按钮。
  const root = (event.target as HTMLElement).closest('[data-step-disclosure][data-state="open"]')
  const trigger = root?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')
  if (!trigger) return
  event.stopPropagation()
  trigger.click()
  trigger.focus()
}
</script>

<template>
  <div class="mb-3 text-xs text-muted-foreground">
    <button type="button" class="inline-flex min-h-6 items-center gap-1.5 rounded-sm py-1 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30" aria-label="执行过程" :aria-expanded="expanded" :aria-controls="stepsId" @click="expanded = !expanded">
      <span class="relative ml-1.5 border-l border-transparent pl-4">
        <ChevronRight class="absolute left-0 top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 transition-transform" :class="expanded && 'rotate-90'" aria-hidden="true" />
        <span aria-live="polite" :class="{ 'font-semibold': !running }">{{ currentStage }}</span>
      </span>
      <LoaderCircle v-if="running" class="size-3 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
    </button>
    <div v-if="expanded" :id="stepsId" class="pt-1">
      <ol class="ml-1.5 list-none border-l border-border/60 pl-4" @keydown.esc="closeStepDisclosure">
        <li v-for="(call, index) in finishedSteps" :key="call.id ?? index" class="relative py-1">
          <span class="absolute -left-4 top-3 flex size-3 -translate-x-1/2 -translate-y-1/2 items-center justify-center bg-background" aria-hidden="true">
            <Clock3 v-if="call.tool === 'model_timeout'" class="size-3" />
            <CircleAlert v-else-if="call.summary?.permissionDenied || call.summary?.answerIncomplete" class="size-3" />
            <Check v-else-if="call.status === 'done'" class="size-3 text-muted-foreground/70" />
            <span v-else class="size-1 rounded-full bg-muted-foreground/45" />
          </span>
          <div class="flex min-h-5 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span>{{ call.label ?? toolCallLabel(call.tool) }}</span>
            <span v-if="call.count" class="rounded bg-muted px-1.5 tabular-nums text-foreground/80">{{ call.count }} 次</span>
            <span v-if="call.batchCount" class="tabular-nums">· {{ call.batchCount }} 批</span>
            <span v-if="!call.summary?.note && call.tool !== 'model_timeout'" :class="call.status === 'done' ? 'sr-only' : ''">{{ statusLabels[call.status] ?? '状态未知' }}</span>
            <span v-if="call.summary?.note">· {{ call.summary.note }}</span>
            <span v-if="call.elapsedMs !== undefined" class="text-muted-foreground/60 tabular-nums">· {{ call.count ? '累计耗时 ' : '' }}{{ call.elapsedMs >= 1000 ? (call.elapsedMs / 1000).toFixed(1) + ' 秒' : call.elapsedMs + ' 毫秒' }}</span>
            <BaseDisclosure
              v-if="call.entries"
              data-step-disclosure
              class="contents"
              content-class="min-w-0 basis-full"
              trigger-class="min-h-5 px-1 hover:bg-muted hover:text-foreground"
            >
              <template #trigger="{ open }">{{ open ? "收起明细" : "查看明细" }}</template>
              <ol
                class="mt-1 max-h-52 list-none divide-y divide-border/60 overflow-y-auto overscroll-contain rounded-md border border-border/60 px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                tabindex="0" aria-label="步骤明细"
              >
                <li v-for="(entry, i) in call.entries" :key="i" class="py-1.5">
                  <span>{{ entry.note ?? '已完成' }}</span>
                  <span v-if="entry.occurrences > 1" class="ml-1 rounded bg-muted px-1.5 tabular-nums">× {{ entry.occurrences }}</span>
                  <ToolStepDetails :summary="entry" />
                </li>
              </ol>
            </BaseDisclosure>
          </div>
          <ToolStepDetails :summary="call.summary" />
        </li>
        <li v-if="!pending && !finishedSteps.length" class="py-1">本轮暂无可展示的执行步骤。</li>
      </ol>
      <p v-if="finalTiming" class="ml-5 mt-2 break-words leading-5 tabular-nums" aria-label="本轮耗时">{{ finalTiming }}</p>
    </div>
  </div>
  <div class="absolute right-1 top-1 flex items-center gap-1 opacity-0 transition-opacity group-hover/assistant:opacity-100 group-focus-within/assistant:opacity-100">
    <BaseTooltip content="执行耗时查询"><button type="button" class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30" aria-label="执行耗时查询" :aria-expanded="mode === 'timing'" @click="toggle('timing')"><Clock3 class="size-3.5" /></button></BaseTooltip>
    <BaseTooltip content="调试"><BaseButton variant="ghost" size="icon" class="size-7 text-muted-foreground" aria-label="调试" :aria-expanded="mode === 'debug'" @click="toggle('debug')"><Bug class="size-3.5" /></BaseButton></BaseTooltip>
  </div>
  <div v-if="mode === 'timing'" class="mt-3 border-t border-border/70 pt-3 text-xs text-muted-foreground">
    <div class="mb-1.5 flex items-center justify-between gap-3">
      <span class="text-xs font-medium text-muted-foreground">阶段耗时</span>
      <button type="button" class="text-xs text-muted-foreground hover:text-foreground" @click="mode = null">收起</button>
    </div>
    <label v-if="taskIds.length > 1" class="flex items-center gap-2">后端任务
      <BaseSelect v-model="selectedId" :options="taskOptions" class="min-w-0 max-w-full flex-1" aria-label="后端任务" />
    </label>
    <template v-if="mode === 'timing'">
      <div class="grid gap-x-6 sm:grid-cols-2">
        <BaseTooltip v-for="timing in timings" :key="timing.key" :content="timing.description"><div tabindex="0" class="flex min-w-0 items-center justify-between gap-3 border-b border-border/50 py-1.5 text-xs last:border-b-0" :class="timing.key === 'total_ms' && 'font-medium text-foreground sm:col-span-2'">
          <span class="truncate text-muted-foreground" :class="timing.key === 'total_ms' && 'text-foreground'">{{ timing.label }}</span>
          <span class="shrink-0 font-mono tabular-nums" :class="timingValueClass(timing)">{{ timing.formatted }}</span>
        </div></BaseTooltip>
        <template v-if="runTimingRows.length">
          <div class="pt-1 text-xs font-medium text-muted-foreground sm:col-span-2">模型与编排耗时（agent-service）</div>
          <BaseTooltip v-for="row in runTimingRows" :key="row.key" :content="row.description"><div tabindex="0" class="flex min-w-0 items-center justify-between gap-3 border-b border-border/50 py-1.5 text-xs last:border-b-0" :class="row.total && 'font-medium text-foreground sm:col-span-2'">
            <span class="truncate text-muted-foreground" :class="row.total && 'text-foreground'">{{ row.label }}</span>
            <span class="shrink-0 font-mono tabular-nums" :class="row.total ? 'text-[#466987]' : 'text-[#52606D]'">{{ row.formatted }}</span>
          </div></BaseTooltip>
        </template>
        <BaseTooltip v-if="elapsed !== undefined" content="包含 pi 编排、工具请求与网络等待，与后端累计处理耗时分别统计。"><div tabindex="0" class="flex min-w-0 items-center justify-between gap-3 py-1.5 text-xs sm:col-span-2">
          <span>{{ pending ? '本轮已等待' : '本轮总耗时' }}</span><span class="shrink-0 font-mono tabular-nums text-[#466987]">{{ formatDuration(elapsed) }}</span>
        </div></BaseTooltip>
      </div>
      <p v-if="task && !loading && !timings.length">该任务暂无阶段耗时记录。</p>
      <p v-if="!pending && elapsed === undefined && !timings.length && !loading">该历史消息未记录整轮耗时。</p>
      <p v-if="!pending && modelElapsed === undefined && !loading">本轮完整模型耗时未记录；已采集的阶段观测不能替代完整统计。</p>
    </template>
    <p v-if="loading" role="status">正在读取后端任务详情…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!taskIds.length">{{ pending ? '正在等待工具返回后端任务编号，暂时没有后端调试详情。' : '本轮未返回后端任务编号，无法读取后端调试详情。' }}</p>
  </div>
  <BackendNextDebugPanel v-if="mode === 'debug'" :question="question" :task-id="task?.task_id" :task-version="task?.version" :status="task?.status" :stage="task?.current_stage" :timings="task?.timings_ms" :debug="task ? { ...task.debug, logical_dsl: task.logical_dsl ?? task.debug?.logical_dsl } : undefined" @close="mode = null">
    <template #status>
      <p class="text-xs text-muted-foreground">原始工具调用 {{ tools.length }} 次，理解阶段记录 {{ activities?.length ?? 0 }} 条。</p>
      <label v-if="taskIds.length > 1" class="flex items-center gap-2 text-xs">后端任务
        <BaseSelect v-model="selectedId" :options="taskOptions" class="min-w-0 max-w-full flex-1" aria-label="后端任务" />
      </label>
      <p v-if="loading" role="status" class="text-sm text-muted-foreground">正在读取后端任务详情…</p>
      <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
      <p v-if="!taskIds.length" class="text-sm text-muted-foreground">{{ pending ? '正在等待工具返回后端任务编号，暂时没有后端调试详情。' : '本轮未返回后端任务编号，无法读取后端调试详情。' }}</p>
    </template>
  </BackendNextDebugPanel>
</template>
