import { toolCallLabel, toolCallSummary, type ToolCallSummary } from "./toolCallSummary"

export type ToolCallDisplay = {
  id: string
  receiptId?: string
  tool: string
  status: "running" | "done" | "error" | "interrupted" | "unknown"
  startedAt?: number
  occurredAt?: number
  elapsedMs?: number
  summary?: ToolCallSummary
  summaryOnly?: boolean
  label?: string
}

export function isSummaryOnly(calls: readonly ToolCallDisplay[] | undefined) {
  return calls?.some(call => call.summaryOnly === true) ?? false
}

interface ToolReceipt {
  tool: string
  tool_call_id?: string
  details: unknown
  isError: boolean
  occurred_at?: number
  elapsed_ms?: number
}

/** 同一工具可返回多批查询，也可以只复用已有结果。空批次仍有外层回执。 */
function resultDetails(details: unknown): unknown[] {
  if (!details || typeof details !== "object") return [details]
  const bundle = details as Record<string, unknown>
  if (
    bundle.kind !== "semantic_results" ||
    !Array.isArray(bundle.results) ||
    !bundle.results.length
  ) {
    return [details]
  }
  const { results, ...published } = bundle
  return results.map((result: unknown) => {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return { kind: "analysis_evidence", status: "failed" }
    }
    const value = result as Record<string, unknown>
    return {
      ...published,
      ...value,
      semantic_task: published.semantic_task ?? value.semantic_task ?? { protocol_version: 2 },
    }
  })
}

/** 实时和历史都按一次工具回执结算，只展开批次，不按批次重复累计工具耗时。 */
export function projectToolReceipt(
  calls: readonly ToolCallDisplay[],
  receipt: ToolReceipt,
  createId: () => string,
) {
  const index = calls.findIndex((call) =>
    receipt.tool_call_id
      ? call.id === receipt.tool_call_id
      : call.tool === receipt.tool && (call.status === "running" || call.status === "unknown"),
  )
  const previous = calls[index]
  // 重连可能在已持久化的工具回执之后重放相同事件，附件和计算也只接收一次。
  if (previous && previous.status !== "running" && previous.status !== "unknown") return
  const id = receipt.tool_call_id || previous?.id || createId()
  const elapsedMs =
    receipt.elapsed_ms ??
    (previous?.startedAt === undefined ? undefined : Math.max(0, Date.now() - previous.startedAt))
  const details = resultDetails(receipt.details)
  const previousSummaryOnly = isSummaryOnly(calls)
  const summaryOnly = previousSummaryOnly || details.some(item => item && typeof item === "object"
    && "inquiry_summary_only" in item && item.inquiry_summary_only === true)
  const steps = details.map((result, batch): ToolCallDisplay => {
    const summary = toolCallSummary(result, receipt.isError, summaryOnly)
    return {
      id: batch === 0 ? id : JSON.stringify([id, batch]),
      ...(details.length > 1 ? { receiptId: id } : {}),
      tool: receipt.tool,
      status: receipt.isError || summary?.failed ? "error" : "done",
      label: toolCallLabel(receipt.tool, result),
      summary,
      ...(summaryOnly ? { summaryOnly: true } : {}),
      occurredAt: receipt.occurred_at,
      elapsedMs: batch === 0 ? elapsedMs : undefined,
    }
  })
  // 补查时才收到仅汇总偏好，也要移除前序条件和范围说明里的机构明细。
  const toolCalls = summaryOnly && !previousSummaryOnly
    ? calls.map(call => call.summary?.conditions || call.summary?.scopeNotes
      ? { ...call, summary: { ...call.summary, conditions: undefined, scopeNotes: undefined } } : call)
    : [...calls]
  if (index >= 0) toolCalls.splice(index, 1, ...steps)
  else toolCalls.push(...steps)
  return { toolCalls, details }
}
