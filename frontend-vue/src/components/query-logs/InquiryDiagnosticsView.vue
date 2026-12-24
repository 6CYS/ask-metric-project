<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch, toRef } from "vue"
import { ChevronRight } from "@lucide/vue"
import { TabsRoot, TabsList, TabsTrigger, TabsContent } from "reka-ui"
import DiagnosticIssues from "./DiagnosticIssues.vue"
import {stageOptions} from "@/lib/auditSessions"
import {diagnosticExecutionAnomaly} from "@/lib/diagnosticPresentation"
import { diagnosticReason, diagnosticStage } from "@/lib/diagnosticReasons"
import { isDiagnosticFailure } from "@/lib/diagnosticIssues"
import ReportRevisions from "./ReportRevisions.vue"
import KnowledgeHits from "./KnowledgeHits.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import { diagnosticMethodUsage, diagnosticDeliveryLabel } from "@/lib/diagnosticPresentation"
import { AgentApiError, getDiagnosticRound } from "@/lib/agentApi"
import { logDate, logDuration } from "@/lib/queryLogPresentation"
import type { DiagnosticDetail } from "@/types/inquiryDiagnostics"
import type { LogRound } from "@/types/queryLogs"
import "@/styles/inquiryDiagnostics.css"

const props = defineProps<{
  sessionId: string
  requestId: string
  original?: LogRound
  selectedNumber: number
}>()
const emit = defineEmits<{ loaded:[round:DiagnosticDetail] }>()
const selectedId = toRef(props, "sessionId"),
  selectedRequest = toRef(props, "requestId")
const detail = ref<DiagnosticDetail>()
const tab = ref("explanation"),
  eventFilter = ref("key")
const expanded = ref(new Set<string>())
const readingStates = new Map<string, { tab: string; filter: string; expanded: Set<string> }>()
const error = ref(""),
  detailBusy = ref(false)
let roundAbort: AbortController | undefined
const eventOptions = [
  { value: "key", label: "关键过程" },
  { value: "all", label: "全部事件" },
  { value: "model", label: "模型" },
  { value: "tool", label: "工具" },
  { value: "backend", label: "后端" },
  { value: "failure", label: "异常事件" },
]
const events = computed(
  () =>
    detail.value?.events.filter(
      (event) =>
        eventFilter.value === "all" ||
        (eventFilter.value === "key" && keyEventIds.value.has(event.event_id)) ||
        (eventFilter.value === "failure"
          ? isDiagnosticFailure(event)
          : event.event_type.startsWith(eventFilter.value + ".")),
    ) ?? [],
)
const keyEventIds = computed(() => {
  const record = detail.value
  const issues = new Set(record?.assessment?.issues.map((issue) => issue.event_id) ?? [])
  return new Set(
    record?.events
      .filter(
        (event) =>
          issues.has(event.event_id) ||
          isDiagnosticFailure(event) ||
          [
            "request.start",
            "request.resume",
            "tool.finished",
            "query.task.failed",
            "retry.start",
            "delivery.result",
            "run.end",
          ].includes(event.event_type),
      )
      .map((event) => event.event_id) ?? [],
  )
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
const knowledge = computed(
  () =>
    detail.value?.context_trace ??
    detail.value?.events.find((event) => event.event_type === "context.ready")?.fields,
)
const methodUsage = computed(() => (detail.value ? diagnosticMethodUsage(detail.value) : null))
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
  trace_id: "追踪编号",
  fields: "未通过校验的字段",
  result_status: "工具返回状态",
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
function setExpanded(key: string, event: Event) {
  const node = event.target
  if (!(node instanceof HTMLDetailsElement) || !node.isConnected) return
  const next = new Set(expanded.value)
  if (node.open) next.add(key)
  else next.delete(key)
  expanded.value = next
}
function openTimeline() {
  tab.value = "timeline"
  eventFilter.value = "all"
}
let pendingEvent = ""
function locateEvent(id: string) {
  pendingEvent = id
  openTimeline()
  expanded.value = new Set([...expanded.value, "event:" + id])
}
// 时间线由标签页按需挂载，切换后的第一个 tick 不一定已经存在目标节点。
function focusEvidence(id: string, node: unknown) {
  if (pendingEvent !== id || !(node instanceof HTMLDetailsElement)) return
  pendingEvent = ""
  requestAnimationFrame(() => {
    if (!node.isConnected || tab.value !== "timeline") return
    const summary = node.querySelector("summary")
    summary?.focus({ preventScroll: true })
    summary?.scrollIntoView({ block: "center" })
  })
}
const stepStatuses = new Map([
  ["succeeded", "成功"],
  ["failed", "失败"],
  ["error", "执行失败"],
  ["partial", "部分结果"],
  ["complete", "已完成"],
  ["no_answer", "未生成回答"],
  ["no_data", "无可用数据"],
  ["ARGUMENT_ERROR", "参数不符合要求"],
])
function stepStatus(id: string, status: string | null) {
  const event = detail.value?.events.find((item) => item.event_id === id)
  if (event && isDiagnosticFailure(event)) return diagnosticReason(event)
  return status ? (stepStatuses.get(status) ?? status) : "状态未采集"
}
const message = (cause: unknown) => (cause instanceof Error ? cause.message : "运行诊断暂不可用")
async function loadRound() {
  roundAbort?.abort()
  error.value = ""
  if (!selectedId.value || !selectedRequest.value) {
    detailBusy.value = false
    return
  }
  const controller = new AbortController()
  roundAbort = controller
  detailBusy.value = true
  try {
    const record = await getDiagnosticRound(
      selectedId.value,
      selectedRequest.value,
      controller.signal,
    )
    if (!controller.signal.aborted) {
      if(record.session_id!==selectedId.value || record.request_id!==selectedRequest.value)throw new Error("诊断记录与所选轮次不符")
      detail.value=record
      emit("loaded",record)
    }
  } catch (cause) {
    if (!controller.signal.aborted) {
      if (cause instanceof AgentApiError && [401, 403, 404].includes(cause.status))
        detail.value = undefined
      error.value = message(cause)
    }
  } finally {
    if (!controller.signal.aborted) detailBusy.value = false
  }
}
watch(
  [selectedId, selectedRequest],
  ([id, request], previous) => {
    if (previous?.[0] && previous[1])
      readingStates.set(previous.join("/"), {
        tab: tab.value,
        filter: eventFilter.value,
        expanded: new Set(expanded.value),
      })
    const state = readingStates.get([id, request].join("/"))
    tab.value = state?.tab ?? "explanation"
    eventFilter.value = state?.filter ?? "key"
    expanded.value = new Set(state?.expanded)
    detail.value = undefined
    return loadRound()
  },
  { immediate: true },
)
onBeforeUnmount(() => roundAbort?.abort())
defineExpose({ refresh: loadRound, detailBusy })
</script>
<template>
  <aside class="diagnostic-inspector" :aria-busy="detailBusy" aria-label="本轮运行诊断">
    <BaseAlert v-if="error" title="诊断加载失败" variant="destructive" role="alert"
      >{{ error }}
      <BaseButton variant="link" @click="loadRound">重试</BaseButton>
    </BaseAlert>
    <div v-if="detailBusy && !detail" class="diagnostic-empty">正在读取本轮诊断…</div>
    <template v-else-if="detail">
      <div class="diagnostic-summary">
        <strong>{{ detail.assessment?.delivery_label ?? diagnosticDeliveryLabel(detail) }}</strong>
        <span class="ml-3 text-xs"
          >{{ detail.node_id }} ·
          {{ detail.capture_level === "detailed" ? "详细记录" : "正常摘要" }}</span
        >
        <p v-if="detail.signals?.flags.includes('slow')">本轮耗时 {{logDuration(detail.duration_ms)}}，达到慢响应提示线。可在「调用与耗时」查看分项。</p>
        <p v-if="detail.signals?.stages.length">异常环节 · {{detail.signals.stages.map(s=>stageOptions.find(o=>o.value===s)?.label??"其他环节").join("、")}}</p>
        <p v-if="detail.assessment?.issues[0]">{{detail.assessment.issues[0].explanation}}</p>
        <p v-else-if="diagnosticExecutionAnomaly(detail)">检测到过程异常，具体原因待核查。</p>
        <p v-if="!detail.assessment && failureEvidence">{{ failureEvidence }}</p>
        <BaseDisclosure v-if="detail.assessment" class="mt-1 text-xs text-muted-foreground">
          <template #trigger>交付记录</template>
          <p>{{ detail.assessment.delivery }}</p>
        </BaseDisclosure>
        <p v-if="original?.access_restricted">
          历史结果当前不可访问，不能据此确认用户已看到回答。执行记录与结果访问状态分别保留。
        </p>
        <p v-if="detail.truncated || detail.capture_warnings.length">
          记录可能不完整 · {{ detail.dropped_event_count }} 条省略 ·
          {{ detail.capture_warnings.join("、") }}
        </p>
      </div>
      <div class="diagnostic-metrics">
        <div>
          <small>工具调用</small><strong>{{ detail.summary.tool_calls }} 次</strong>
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
          ><TabsTrigger value="explanation" class="am-detail-tab">执行过程</TabsTrigger
          ><TabsTrigger value="timeline" class="am-detail-tab">技术时间线</TabsTrigger
          ><TabsTrigger value="model" class="am-detail-tab">模型与 Token</TabsTrigger
          ><TabsTrigger value="request" class="am-detail-tab">请求信息</TabsTrigger></TabsList
        >
        <TabsContent value="explanation" class="diagnostic-explanation">
          <DiagnosticIssues :detail="detail" @locate="locateEvent" />
          <template v-if="detail.explanation">
            <section>
              <h4>执行步骤</h4>
              <p v-if="!detail.explanation.steps.length">未记录详细步骤</p>
              <ol>
                <li v-for="step in detail.explanation.steps.slice(0, 6)" :key="step.event_id">
                  <div class="flex items-center justify-between gap-2">
                    <strong
                      >{{ step.action
                      }}<template v-if="step.model_request">
                        · {{ step.model_request.label }}</template
                      ></strong
                    >
                    <span class="text-xs text-muted-foreground">{{ logDate(step.at, true) }}</span>
                  </div>
                  <p v-if="step.input">{{ step.input_summary }}</p>
                  <p>
                    {{ stepStatus(step.event_id, step.output.status)
                    }}<template v-if="step.output.rows !== null">
                      · {{ step.output.rows }} 条数据</template
                    >
                  </p>
                  <BaseButton size="sm" variant="ghost" @click="locateEvent(step.event_id)"
                    >核对证据</BaseButton
                  >
                </li>
              </ol>
              <BaseButton
                v-if="detail.explanation.steps.length > 6"
                variant="link"
                @click="openTimeline"
                >在时间线查看全部步骤</BaseButton
              >
            </section>
            <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
              ><template #trigger>最终影响与记录完整性</template>
              <p>{{ detail.explanation.business_result }}</p>
              <p class="am-description">
                原始模型请求体、隐藏思考和业务结果行不采集；旧记录缺失的上下文或条件不会补造。
              </p>
              <details>
                <summary>查看缺失、截断及未采集项</summary>
                <dl class="diagnostic-fields">
                  <template v-for="(value, key) in detail.explanation.completeness" :key="key"
                    ><dt>{{ key }}</dt>
                    <dd>{{ display(value) }}</dd></template
                  >
                </dl>
              </details>
            </BaseDisclosure>
          </template>
          <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
            ><template #trigger>查询目标</template>
            <p
              v-if="
                detail.explanation?.business_goal &&
                detail.explanation.business_goal !== original?.question
              "
            >
              {{ detail.explanation.business_goal }}
            </p>
            <p class="am-description">
              对话第 {{ (detail.context?.round_number ?? selectedNumber) || "未记录" }} 轮 ·
              本轮模型请求 {{ detail.summary.model_calls }} 次 · 工具
              {{ detail.summary.tool_calls }} 次 · 自动重试 {{ detail.summary.retries }} 次
            </p>
            <p>实际目标 · {{ trace?.goal || "未记录或当前不可访问" }}</p>
            <p>
              继承目标 ·
              {{
                trace?.parent_round ? "第 " + trace.parent_round + " 轮" : "未记录可核实的来源轮次"
              }}
            </p>
            <p v-if="trace?.parent_goal">原目标 · {{ trace.parent_goal }}</p>
            <p
              v-for="item in detail.context?.history"
              :key="item.round_number"
              class="am-description"
            >
              第 {{ item.round_number }} 轮原问 · {{ item.question }}
            </p>
          </BaseDisclosure>
          <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
            ><template #trigger>实际查询与回答来源</template>
            <p v-for="item in trace?.conditions" :key="item">{{ item }}</p>
            <p v-if="!trace?.conditions.length">未记录可核实的机构、指标及统计日。</p>
            <p>
              比较基期 · {{ trace?.bases.join("、") || "回执未单列，可在执行详情核对查询条件" }}
            </p>
            <p>校验与异常 · {{ trace?.checks.join("、") || "无可用的异常回执" }}</p>
            <p>交付来源 · {{ trace?.delivery || "未记录" }}</p>
            <ReportRevisions :quality="trace?.answer_quality" :notes="trace?.revision_notes" />
            <details v-if="trace?.sources.length">
              <summary>查看来源与段落引用</summary>
              <p v-for="item in trace.sources" :key="item" class="break-all">{{ item }}</p>
            </details>
          </BaseDisclosure>
          <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
            ><template #trigger>调用与耗时</template>
            <p>
              已记录输入 {{ detail.summary.input_tokens ?? "未知" }} · 输出
              {{ detail.summary.output_tokens ?? "未知" }} Token · 缺少用量
              {{ detail.summary.usage_unknown_calls }} 次
            </p>
            <p>
              服务端首段 {{ logDuration(trace?.first_visible_ms ?? null) }} · 模型合计
              {{ logDuration(detail.execution?.model_ms ?? null) }}
            </p>
            <p class="am-description">
              服务端首段不包含浏览器绘制时间。未独立采集的网络和渲染耗时无法拆分。
            </p>
            <p>
              各次模型首个输出（毫秒） · {{ trace?.model_first_token_ms.join("、") || "未记录" }}
            </p>
            <details v-if="trace?.steps.length">
              <summary>逐次调用与已记录用量</summary>
              <p v-for="step in trace.steps" :key="step.id">
                {{ step.name }} · {{ step.note }} · {{ logDuration(step.duration_ms)
                }}<template v-if="step.usage">
                  · 输入 {{ step.usage.input_tokens ?? "未知" }} / 输出
                  {{ step.usage.output_tokens ?? "未知" }} / 缓存读
                  {{ step.usage.cache_read_tokens ?? "未知" }} / 缓存写
                  {{ step.usage.cache_write_tokens ?? "未知" }} Token</template
                >
              </p>
            </details>
          </BaseDisclosure>
          <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
            ><template #trigger>业务知识与查询方案</template>
            <p>知识修订 · {{ knowledge?.knowledge_revision || "未记录" }}</p>
            <p>
              命中条目标识 ·
              {{
                knowledge?.knowledge_entry_hashes === ""
                  ? "未命中"
                  : knowledge?.knowledge_entry_hashes || "未记录"
              }}
            </p>
            <KnowledgeHits v-if="knowledge" :key="detail.request_id" :fields="knowledge" />
            <p>
              关联指标 {{ knowledge?.knowledge_metric_count ?? "未记录" }} · 可用方案
              {{ knowledge?.knowledge_plan_count ?? "未记录" }}
            </p>
            <p v-for="plan in trace?.plans" :key="plan">执行方案 · {{ plan }}</p>
            <p v-if="!trace?.plans.length">未记录已执行方案，候选命中不能证明实际执行。</p>
          </BaseDisclosure>
          <BaseDisclosure class="diagnostic-group" trigger-class="w-full" content-class="py-2"
            ><template #trigger>提示词与分析方法</template>
            <p class="break-all">
              问数提示词
              {{ detail.prompt_version_number ? "v" + detail.prompt_version_number : "" }} ·
              {{ detail.prompt_version ?? "未记录" }}
            </p>
            <p class="break-all">Skill 版本 · {{ detail.skill_version ?? "未记录" }}</p>
            <p class="am-description">
              首段上下文大小（字节） · 机构 {{ knowledge?.organization_bytes ?? "未记录" }} · 知识
              {{ knowledge?.knowledge_bytes ?? "未记录" }} · 方法
              {{ knowledge?.method_bytes ?? "未记录" }} · 历史
              {{ knowledge?.history_source_bytes ?? "未记录" }} · 目标
              {{ knowledge?.target_bytes ?? "未记录" }}
            </p>
            <p v-if="methodUsage">
              可用目录 · {{ methodUsage.catalog }} · 自动提供正文 · {{ methodUsage.attached }} ·
              工具读取正文 · {{ methodUsage.read }}
            </p>
            <p v-if="methodUsage?.incomplete" class="am-description">
              方法记录不完整，仅列出已确认的事件。未记录的内容无法判断是否提供或读取。
            </p>
            <p class="am-description">
              读取记录仅说明本轮工具成功返回正文，回答是否正确应用方法仍需核对。
            </p>
          </BaseDisclosure>
        </TabsContent>
        <TabsContent value="timeline">
          <div class="diagnostic-event-toolbar">
            <span>显示 {{ events.length }} / {{ detail.events.length }} 个事件 · 按执行顺序</span
            ><BaseSelect v-model="eventFilter" :options="eventOptions" aria-label="事件筛选" />
          </div>
          <p v-if="!events.length" class="diagnostic-empty">
            {{ detail.capture_level === "summary" ? "正常轮次仅保存汇总统计" : "暂无匹配事件" }}
          </p>
          <details
            v-for="event in events"
            :key="event.event_id"
            :ref="(node) => focusEvidence(event.event_id, node)"
            :id="'diagnostic-event-' + event.event_id"
            class="diagnostic-event"
            :class="event.outcome"
            :open="expanded.has('event:' + event.event_id)"
            @toggle="setExpanded('event:' + event.event_id, $event)"
          >
            <summary>
              <span
                ><small>{{ eventTime(event.occurred_at) }} · {{ event.node_id }}</small
                ><strong v-if="isDiagnosticFailure(event)"
                  >{{ diagnosticStage(event) }} · {{ diagnosticReason(event) }}</strong
                >
                <strong v-else>{{
                  eventTitle[event.event_type] ??
                  (event.event_type.startsWith("harness.") ? "Harness 执行事件" : event.event_type)
                }}</strong></span
              ><ChevronRight />
            </summary>
            <small
              >{{ eventTitle[event.event_type] }} · {{ event.event_type }} ·
              {{ event.event_id }}</small
            >
            <small> · 原始状态：{{ event.outcome }}</small>
            <template v-for="issue in detail.explanation?.issues" :key="issue.event_id">
              <div v-if="issue.event_id === event.event_id" class="diagnostic-observation">
                <p>{{ issue.location }}</p>
                <p>{{ issue.confirmed_fact }}</p>
                <p>{{ issue.expected }}</p>
                <p>{{ issue.recovery }}</p>
                <p>{{ issue.cause }}</p>
              </div>
            </template>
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
                >{{
                  typeof call.start.fields.model_request_number === "number"
                    ? "本轮模型请求序号 " + call.start.fields.model_request_number
                    : "本段已采集模型请求序号 " + (index + 1)
                }}
                · {{ call.start.fields.model_name }} ·
                {{
                  typeof call.start.fields.attempt === "number"
                    ? call.start.fields.attempt > 1
                      ? "自动重试第 " + (call.start.fields.attempt - 1) + " 次"
                      : "首次尝试"
                    : "尝试序号未采集"
                }}</strong
              ><ChevronRight />
            </summary>
            <div v-for="event in call.events" :key="event.event_id" class="diagnostic-call">
              <small>{{
                isDiagnosticFailure(event)
                  ? diagnosticReason(event)
                  : (eventTitle[event.event_type] ?? event.event_type)
              }}</small>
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
                Object.entries(detail).filter(([key]) => !['events', 'summary'].includes(key)),
              )"
              :key="key"
              ><dt>{{ fieldTitle[key] ?? key }}</dt>
              <dd>{{ display(value) }}</dd></template
            >
          </dl></TabsContent
        >
      </TabsRoot>
    </template>
    <p v-else-if="!error" class="diagnostic-empty">本轮诊断不可用</p>
  </aside>
</template>
