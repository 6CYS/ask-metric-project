import { describe, it, expect } from "vitest"
import { diagnosticIssues } from "../src/lib/diagnosticIssues"
import { diagnosticReason } from "../src/lib/diagnosticReasons"
import type { DiagnosticDetail, DiagnosticEvent } from "../src/types/inquiryDiagnostics"

let seq = 0
const event = (
  event_type: string,
  fields: DiagnosticEvent["fields"] = {},
  outcome: DiagnosticEvent["outcome"] = "failed",
): DiagnosticEvent => ({
  event_type,
  event_seq: ++seq,
  event_id: "e" + seq,
  execution_segment_id: "one",
  fields,
  outcome,
  occurred_at: seq,
  node_id: "node",
})
const detail = (events: DiagnosticEvent[], options: Partial<DiagnosticDetail> = {}) =>
  ({
    outcome: "completed",
    capture_status: "finalized",
    events,
    capture_warnings: [],
    truncated: false,
    dropped_event_count: 0,
    ...options,
  }) as DiagnosticDetail
const backend = (code: string, values: DiagnosticEvent["fields"] = {}) =>
  event("backend.failed", {
    route: "/api/v1/analysis/catalog",
    method: "GET",
    http_status: 500,
    error_code: code,
    ...values,
  })
const start = (tool: string, id: string) =>
  event("tool.executed", { tool, tool_call_id: id }, "info")
const finish = (tool: string, id: string, code: string) =>
  event("tool.finished", { tool, tool_call_id: id, error_code: code })
const catalogOops = () => backend("INTERNAL_SERVER_ERROR")
describe("运行诊断的异常摘要", () => {
  it("按任务合并条件和失败回执，用具体原因说明取数失败", () => {
    const refs = { task_id: "task", tool_call_id: "call" }
    const groups = diagnosticIssues(
      detail([
        event("query.conditions", { ...refs, result_status: "failed" }, "warning"),
        event("query.task.failed", {
          ...refs,
          error_code: "QUERY_EXECUTION_FAILED",
          reason_code: "QUERY_SOURCE_TIMEOUT",
        }),
      ]),
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]?.reason).toBe("访问数据源超时")
    expect(groups[0]?.events).toHaveLength(2)
  })
  it("旧事件合并五次失败与工具回执，保留九个证据，不从 HTTP 500 推断缺失配置", () => {
    const code = "ANALYSIS_CALCULATION_UNIT_UNCONFIRMED"
    const events = [
      start("metric_search", "search"),
      ...Array.from({ length: 5 }, catalogOops),
      finish("metric_search", "search", "ANALYSIS_CATALOG_UNAVAILABLE"),
      start("analysis_calculate", "calculation"),
      backend(code, { route: "/api/v1/analysis/calculations", http_status: 422 }),
      finish("analysis_calculate", "calculation", code),
      event("tool.schema_failed", {
        tool: "metric_query",
        fields: "target_change.mode,target_change.mode",
        error_code: "TOOL_SCHEMA_VALIDATION",
      }),
      event(
        "tool.finished",
        { tool: "metric_query", execution_outcome: "returned", result_status: "succeeded" },
        "info",
      ),
    ]
    const groups = diagnosticIssues(detail(events))
    expect(groups.map((g) => g.events.length)).toEqual([6, 2, 1])
    expect(groups[0]).toMatchObject({
      stage: "指标检索",
      attempts: 5,
      reason: "后端内部错误",
      recovery: { label: "恢复待核实" },
    })
    expect(groups[1]?.reason).toContain("百分比")
    expect(groups[2]?.recovery.label).toBe("后续同类调用成功")
    expect(groups[2]?.reason).toContain("查询目标")
    expect(groups.flatMap((g) => g.events)).toEqual(events.filter((e) => e.outcome === "failed"))
  })
  it("并发工具、不同错误和不同执行段不合并；旧记录缺失时不推定归属", () => {
    const first = backend("SEMANTIC_CONFIG_MISSING", { tool_call_id: "a" })
    const groups = diagnosticIssues(
      detail([
        first,
        backend("SEMANTIC_CONFIG_MISSING", { tool_call_id: "b" }),
        backend("SEMANTIC_CONFIG_INVALID", { tool_call_id: "a" }),
        { ...first, execution_segment_id: "second", event_id: "other" },
      ]),
    )
    expect(groups).toHaveLength(4)
    expect(groups[0]?.reason).toBe("指标语义配置文件不存在")
    expect(
      diagnosticIssues(
        detail([
          start("metric_search", "a"),
          start("metric_search", "b"),
          catalogOops(),
          catalogOops(),
        ]),
      ),
    ).toHaveLength(2)
    expect(
      diagnosticIssues(
        detail([start("metric_search", "a"), catalogOops(), catalogOops()], { truncated: true }),
      ),
    ).toHaveLength(2)
  })
  it("模型重试必须是同一段同一步骤，不能推断工具已恢复", () => {
    const startModel = event("model.call.start", { model_call_id: "m", step: 3 }, "info")
    const failure = event("model.stream.end", {
      model_call_id: "m",
      error_code: "MODEL_STREAM_IDLE_EXCEEDED",
    })
    const recovered = event("retry.end", { step: 3 }, "success")
    const tool = event("tool.finished", { model_call_id: "m", result_status: "ARGUMENT_ERROR" })
    const groups = diagnosticIssues(detail([startModel, failure, tool, recovered]))
    expect(groups[0]?.recovery.label).toBe("已恢复")
    expect(groups[1]?.recovery.label).toBe("恢复待核实")
    expect(groups[1]?.reason).toBe("工具参数不符合要求")
    for (const retry of [
      { ...recovered, execution_segment_id: "resumed" },
      event("retry.end", { step: 4 }, "success"),
    ]) {
      expect(diagnosticIssues(detail([startModel, failure, retry]))[0]?.recovery.label).not.toBe(
        "已恢复",
      )
    }
    expect(diagnosticIssues(detail([failure, recovered]))[0]?.recovery.label).not.toBe("已恢复")
  })
  it("只按实际证据区分部分影响、终态失败和正常缺数", () => {
    const partial = event("delivery.result", { delivery_result: "partial", failed_queries: 1 })
    expect(diagnosticIssues(detail([partial]))[0]?.recovery.label).toBe("部分影响")
    const missing = event(
      "delivery.result",
      { delivery_result: "partial", failed_queries: 0, unfinished_queries: 0 },
      "warning",
    )
    expect(diagnosticIssues(detail([missing]))).toHaveLength(0)
    expect(
      diagnosticIssues(detail([event("run.end")], { outcome: "failed" }))[0]?.recovery.label,
    ).toBe("未恢复")
  })
  it("优先使用具体约束，未知代码和异常文本不进入中文摘要", () => {
    expect(
      diagnosticReason(
        backend("QUERY_PLAN_INVALID", {
          reason_code: "QUERY_DATE_RANGE_TOO_WIDE",
          actual_days: 91,
          max_days: 30,
        }),
      ),
    ).toBe("查询跨度 91 天，超过 30 天上限")
    expect(diagnosticReason(backend("UNKNOWN", { message: "private" }))).toBe(
      "后端调用失败，具体原因待核查",
    )
    expect(diagnosticReason(backend("MODEL_QUOTA_EXCEEDED"))).toContain("额度")
    expect(diagnosticReason(backend("INQUIRY_FORBIDDEN"))).toContain("无权")
  })
})
