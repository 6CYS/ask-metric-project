import type { DiagnosticDetail, DiagnosticEvent } from "@/types/inquiryDiagnostics"
import {
  diagnosticCode,
  diagnosticReason,
  diagnosticStage,
  diagnosticAdvice,
} from "./diagnosticReasons"

export const isDiagnosticFailure = (event: DiagnosticEvent) =>
  event.outcome === "failed" || event.outcome === "warning"

type Group = { first: DiagnosticEvent; events: DiagnosticEvent[]; call: string }

// 旧版后端事件没有工具编号。只在同一执行段内有唯一匹配的执行中工具时建立关联。
function legacyCall(event: DiagnosticEvent, active: Map<string, DiagnosticEvent>) {
  if (active.size !== 1) return
  const start = [...active.values()][0]
  if (!start || start.execution_segment_id !== event.execution_segment_id) return
  const route = event.fields.route
  if (
    (route === "/api/v1/analysis/catalog" && start.fields.tool === "metric_search") ||
    (route === "/api/v1/analysis/calculations" && start.fields.tool === "analysis_calculate")
  )
    return start.fields.tool_call_id
}

function belongsToFailure(group: Group, event: DiagnosticEvent) {
  if (group.first.event_type !== "backend.failed") return false
  const code = diagnosticCode(event)
  return (
    (code !== "" && diagnosticCode(group.first) === code) ||
    (code === "ANALYSIS_CATALOG_UNAVAILABLE" &&
      group.first.fields.route === "/api/v1/analysis/catalog")
  )
}

function groupFailures(record: DiagnosticDetail) {
  const active = new Map<string, DiagnosticEvent>()
  const groups = new Map<string, Group>()
  for (const event of record.events) {
    const { event_type: type, fields: f, execution_segment_id: segment } = event
    const id = typeof f.tool_call_id === "string" ? f.tool_call_id : ""
    if (id && type === "tool.executed") active.set(id, event)
    if (id && type === "tool.finished") active.delete(id)
    if (!isDiagnosticFailure(event) || type === "retry.start" || type === "retry.scheduled")
      continue
    if (
      type === "delivery.result" &&
      !diagnosticCode(event) &&
      !f.incomplete_reason &&
      f.delivery_result === "partial" &&
      f.failed_queries === 0 &&
      f.unfinished_queries === 0 &&
      f.truncated !== true &&
      !["failed", "partial", "not_executed"].includes(String(f.query_execution_status))
    )
      continue
    const call =
      id ||
      (type === "backend.failed" && !record.truncated && !record.dropped_event_count
        ? String(legacyCall(event, active) ?? "")
        : "")
    // 工具的汇总回执作为同一次失败的证据，不能算成额外的接口调用。
    if (call && (type === "tool.finished" || type === "tool.exception")) {
      const related = [...groups.values()].filter(
        (group) =>
          group.call === call &&
          group.first.execution_segment_id === segment &&
          belongsToFailure(group, event),
      )
      if (related.length === 1) {
        related[0]!.events.push(event)
        continue
      }
    }
    let key = event.event_id
    if (type === "query.conditions" || type === "query.task.failed") {
      if (f.task_id) key = JSON.stringify([segment, "task", call, f.task_id])
    }
    if (type === "backend.failed" && call && f.route)
      key = JSON.stringify([segment, call, f.method, f.route, f.http_status, diagnosticCode(event)])
    if (type.startsWith("model.") && f.model_call_id)
      key = JSON.stringify([segment, "model", f.model_call_id])
    const existing = groups.get(key)
    if (!existing) groups.set(key, { first: event, events: [event], call })
    else {
      existing.events.push(event)
      if (type === "query.task.failed" || (type === "model.stream.end" && diagnosticCode(event)))
        existing.first = event
    }
  }
  return [...groups.values()]
}

function recovery(record: DiagnosticDetail, group: Group) {
  const event = group.first
  const segment = record.events.filter(
    (item) => item.execution_segment_id === event.execution_segment_id,
  )
  const index = segment.indexOf(event)
  const later = segment.slice(index + 1)
  // 只认同一执行段、同一模型步骤的明确重试回执。后续任意工具成功不代表此次已恢复。
  if (event.event_type.startsWith("model.") && event.fields.model_call_id) {
    const step = segment
      .slice(0, index)
      .find(
        (e) =>
          e.event_type === "model.call.start" &&
          e.fields.model_call_id === event.fields.model_call_id,
      )?.fields.step
    if (typeof step === "number") {
      const retry = later.find(
        (e) => e.event_type === "retry.end" && e.fields.step === step && e.outcome === "success",
      )
      if (retry) return { label: "已恢复", tone: "ok", evidence: retry }
    }
  }
  if (event.event_type === "tool.schema_failed" && event.fields.tool) {
    const next = later.find(
      (e) =>
        e.event_type === "tool.finished" &&
        e.fields.tool === event.fields.tool &&
        e.fields.result_status === "succeeded" &&
        e.fields.execution_outcome === "returned" &&
        !isDiagnosticFailure(e) &&
        !e.fields.failed_queries &&
        !e.fields.unfinished_queries,
    )
    if (next) return { label: "后续同类调用成功", tone: "info", evidence: next }
  }
  if (
    group.events.some(
      (e) => e.fields.result_status === "partial" || e.fields.delivery_result === "partial",
    )
  )
    return { label: "部分影响", tone: "warning" }
  if (
    record.capture_status === "finalized" &&
    record.outcome === "failed" &&
    (event.event_type === "run.end" ||
      (record.outcome_error_code && record.outcome_error_code === diagnosticCode(event)))
  )
    return { label: "未恢复", tone: "failed" }
  return { label: "恢复待核实", tone: "warning" }
}

export function diagnosticIssues(record: DiagnosticDetail) {
  return groupFailures(record).map((group) => {
    const event = group.first
    const backend = group.events.filter((item) => item.event_type === "backend.failed")
    return {
      event,
      events: group.events,
      stage: diagnosticStage(event),
      reason: diagnosticReason(event),
      impact: group.events.some((e) => diagnosticCode(e) === "ANALYSIS_CATALOG_UNAVAILABLE")
        ? "本次检索未能核实相关指标"
        : diagnosticCode(event) === "ANALYSIS_CALCULATION_UNIT_UNCONFIRMED"
          ? "本次计算未生成可用结果"
          : "",
      advice: diagnosticAdvice(event),
      attempts: backend.length,
      recovery: recovery(record, group),
    }
  })
}
