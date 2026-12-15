import type { BackendNextClarification } from "@/types/api"
import type { CalculationDetails, MetricAskDetails } from "./agentApi"
import type { AvailabilityDetails } from "./dataAvailability"
import type { CatalogOverviewDetails } from "./replyPresentation"
import type { QuerySqlReference } from "@/types/querySql"
import { appendQuerySqlReferences } from "./querySql"

/** 仅保存服务端交付与展示附件；工具进度、会话和组件生命周期仍由面板管理。 */
export interface ChatToolResultState {
  content: string
  nativeAnswer?: boolean
  answerDelivered?: boolean
  /** null 表示本轮请求导出，但没有可用的原回答。 */
  exportSourceRequestId?: string | null
  taskIds?: string[]
  querySqlReferences?: QuerySqlReference[]
  metricAskDetails?: MetricAskDetails
  queryResults?: MetricAskDetails[]
  calculations?: CalculationDetails[]
  availability?: AvailabilityDetails[]
  availabilityError?: string
  catalogOverviews?: CatalogOverviewDetails[]
  metricAskClarification?: BackendNextClarification
  metricAskClarificationPrompt?: string
  clarificationTarget?: { task_id: string; version: number; clarification_id: string }
}

/** 旧记录可能只有任务 ID；已签发的结果版本和行数必须与后端分页回执一致。 */
export function matchesResultPage(
  ref: Pick<MetricAskDetails, "task_id" | "result_id" | "row_count">,
  page: { task_id: string; result_id: string; row_count: number },
) {
  return ref.task_id === page.task_id && ref.row_count === page.row_count &&
    (ref.result_id === undefined || ref.result_id === page.result_id)
}

/** 已交付全部行的合并报告可在本地分页；大查询任务仍通过原任务下载。 */
export function resultTableFromReceipt(details: MetricAskDetails) {
  const rows = details.rows
  if (!Array.isArray(rows)) return null
  const count = details.row_count ?? rows.length
  if (details.kind === "business_report" && !details.task_id) {
    if (details.truncated || rows.length !== count) return null
  } else if (count > 100) return null
  const columns = details.columns?.length ? details.columns : Object.keys(rows[0] ?? {})
  return columns.length ? { columns, rows } : null
}

function metricAskDetails(value: Record<string, unknown>): MetricAskDetails | undefined {
  const kind = value.kind
  if (typeof value.status !== "string") return undefined
  // 状态回查不等于读取结果，不能把成功状态显示成一次空查询。
  if (
    kind === "metric_read" &&
    !value.result_id &&
    !["error", "failed"].includes(value.status.toLowerCase())
  )
    return undefined
  return kind === "metric_ask" ||
    kind === "metric_query_structured" ||
    kind === "metric_read" ||
    kind === "business_report"
    ? (value as unknown as MetricAskDetails)
    : undefined
}

export function applyChatToolResult<T extends ChatToolResultState>(state: T, value: unknown): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return state
  const receipt = value as Record<string, unknown>
  if (receipt.answer_selected === false) return state
  if (receipt.kind === "conversation_reply" && receipt.status === "answered" && receipt.reply_type === "export_previous_pdf") {
    const action = receipt.export_action
    if (action && typeof action === "object" && "format" in action && action.format === "pdf"
      && "source_request_id" in action && typeof action.source_request_id === "string" && action.source_request_id.trim())
      return { ...state, exportSourceRequestId: action.source_request_id }
    return { ...state, exportSourceRequestId: null }
  }
  const previousReferences = state.querySqlReferences ?? []
  const querySqlReferences = appendQuerySqlReferences(previousReferences, receipt)
  if (querySqlReferences !== previousReferences) state = { ...state, querySqlReferences }
  if (
    ((receipt.kind === "answer_present" && receipt.delivery === "business_answer_v1") ||
      (receipt.kind === "runtime_delivery" &&
        receipt.version === 1 &&
        typeof receipt.operation_id === "string" &&
        Boolean(receipt.operation_id) &&
        ["result", "explanation", "incomplete"].includes(String(receipt.outcome)))) &&
    receipt.status === "delivered" &&
    typeof receipt.public_answer === "string" &&
    receipt.public_answer.trim()
  ) {
    return {
      ...state,
      answerDelivered: true,
      content: receipt.public_answer,
      metricAskClarification: undefined,
      metricAskClarificationPrompt: undefined,
      clarificationTarget: undefined,
    }
  }
  if (receipt.kind === "data_availability") {
    if (receipt.status !== "succeeded")
      return {
        ...state,
        availabilityError:
          "数据覆盖查询未完成，请确认登录和查询条件，或缩小范围后重试；这不代表没有数据。",
      }
    return {
      ...state,
      availabilityError: undefined,
      availability: state.availability?.length
        ? state.availability
        : [value as AvailabilityDetails],
    }
  }
  if (receipt.kind === "catalog_overview")
    return {
      ...state,
      catalogOverviews: [...(state.catalogOverviews ?? []), value as CatalogOverviewDetails],
    }
  if (receipt.kind === "metric_calculate" && typeof receipt.status === "string") {
    const calculation = value as CalculationDetails
    return {
      ...state,
      taskIds: calculation.task_id
        ? [...new Set([...(state.taskIds ?? []), calculation.task_id])]
        : state.taskIds,
      calculations: [
        ...(state.calculations ?? []).filter(
          (previous) => !(calculation.status === "succeeded" && previous.retryable),
        ),
        calculation,
      ],
    }
  }
  const details = metricAskDetails(receipt)
  if (!details) return state
  const taskIds = details.task_id
    ? [...new Set([...(state.taskIds ?? []), details.task_id])]
    : state.taskIds
  if (details.status === "clarification_required" && details.clarification) {
    return {
      ...state,
      taskIds,
      metricAskClarification: details.clarification,
      metricAskClarificationPrompt: details.clarification_prompt,
      clarificationTarget:
        details.task_id && details.clarification.id && details.version !== undefined
          ? {
              task_id: details.task_id,
              version: details.version,
              clarification_id: details.clarification.id,
            }
          : undefined,
    }
  }
  return {
    ...state,
    taskIds,
    metricAskDetails: details,
    content: state.nativeAnswer ? state.content : (details.public_answer ?? state.content),
    ...(details.status === "succeeded"
      ? {
          metricAskClarification: undefined,
          metricAskClarificationPrompt: undefined,
          clarificationTarget: undefined,
        }
      : {}),
    queryResults:
      details.status === "succeeded" && receipt.semantic_task
        ? [
            ...(state.queryResults ?? []).filter(
              (previous) => previous.task_id !== details.task_id,
            ),
            details,
          ]
        : state.queryResults,
  }
}
