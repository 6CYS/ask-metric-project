import type { DiagnosticEvent, DiagnosticRound } from "@/types/inquiryDiagnostics"
import { logStatusText } from "./queryLogPresentation"
import type { LogStatus } from "@/types/queryLogs"
export const diagnosticExecutionAnomaly = (record: DiagnosticRound) =>
  record.execution_anomaly ?? record.has_anomaly

/** 兼容旧接口：只认明确执行终态，不使用正文、缺口、旧 assessment.label 推断成功或失败。 */
export function diagnosticStatus(record: DiagnosticRound): LogStatus {
  if (record.capture_status === "finalized") {
    if (["completed", "succeeded", "success"].includes(record.outcome)) return "success"
    if (["failed", "declined"].includes(record.outcome)) return "failed"
    if (["aborted", "cancelled"].includes(record.outcome)) return "cancelled"
  } else if (record.capture_status === "checkpoint") {
    if (record.outcome === "running") return "running"
    if (record.outcome === "waiting") return "waiting_user"
  }
  return "unknown"
}
export const diagnosticStatusLabel = (record: DiagnosticRound) =>
  logStatusText[diagnosticStatus(record)]
export const diagnosticStatusTone = (record: DiagnosticRound) => {
  const state = diagnosticStatus(record)
  return state === "success" ? "ok" : state === "failed" ? "failed" : "info"
}
export const diagnosticDeliveryLabel = (record: DiagnosticRound) =>
  record.delivery_result
    ? {
        complete: "已生成结果",
        partial: "部分结果",
        no_answer: "未形成有效回答",
        no_data: "无可用数据",
      }[record.delivery_result.status]
    : "交付情况未记录"

type MethodTrace = Pick<DiagnosticRound, "truncated" | "dropped_event_count" | "capture_status"> & {
  context_trace?: import("../types/inquiryDiagnostics").DiagnosticDetail["context_trace"]
  capture_warnings: readonly string[]
  events: readonly Pick<DiagnosticEvent, "event_type" | "outcome" | "fields">[]
}

/** 诊断摘要可能先丢失目录事件。成功读取和自动提供分别统计，不据此推断结论正确。 */
export function diagnosticMethodUsage(trace: MethodTrace) {
  const compact = trace.context_trace
  if (typeof compact?.catalog === "string" && typeof compact.attached === "string") {
    const incomplete = compact.incomplete === true || trace.capture_status !== "finalized" ||
      trace.capture_warnings.includes("RECOVERY_GAP_POSSIBLE")
    const list = (value: unknown, empty: string) =>
      typeof value === "string" && value ? value.split(",").join("、") : incomplete ? "未记录" : empty
    return {
      catalog: list(compact.catalog, "无可用方法"),
      attached: list(compact.attached, "未自动提供"),
      read: list(compact.name, "未成功读取"),
      incomplete,
    }
  }
  const contexts = trace.events.filter((event) => event.event_type === "skill.context")
  const reads = trace.events.filter(
    (event) => event.event_type === "skill.read" && event.outcome === "success",
  )
  const incomplete =
    !contexts.length ||
    trace.capture_status !== "finalized" ||
    trace.truncated ||
    trace.dropped_event_count > 0 ||
    trace.capture_warnings.length > 0 ||
    contexts.some(
      ({ fields }) =>
        typeof fields.catalog !== "string" ||
        typeof fields.attached !== "string" ||
        fields.catalog_truncated === true ||
        fields.attached_truncated === true,
    ) ||
    reads.some(({ fields }) => typeof fields.name !== "string" || fields.name_truncated === true)

  function names(events: MethodTrace["events"], key: string, empty: string) {
    const values = events.flatMap(({ fields }) => {
      const raw = fields[key]
      if (typeof raw !== "string") return []
      const parts = raw.split(",")
      if (fields[key + "_truncated"] === true) parts.pop()
      return parts.filter(Boolean)
    })
    return [...new Set(values)].join("、") || (incomplete ? "未记录" : empty)
  }
  return {
    catalog: names(contexts, "catalog", "无可用方法"),
    attached: names(contexts, "attached", "未自动提供"),
    read: names(reads, "name", "未成功读取"),
    incomplete,
  }
}
