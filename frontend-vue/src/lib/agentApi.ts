import { clearAccessToken, getAccessToken, setAuthFailureReason } from "@/lib/authSession"
import { agentApiBase } from "@/lib/apiBase"
import type { AssistantBlock } from "@/lib/assistantText"
import type { AnalysisReportView, BackendNextClarification, BusinessReportChart, TimeVariant } from "@/types/api"

/**
 * 智能助手（agent-service）接口封装。
 * 使用公共同源接口基址：开发/单体沿用 /agent-api，行内网关构建使用 /api/agent。
 * 网关模式沿用一期 Nginx 的 /api/ 转发，由 Gateway 分发，产物不写入固定服务地址。
 */

/** 流空闲上限：服务端 drive 挂起（模型重试、工具卡死）时超过此时长即判定中断。 */
const STREAM_IDLE_TIMEOUT_MS = 150_000

/**
 * 带空闲超时的分块读取：read() 本身不参与 signal 竞速，服务端不写数据也不结束响应时，
 * 裸 read() 会永久挂起，消息就停在 pending。超时后返回 done 让调用方按中断处理。
 */
function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
    timer = setTimeout(() => resolve({ done: true, value: undefined }), timeoutMs)
  })
  return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer))
}

export class AgentApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "AgentApiError"
  }
}

/** 原生会话持久化；404 不可自动重建并重发。 */
export class AgentSessionNotFoundError extends AgentApiError {
  constructor(message = "智能助手会话不存在，请选择其他会话或新建会话。") {
    super(message, 404)
    this.name = "AgentSessionNotFoundError"
  }
}

/** 会话条目；legacy 为旧格式只读会话，不可再提问。 */
export interface AgentSessionItem {
  session_id: string
  title?: string
  preview?: string
  /** 服务端返回毫秒时间戳；兼容已有 ISO 日期输入。 */
  created_at: number | string
  last_active_at: number | string
  running: boolean
  legacy?: boolean
}

/** 历史消息条目：用户提问、助手回答（含调用过的工具名）、工具结果明细。 */
export type AgentSessionMessage =
  | { role: "user"; request_id?: string; text: string; timestamp: number | null }
  | { role: "assistant"; business_protocol?: "frame_v1"; text: string; error?: string; error_code?: string; retryable?: boolean; tools?: string[]; tool_calls?: { id?: string; tool: string }[]; timestamp: number | null }
  | { role: "tool"; tool: string; details: unknown; is_error: boolean; tool_call_id?: string; elapsed_ms?: number; timestamp: number | null }
  | { role: string; text?: string; timestamp: number | null }

export type QuestionField = "organizations" | "comparison_organizations" | "metrics"
export type QuestionStatus = "open" | "answered" | "rejected" | "superseded" | "abandoned"

export interface QuestionOption {
  option_id: string
  no: number
  label: string
  description?: string
}

export interface QuestionScope {
  task_ref: string
  target_ref: string
  field: QuestionField
  item_ref: string
}

interface PendingQuestionBase {
  question_id: string
  version: number
  scope: QuestionScope
  prompt: string
  selection_mode: "single" | "multiple"
  options: QuestionOption[]
  status: QuestionStatus
  issued_operation_id: string
}

export type PendingQuestion = PendingQuestionBase & (
  | { kind: "choice"; confirmation_option_id?: never }
  | { kind: "confirm"; confirmation_option_id: string }
)

export type AnswerChoice =
  | { type: "select"; option_ids: string[] }
  | { type: "accept" }
  | { type: "reject" }
  | { type: "none_of_these" }

/** 浏览器可信点击输入；不包含模型证据、正式编码或服务端内部绑定。 */
export interface Answer {
  question_id: string
  version: number
  choice: AnswerChoice
}

export interface AnswerReceipt {
  question_id: string
  version: number
  outcome: "applied" | "declined" | "not_applied" | "already_applied"
  selected_options?: QuestionOption[]
  notice: string
  code?: string
}

/** 会话级当前状态；历史题目快照本身不被重写。 */
export interface QuestionState {
  question_id: string
  version: number
  status: QuestionStatus
}

export interface AgentSessionDetail {
  executions?: import("@/types/roundExecution").RoundExecutionSnapshot[]
  session_id: string
  title?: string
  preview?: string
  created_at: number | string
  running: boolean
  /** 当前活动原生 operation；重连后用于显式停止 */
  operation_id?: string | null
  /** 当前可继续展示的正文尝试；null 表示旧预览已失效。 */
  answer_stream?: { call_seq: number; mode: "text" | "reply" | "none" } | null
  model_wait?: ModelWaitPhase | null
  legacy?: boolean
  messages: AgentSessionMessage[]
  question_states?: QuestionState[]
}

/** metric_ask / 结构化查询工具结束时附带的结构化结果引用；完整明细经后端 result 接口分页读取。 */
export interface MetricAskDetails {
  kind: "metric_ask" | "metric_query_structured" | "metric_read" | "business_report"
  task_id?: string
  version?: number
  result_id?: string
  status: string
  public_answer?: string
  columns?: string[]
  rows?: Record<string, unknown>[]
  row_count?: number
  truncated?: boolean
  message?: string | null
  error_code?: string | null
  clarification_prompt?: string
  /** 后端结构化澄清对象原样透传，供前端渲染澄清表单。 */
  clarification?: BackendNextClarification | null
  /** 服务端给出的回答正文结构块；缺失/null/空数组表示回退前端 markdown 解析。 */
  public_answer_blocks?: AssistantBlock[] | null
  /** 备选时间口径，与 clarification 同层下发；前端渲染切换 chips，点选后以 time_override 重查。 */
  time_variants?: TimeVariant[]
  org_codes?: string[]
  run_refs?: string[]
  query_execution?: { status?: string }
  data_availability?: { status?: string }
  partial_analysis?: boolean
  narrative_repaired?: boolean
  fallback_reason?: string
  gaps?: string[]
  report?: {
    lineage?: AnalysisReportView["lineage"]
    summary?: string
    sections?: Array<{ title: string; text: string }>
    charts?: BusinessReportChart[]
    presentation?: {
      changes?: AnalysisReportView["changes"]
      document_kind?: AnalysisReportView["document_kind"]
      document_title?: string
      body_mode?: "narrative"
      default_result_view?: "table"
      version: number; scope: string; source_notices: string[]; limitations: string[]
      profile?: "brief" | "snapshot" | "trend" | "diagnostic" | "multi_topic"
      density?: "compact" | "medium" | "detailed"
      variant?: number
      layout?: Array<"summary" | "data" | "analysis">
      labels?: { summary?: string; data?: string; analysis?: string; gaps?: string; sources?: string }
    }
    plans: Array<{ objective?: string; questions?: string[]; rationale?: string } | undefined>
  }
}

/** 提问输入（协议 V3）：request_id 由浏览器每次确认发送生成，网络重试不变 */
export interface AgentPromptInput {
  request_id: string
  /** 纯点击提交为空串；不得以选项 label 或合成目标冒充用户键入内容。 */
  message: string
  answers?: Answer[]
  clarification_target?: { task_id: string; version: number; clarification_id: string }
  selected_answers?: Record<string, unknown>
  /** 点选系统待确认清单的选项；仅对该待确认 Frame 生效 */
  clarification_selection?: { frame_id: string; option_ids: string[] }
  /** 点选备选时间口径后的显式重查区间；原样透传，不做前端日期换算 */
  time_override?: { start: string; end: string }
}

/** 系统待确认清单中的一项；编号与服务端保存的清单一致 */
export interface ClarificationChoice {
  no: number
  id: string
  label: string
}

/** resolve_business_turn 待确认回执中的规范清单 */
export interface ClarificationChoiceSet {
  frame_id: string
  options: Array<{ title: string; options: ClarificationChoice[] }>
  /** 与助手正文末尾追加的清单逐字一致 */
  listing: string
  confirmation_unclear?: boolean
}

export type ModelWaitPhase = "first_response" | "stream_idle"
export type AgentSnapshot = Pick<AgentSessionDetail, "messages" | "running" | "operation_id" | "answer_stream" | "model_wait" | "question_states" | "executions">

export interface CalculationDetails {
  sources?: Array<{ task_id: string; result_id: string; source_scope_id: string | null; historical: boolean }>
  retryable?: boolean
  kind: "metric_calculate"
  status: string
  calculation_id?: string
  task_id?: string
  message?: string
  results?: Array<{ name: string; label: string; expression: string; value: string; display_value: string; unit: string; variables: string[] }>
  inputs?: Record<string, { metric_name?: string; org_name?: string; date?: string; value: string; unit?: string; source_text?: string }>
}

export type AgentStreamEvent =
  | { type: "accepted"; operation_id?: string; request_id?: string; snapshot?: AgentSnapshot }
  | ({ type: "snapshot" } & AgentSnapshot)
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; tool: string; tool_call_id?: string }
  | { type: "tool_end"; occurred_at?: number; tool: string; tool_call_id?: string; details: unknown; isError: boolean }
  | { type: "message_done"; text: string }
  | { type: "answer_delta"; call_seq: number; mode: "text" | "reply"; text: string; charts?: BusinessReportChart[] }
  | { type: "answer_reset"; call_seq: number; reason: "tool_call" | "retry" | "error" | "superseded" }
  /** 执行期心跳：模型重试与工具执行期间没有可投影事件，用于区分“仍在执行”与“卡死”。 */
  | { type: "progress"; elapsed_ms?: number; model_wait?: ModelWaitPhase | null; execution?: import("@/types/roundExecution").RoundExecutionSnapshot }
  | { type: "execution"; execution: import("@/types/roundExecution").RoundExecutionSnapshot }
  | { type: "model_wait"; phase: ModelWaitPhase | null }
  /** “理解问题”阶段的非工具步骤（读取上下文、识别指标、模型分析）；同一 activity_id 覆盖更新，只在实时流中出现。 */
  | { type: "activity"; activity_id: string; label: string; status: "running" | "done" | "error" | "interrupted"; note?: string; conditions?: { label: string; value: string }[] }
  | {
      type: "run_terminal"
      operation_id?: string
      request_id?: string
      executions?: import("@/types/roundExecution").RoundExecutionSnapshot[]
      run_status: string
      answer_status: string
      error_code?: string | null
      retryable?: boolean
      /** 服务端已脱敏的失败原因摘要，error_code 为空时用于给出可读提示。 */
      error_message?: string | null
      business_tasks?: Array<{ task_id: string; status: string; result_id?: string | null; error_code?: string | null }>
      timings_ms?: { auth_ms: number; total_ms: number; model_ms?: number[]; tool_ms?: number[];
        first_visible_ms?: number | null; model_first_token_ms?: number[] }
    }
  | { type: "error"; message?: string }

/** 提取 agent-service 的 detail 错误，兼容非 JSON 响应，页面可直接展示失败原因。 */
async function getRequestErrorMessage(response: Response): Promise<string> {
  const fallback = `智能助手请求失败（${response.status}）`
  const text = await response.text()
  if (!text) return fallback
  try {
    const data = JSON.parse(text) as { detail?: unknown }
    if (typeof data.detail === "string" && data.detail.trim()) return data.detail
    if (data.detail !== undefined) return JSON.stringify(data.detail)
  } catch {
    // 非 JSON 错误正文原样反馈，便于定位代理或服务异常。
  }
  return text.trim() || fallback
}

async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
  const token = getAccessToken()
  let response: Response
  try {
    response = await fetch(`${agentApiBase}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    })
  } catch {
    throw new AgentApiError("无法连接智能助手服务，请确认服务已启动后重试。", 0)
  }
  if (!response.ok) {
    const message = await getRequestErrorMessage(response)
    // 与主接口一致：仅使本次请求实际使用的令牌失效，避免过期 401 顶掉新登录会话。
    if (response.status === 401 && clearAccessToken(token)) {
      setAuthFailureReason(message)
      window.dispatchEvent(new CustomEvent("ask-metric:auth-invalid", { detail: message }))
    }
    if (response.status === 404) throw new AgentSessionNotFoundError(message)
    throw new AgentApiError(message, response.status)
  }
  return response
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await requestResponse(path, init)
  if (response.status === 204 || response.headers.get("content-length") === "0") return undefined as T
  return response.json() as Promise<T>
}

export function listQueryLogSessions(filters: import("@/types/queryLogs").LogFilters, signal?: AbortSignal) {
  const params = new URLSearchParams(Object.entries(filters).map(([key, value]) => [key, String(value)]))
  return request<import("@/types/queryLogs").LogSessionList>(`/query-logs?${params}`, { cache: "no-store", signal })
}

export function logRegression(id:string,round:string,signal:AbortSignal) {
  return request<{questions:string[];fingerprint:string}>(`/query-logs/${encodeURIComponent(id)}/regression/${encodeURIComponent(round)}`, {cache:"no-store",signal})
}
export function addLogRegression(id:string,round:string,input:{fingerprint:string;start:number;expected:string;dataset_id?:string;version?:number;name?:string}) {
  return request<{id:string;version:number}>(`/query-logs/${encodeURIComponent(id)}/regression/${encodeURIComponent(round)}`, {method:"POST",body:JSON.stringify(input)})
}

export function getQueryLogSession(id: string, signal?: AbortSignal) {
  return request<import("@/types/queryLogs").LogSession>(`/query-logs/${encodeURIComponent(id)}`, { cache: "no-store", signal })
}

export function listDiagnosticRounds(filters: Record<string, string>, signal?: AbortSignal) {
  const params = new URLSearchParams(filters)
  return request<import("@/types/inquiryDiagnostics").DiagnosticRoundList>(`/query-logs/diagnostics/rounds/list?${params}`, { cache: "no-store", signal })
}

export function getDiagnosticSession(id: string, signal?: AbortSignal) {
  return request<import("@/types/inquiryDiagnostics").DiagnosticSessionDetail>(`/query-logs/diagnostics/${encodeURIComponent(id)}`, { cache: "no-store", signal })
}

export function getDiagnosticRound(id: string, requestId: string, signal?: AbortSignal) {
  return request<import("@/types/inquiryDiagnostics").DiagnosticDetail>(`/query-logs/diagnostics/${encodeURIComponent(id)}/rounds/${encodeURIComponent(requestId)}`, { cache: "no-store", signal })
}

export async function exportDiagnostic(id: string, format: "txt" | "json", requests?: string[]) {
  const params = new URLSearchParams({format})
  if (requests) params.set("requests", requests.join(","))
  const response = await requestResponse(`/query-logs/diagnostics/${encodeURIComponent(id)}/export?${params}`, {cache:"no-store"})
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement("a")
  link.href = url
  link.download = `ask-metric-${id}${requests?.length === 1 ? "-" + requests[0] : ""}.${format}`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function createAgentSession() {
  return request<{ session_id: string; created_at: number | string }>("/sessions", { method: "POST" })
}

export function listAgentSessions() {
  return request<{ items: AgentSessionItem[] }>("/sessions", { cache: "no-store" })
}

/** 新版只返回当前账号的活动操作。滚动升级时旧服务会忽略 view，仍返回普通列表。 */
export async function listActiveAgentSessions(signal: AbortSignal) {
  const data = await request<{ active?: unknown; items?: unknown }>("/sessions?view=active", {
    cache: "no-store",
    signal,
  })
  const active = new Map<string, string | null>()
  const rows = data?.active !== undefined ? data.active : data?.items
  if (!Array.isArray(rows)) throw new AgentApiError("未取得会话运行状态", 502)
  const entries: unknown[] = rows
  for (const row of entries) {
    if (!row || typeof row !== "object" || !("session_id" in row) ||
      typeof row.session_id !== "string" || !row.session_id)
      throw new AgentApiError("会话标识无效", 502)
    if (data.active !== undefined) {
      if (!("operation_id" in row) || typeof row.operation_id !== "string" || !row.operation_id)
        throw new AgentApiError("会话操作标识无效", 502)
      active.set(row.session_id, row.operation_id)
    } else {
      if (!("running" in row) || typeof row.running !== "boolean")
        throw new AgentApiError("会话运行状态无效", 502)
      if (row.running) active.set(row.session_id, null)
    }
  }
  return active
}

export interface HistoryQuestion {
  session_id: string
  question: string
  asked_at: number
  turn: number
}

export function listMyQuestions(signal: AbortSignal) {
  return request<{ items: HistoryQuestion[] }>("/me/question-history", { cache: "no-store", signal })
}

export function getAgentSession(sessionId: string, options?: { resume?: boolean; history?: boolean; signal?: AbortSignal }) {
  const suffix = options?.history ? "?view=history&resume=false" : options?.resume === false ? "?resume=false" : ""
  return request<AgentSessionDetail>(`/sessions/${encodeURIComponent(sessionId)}${suffix}`, {
    cache: "no-store", signal: options?.signal,
  })
}

export function deleteAgentSession(sessionId: string) {
  return request<void>(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" })
}

export function renameAgentSession(sessionId: string, title: string) {
  return request<{ session_id: string; title: string }>(`/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  })
}

async function cancelAgentSession(sessionId: string, target: { operation_id: string } | { request_id: string }) {
  const response = await requestResponse(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {
    method: "POST", body: JSON.stringify(target),
  })
  if (response.status === 202) return "queued" as const
  if (response.status === 204) return "confirmed" as const
  throw new AgentApiError("停止请求未返回可确认的状态，请重新打开会话核对。", response.status)
}

/** 显式停止：共享模式的 202 仅表示接收请求，实际停止由后续会话终态确认。 */
export function cancelAgentOperation(sessionId: string, operationId: string) {
  return cancelAgentSession(sessionId, { operation_id: operationId })
}

/** accepted之前按浏览器已生成的请求身份停止；服务端持久化取消，迟到的同一请求不能开始执行。 */
export function cancelAgentRequest(sessionId: string, requestId: string) {
  return cancelAgentSession(sessionId, { request_id: requestId })
}

export interface AgentPromptOptions {
  signal?: AbortSignal
  onEvent: (event: AgentStreamEvent) => void
}

/**
 * 发起提问并读取 SSE 事件流（协议 V3）。
 * EventSource 不支持 POST 与自定义请求头，这里用 fetch + ReadableStream 手动解析。
 * fetch abort 只停止观察，不取消服务端执行；停止需调用 cancelAgentOperation。
 */
export async function promptAgentSession(sessionId: string, input: AgentPromptInput, options: AgentPromptOptions) {
  return streamAgentSession(sessionId, input, options)
}

export function observeAgentSession(sessionId: string, options: AgentPromptOptions) {
  return streamAgentSession(sessionId, undefined, options)
}

async function streamAgentSession(sessionId: string, input: AgentPromptInput | undefined, options: AgentPromptOptions) {
  const token = getAccessToken()
  let response: Response
  try {
    response = await fetch(`${agentApiBase}/sessions/${encodeURIComponent(sessionId)}/${input ? "prompt" : "stream"}`, {
      method: input ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "X-Agent-Answer-Streaming": "v1",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(input ? { body: JSON.stringify({ protocol_version: 3, ...input }) } : {}),
      signal: options.signal ?? null,
    })
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error
    throw new AgentApiError("无法连接智能助手服务，请确认服务已启动后重试。", 0)
  }
  if (!response.ok) {
    const messageText = await getRequestErrorMessage(response)
    if (response.status === 401 && clearAccessToken(token)) {
      setAuthFailureReason(messageText)
      window.dispatchEvent(new CustomEvent("ask-metric:auth-invalid", { detail: messageText }))
    }
    if (response.status === 404) throw new AgentSessionNotFoundError(messageText)
    throw new AgentApiError(messageText, response.status)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new AgentApiError("当前浏览器不支持流式响应，请更换浏览器后重试。", 0)

  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  try {
    for (;;) {
      // 服务端 drive 挂起时不会主动结束响应；无超时的 read() 会让消息永久停在 pending。
      const { done, value } = await readWithIdleTimeout(reader, STREAM_IDLE_TIMEOUT_MS)
      if (options.signal?.aborted) throw new DOMException("已停止观察", "AbortError")
      if (done) break
      // CR 和 LF 可能分属两个网络块，只需拼回跨块的行尾。
      const chunk = decoder.decode(value, { stream: true })
      if (buffer.endsWith("\r") && chunk.startsWith("\n")) buffer = buffer.slice(0, -1)
      buffer += chunk.replace(/\r\n/g, "\n")
      let boundary = buffer.indexOf("\n\n")
      while (boundary >= 0) {
        // 取消与数据读取可能在同一帧完成，已缓冲事件也必须遵守观察生命周期。
        if (options.signal?.aborted) throw new DOMException("已停止观察", "AbortError")
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = parseSseBlock(block)
        if (event) {
          options.onEvent(event)
          if (event.type === "run_terminal" || event.type === "error") return
        }
        boundary = buffer.indexOf("\n\n")
      }
    }
    throw new AgentApiError("智能助手连接中断，回答可能不完整；请刷新查看最终状态。", 0)
  } catch (error) {
    if (isAgentAbortError(error) || error instanceof AgentApiError) throw error
    throw new AgentApiError("智能助手连接中断，正在重新获取执行状态。", 0)
  } finally {
    // 断线只停止观察：服务端原生 operation 继续执行，重连后可读快照恢复。
    reader.cancel().catch(() => {})
  }
}

function parseSseBlock(block: string): AgentStreamEvent | null {
  let eventName = ""
  const dataLines: string[] = []
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim()
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
  }
  if (!eventName || !dataLines.length) return null
  if (!["accepted", "snapshot", "text_delta", "tool_start", "tool_end", "message_done", "answer_delta", "answer_reset",
    "progress", "model_wait", "execution", "activity", "run_terminal", "error"].includes(eventName)) return null
  let data: Record<string, unknown>
  try {
    data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>
  } catch {
    return null
  }
  if (eventName === "model_wait" && data.phase !== null && data.phase !== "first_response" && data.phase !== "stream_idle") return null
  return { ...data, type: eventName } as AgentStreamEvent
}

export function isAgentAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError"
}
