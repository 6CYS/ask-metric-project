import type { DiagnosticRound } from "@/types/inquiryDiagnostics"
import { logStatusText } from "./queryLogPresentation"
import type { LogStatus } from "@/types/queryLogs"
export const diagnosticExecutionAnomaly = (record: DiagnosticRound) => record.execution_anomaly ?? record.has_anomaly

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
