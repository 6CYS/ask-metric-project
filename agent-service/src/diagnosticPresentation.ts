import type { DiagnosticEvent, InquiryDiagnostic } from "./inquiryDiagnostics.js";

const reasons: Record<string, string> = {
  QUERY_DATE_RANGE_TOO_WIDE: "查询日期跨度超过执行上限",
  QUERY_PLAN_CONSTRAINT: "查询计划未通过约束校验",
  QUERY_PLAN_INVALID: "查询计划未通过校验，旧记录未保存具体约束",
  MODEL_FIRST_RESPONSE_TIMEOUT: "模型在阈值内未产生有效输出",
  MODEL_STREAM_IDLE_EXCEEDED: "模型有效输出中途停顿超时",
  BACKEND_TIMEOUT: "后端请求超过等待时间",
  TOOL_SCHEMA_VALIDATION: "工具参数结构未通过校验",
  INQUIRY_FORBIDDEN: "当前账号无权查询本轮所需的数据",
};

export function diagnosticLabel(record: InquiryDiagnostic): string {
  if (record.capture_status === "checkpoint") return "执行未结束";
  if (record.delivery_result?.status === "no_answer") return "未形成有效回答";
  if (["failed", "unknown"].includes(record.outcome)) return "执行失败";
  if (record.outcome === "aborted") return "已取消";
  if (record.delivery_result?.status === "no_data") return "已说明无可用数据";
  if (record.delivery_result?.status === "partial") return "已生成部分结果";
  if (record.delivery_status === "partial") return "交付情况待核实";
  return record.has_anomaly ? "异常后完成" : "已完成";
}

export function importantDiagnosticEvents(events: readonly DiagnosticEvent[]): DiagnosticEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    const type = event.event_type;
    if (type.startsWith("model.") && ["failed", "warning"].includes(event.outcome)) {
      if (
        type !== "model.stream.end" &&
        events.some(
          (item) =>
            item.event_type === "model.stream.end" &&
            item.fields.model_call_id === event.fields.model_call_id &&
            item.outcome === "failed",
        )
      )
        return false;
      const key = `model:${event.fields.model_call_id ?? event.event_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }
    return [
      "request.start",
      "request.resume",
      "query.task.failed",
      "tool.finished",
      "tool.exception",
      "tool.blocked",
      "tool.schema_failed",
      "retry.start",
      "delivery.result",
      "run.end",
    ].includes(type);
  });
}

export function diagnosticAssessment(record: InquiryDiagnostic) {
  const issues: Array<{
    stage: string;
    code: string;
    explanation: string;
    evidence: string;
    event_id: string;
    count: number;
    tool_call_id: string | null;
    model_call_id: string | null;
  }> = [];
  const seen = new Set<string>();
  for (const event of importantDiagnosticEvents(record.events)) {
    if (!["failed", "warning"].includes(event.outcome) || event.event_type === "retry.start")
      continue;
    const f = event.fields;
    const code = String(f.reason_code ?? f.error_code ?? event.event_type);
    const key = `${event.event_type}:${code}`;
    const existing = issues.find(
      (issue) => issue.stage === event.event_type && issue.code === code,
    );
    if (existing) {
      existing.count++;
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const evidence: string[] = [];
    if (typeof f.actual_days === "number" && typeof f.max_days === "number")
      evidence.push(`实际跨度 ${f.actual_days} 天，上限 ${f.max_days} 天`);
    if (typeof f.frames === "string" && f.frames) evidence.push(`代码位置 ${f.frames}`);
    const call = f.model_call_id;
    if (call) {
      const number =
        record.events
          .filter((e) => e.event_type === "model.call.start")
          .findIndex((e) => e.fields.model_call_id === call) + 1;
      if (number > 0) evidence.push(`模型调用 #${number}`);
      const transport = record.events.find(
        (e) => e.event_type === "model.transport" && e.fields.model_call_id === call,
      );
      if (typeof transport?.fields.status === "number")
        evidence.push(`HTTP ${transport.fields.status}`);
      else if (transport) evidence.push("截至中止尚未收到 HTTP 响应头");
      if (typeof transport?.fields.body_sent_ms === "number")
        evidence.push(`请求体已发送（${transport.fields.body_sent_ms} ms）`);
      if (transport?.fields.error_code && transport.fields.error_code !== "AbortError")
        evidence.push(`传输错误 ${transport.fields.error_code}`);
      if (typeof f.first_response_timeout_ms === "number")
        evidence.push(`首次有效输出阈值 ${f.first_response_timeout_ms} ms`);
      if (typeof f.stream_idle_timeout_ms === "number" && code === "MODEL_STREAM_IDLE_EXCEEDED")
        evidence.push(`输出停顿阈值 ${f.stream_idle_timeout_ms} ms`);
      if (f.timeout_source === "agent_progress_watchdog")
        evidence.push("由 Agent 进度计时器终止调用");
      if (typeof f.effective_events === "number")
        evidence.push(`收到有效输出 ${f.effective_events} 次`);
    }
    const explanation =
      reasons[code] ??
      (event.event_type === "delivery.result"
        ? f.delivery_result === "no_answer"
          ? "本轮未生成可核验的业务结果"
          : "已生成部分结果，仍有缺口"
        : "执行异常，具体证据见关联事件");
    issues.push({
      stage: event.event_type,
      code,
      explanation,
      evidence: evidence.join("，"),
      event_id: event.event_id,
      count: 1,
      tool_call_id: typeof f.tool_call_id === "string" ? f.tool_call_id : null,
      model_call_id: typeof call === "string" ? call : null,
    });
  }
  return {
    label: diagnosticLabel(record),
    delivery: record.delivery_result
      ? (record.delivery_result.status === "no_answer"
          ? "本轮未形成有效业务结果。"
          : record.delivery_result.status === "no_data"
            ? "查询已完成，服务端已生成无可用数据的说明。"
            : record.delivery_result.row_count === 0
              ? "服务端已生成回答说明。"
              : `服务端已生成包含 ${record.delivery_result.row_count} 条数据的结果。`) +
        `失败查询 ${record.delivery_result.failed_queries} 次，未完成项 ${record.delivery_result.unfinished_queries} 项。页面接收与历史访问需分别核实。`
      : "旧记录未保存有效回答与交付数量，无法仅凭运行结束状态确认已回答。",
    issues: issues.slice(0, 8),
    limitation:
      "应用可确认调用阶段和观测结果。模型服务内部排队、计算或网关故障，需要结合上游请求编号或同时间段网关日志核实。",
  };
}
