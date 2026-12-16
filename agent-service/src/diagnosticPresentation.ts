import type { DiagnosticEvent, InquiryDiagnostic } from "./inquiryDiagnostics.js";
import { diagnosticExecutionStatus, executionDisplayLabel } from "./executionPresentation.js";

const reasons: Record<string, string> = {
  QUERY_DATE_RANGE_TOO_WIDE: "查询日期跨度超过执行上限",
  QUERY_PLAN_CONSTRAINT: "查询计划未通过约束校验",
  QUERY_SOURCE_POOL_TIMEOUT: "等待数据源连接超时",
  QUERY_SOURCE_DISCONNECTED: "数据源连接已失效",
  QUERY_SOURCE_TIMEOUT: "访问数据源超时",
  QUERY_SOURCE_CONNECTION_FAILED: "与数据源的连接失败",
  QUERY_STATEMENT_REJECTED: "数据库未能执行查询语句",
  QUERY_SOURCE_FAILED: "数据源取数失败",
  QUERY_RESULT_PUBLICATION_FAILED: "查询结果处理或保存失败",
  QUERY_PLAN_INVALID: "查询计划未通过校验，旧记录未保存具体约束",
  MODEL_FIRST_RESPONSE_TIMEOUT: "模型在阈值内未产生有效输出",
  MODEL_STREAM_IDLE_EXCEEDED: "模型有效输出中途停顿超时",
  BACKEND_TIMEOUT: "后端请求超过等待时间",
  BACKEND_CONNECTION_FAILED: "无法连接后端服务",
  BACKEND_RESPONSE_INVALID: "后端响应格式不正确",
  SEMANTIC_CONFIG_MISSING: "指标语义配置文件不存在",
  SEMANTIC_CONFIG_UNREADABLE: "指标语义配置文件无法读取",
  SEMANTIC_CONFIG_INVALID: "指标语义配置格式不正确",
  PROMPT_CONFIG_MISSING: "提示词配置文件不存在",
  PROMPT_CONFIG_UNREADABLE: "提示词配置文件无法读取",
  PROMPT_CONFIG_INVALID: "提示词配置格式不正确",
  INTERNAL_SERVER_ERROR: "后端内部错误，具体原因需核对服务日志",
  ANALYSIS_CATALOG_UNAVAILABLE: "指标检索服务不可用",
  ANALYSIS_CALCULATION_UNIT_UNCONFIRMED: "指标单位或百分比口径未确认，无法计算",
  ARGUMENT_ERROR: "工具参数不符合要求",
  TOOL_SCHEMA_VALIDATION: "工具参数结构未通过校验",
  INQUIRY_FORBIDDEN: "当前账号无权查询本轮所需的数据",
};

export function diagnosticLabel(record: InquiryDiagnostic): string {
  return executionDisplayLabel[diagnosticExecutionStatus(record)];
}

function dataCompletenessOnly(event: DiagnosticEvent) {
  const f = event.fields;
  return event.event_type === "delivery.result" && f.delivery_result === "partial"
    && f.failed_queries === 0 && f.unfinished_queries === 0 && f.truncated !== true
    && !f.error_code && !f.incomplete_reason && !["failed","partial","not_executed"].includes(String(f.query_execution_status));
}

/** 旧详细记录仅因部分结果标记为异常时修正展示，原事件和标记继续导出。采集有缺口时不推断。 */
export function diagnosticExecutionAnomaly(record: InquiryDiagnostic): boolean {
  if (!record.has_anomaly) return false;
  const flagged = record.events.filter(e=>["failed","warning"].includes(e.outcome));
  if (record.capture_status === "finalized" && record.capture_level === "detailed"
      && !record.truncated && record.dropped_event_count === 0 && !record.capture_warnings.length
      && !record.error_code && diagnosticExecutionStatus(record) === "success"
      && flagged.length && flagged.every(dataCompletenessOnly)) return false;
  return true;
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
      "backend.failed",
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
    task_id: string | null;
  }> = [];
  const seen = new Map<string, (typeof issues)[number]>();
  for (const event of importantDiagnosticEvents(record.events)) {
    if (!["failed", "warning"].includes(event.outcome) || event.event_type === "retry.start" || dataCompletenessOnly(event))
      continue;
    const f = event.fields;
    const code = String(f.reason_code ?? f.error_code ??
      (f.result_status === "ARGUMENT_ERROR" ? f.result_status : event.event_type));
    const key = JSON.stringify([event.event_type, code, f.model_call_id, f.tool_call_id, f.task_id,
      f.route, f.method, f.http_status, event.execution_segment_id]);
    const existing = seen.get(key);
    if (existing) {
      existing.count++;
      continue;
    }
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
      const start = record.events.find(e=>e.event_type==="model.call.start"&&e.fields.model_call_id===call);
      if (typeof start?.fields.model_request_number === "number") evidence.push(`本轮模型请求序号 ${start.fields.model_request_number}`);
      else if(number>0)evidence.push(`本段已采集模型请求序号 ${number}`);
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
      (Object.hasOwn(reasons, code) ? reasons[code] : undefined) ??
      (event.event_type === "delivery.result"
        ? f.delivery_result === "no_answer"
          ? "本轮未生成可核验的业务结果"
          : "已生成部分结果，仍有缺口"
        : "执行异常，具体证据见关联事件");
    const issue = {
      stage: event.event_type,
      code,
      explanation,
      evidence: evidence.join("，"),
      event_id: event.event_id,
      count: 1,
      tool_call_id: typeof f.tool_call_id === "string" ? f.tool_call_id : null,
      model_call_id: typeof call === "string" ? call : null,
      task_id: typeof f.task_id === "string" ? f.task_id : null,
    };
    issues.push(issue);
    seen.set(key, issue);
  }
  return {
    execution_status: diagnosticExecutionStatus(record),
    label: diagnosticLabel(record),
    delivery_label: record.delivery_result ? {
      complete: "已生成结果", partial: "部分结果", no_answer: "未形成有效回答", no_data: "无可用数据",
    }[record.delivery_result.status] : "交付情况未记录",
    delivery: record.delivery_result
      ? (record.delivery_result.status === "no_answer"
          ? "本轮未形成有效业务结果。"
          : record.delivery_result.status === "no_data"
            ? "查询已完成，服务端已生成无可用数据的说明。"
            : record.delivery_result.status === "partial"
              ? `服务端已生成已核实的部分结果（${record.delivery_result.row_count} 条数据），结果覆盖范围与限制见详情。`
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
