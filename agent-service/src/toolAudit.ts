import { createHash } from "node:crypto";
import type { AgentHarnessTool } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "./requestContext.js";
import {errorFields, technicalCode, type DiagnosticFields} from "./inquiryDiagnostics.js";
import {businessEvidences} from "./answerEvidence.js";

const object = (input: unknown): Record<string, unknown> =>
  input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};

/** 逐任务记录失败，HTTP 200 和外层 succeeded 都不能掩盖内部查询失败。 */
export function recordToolResult(request: AskMetricRequestContext, tool: string, toolCallId: string, details: unknown) {
  const root = object(details);
  let rows = 0, failed = 0, unfinished = 0;
  const tasks = new Set<string>();
  for (const evidence of businessEvidences(details)) {
    const source = object(evidence);
    rows += typeof source.row_count === "number" ? source.row_count : 0;
    unfinished += Array.isArray(source.inquiry_issues) ? source.inquiry_issues.length : 0;
    for (const item of Array.isArray(source.tasks) ? source.tasks : []) {
      const task = object(item), id = task.task_id;
      if (typeof id !== "string" || tasks.has(id)) continue;
      tasks.add(id);
      if (task.status !== "failed" && task.status !== "unsupported") continue;
      failed++;
      const debug = object(task.diagnostic), query = object(task.request), time = object(query.time);
      const fields: DiagnosticFields = {tool, tool_call_id: toolCallId, task_id: id,
        error_code: technicalCode(task.error_code), reason_code: technicalCode(debug.reason_code),
        failure_stage: typeof debug.stage === "string" ? debug.stage : "query",
        error_reference: typeof debug.error_reference === "string" ? debug.error_reference : null,
        selection: typeof query.selection === "string" ? query.selection : null,
        date_preset: typeof time.preset === "string" ? time.preset : null,
        metric_count: Array.isArray(query.metric_codes) ? query.metric_codes.length : 0,
        org_count: Array.isArray(query.org_codes) ? query.org_codes.length : 0};
      for (const key of ["actual_days", "max_days", "retryable"])
        if (typeof debug[key] === "number" || typeof debug[key] === "boolean") fields[key] = debug[key];
      if (typeof debug.frames === "string" && /^[A-Za-z0-9_.: |/-]+$/u.test(debug.frames)) fields.frames = debug.frames;
      request.diagnostics?.record("query.task.failed", fields, "failed", true);
    }
  }
  const runtimeDelivery = root.kind === "runtime_delivery" && root.version === 1 && root.status === "delivered"
    && ["result", "explanation", "incomplete"].includes(String(root.outcome));
  const delivery = runtimeDelivery || ["business_report", "business_overview"].includes(String(root.kind)) && root.status === "succeeded";
  if (delivery) {
    const state = runtimeDelivery ? root.outcome === "incomplete" ? "no_answer" : "complete"
      : rows === 0 && (failed > 0 || unfinished > 0) ? "no_answer"
        : rows === 0 ? "no_data" : root.partial_analysis === true ? "partial" : "complete";
    request.diagnostics?.record("delivery.result", {tool, tool_call_id: toolCallId, row_count: rows,
      failed_queries: failed, unfinished_queries: unfinished, delivery_result: state,
      error_code: technicalCode(root.error_code)},
      ["partial", "no_answer"].includes(state) ? "warning" : "success");
  }
  return {rows, failed, unfinished};
}

/** 日志只保留控制字段、数量和指纹；完整参数仍由受归属保护的 pi 原生记录保存。 */
export function summarizeToolArguments(args: unknown): Record<string, unknown> {
  const value = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  const summary: Record<string, unknown> = {
    arguments_sha256: createHash("sha256").update(JSON.stringify(args) ?? "null").digest("hex"),
  };
  const enums: Record<string, string[]> = {
    action: ["new", "clarify", "followup", "clarify_context", "search", "overview"], kind: ["task", "result", "list", "entry"],
    dimension: ["metrics", "dates"], selection: ["exact", "latest_in_range", "all_in_range"],
    name: ["metric-query", "data-coverage", "result-calculation", "analysis-boundary"],
  };
  for (const [key, allowed] of Object.entries(enums)) {
    if (typeof value[key] === "string" && allowed.includes(value[key])) summary[key] = value[key];
  }
  for (const key of ["org_codes", "metric_codes", "expressions", "queries"]) {
    if (Array.isArray(value[key])) summary[`${key}_count`] = value[key].length;
  }
  for (const key of ["source", "target"]) {
    if (value[key] !== undefined) summary[`${key}_sha256`] = createHash("sha256").update(JSON.stringify(value[key])).digest("hex");
  }
  return summary;
}

export function auditToolCall(request: AskMetricRequestContext, toolCallId: string, tool: string,
  stage: "proposed" | "admitted" | "blocked" | "executed" | "finished", args: unknown,
  timing?: {duration_ms: number; execution_outcome: "returned" | "threw" | "aborted";
    result_status?: string; error_code?: string; refs?: DiagnosticFields}): void {
  const failed = stage === "blocked" || timing?.execution_outcome === "threw" || ["failed","error","ARGUMENT_ERROR"].includes(timing?.result_status??"");
  const summary = summarizeToolArguments(args);
  request.diagnostics?.record(`tool.${stage}`, {tool_call_id:toolCallId,tool,...(summary as DiagnosticFields),duration_ms:timing?.duration_ms??null,execution_outcome:timing?.execution_outcome??null,result_status:timing?.result_status??null,error_code:timing?.error_code??null,...timing?.refs},failed?"failed":"info",failed&&stage==="finished");
  const {refs, ...publicTiming} = timing ?? {};
  void refs;
  console.info(JSON.stringify({event: "agent_tool_call", request_id: request.requestId,
    session_id: request.sessionId, operation_id: request.operationId, tool_call_id: toolCallId,
    tool, stage, ...summary, ...publicTiming}));
}

/** execute 是 Hook 及原生 schema 校验之后的实际执行边界，不把放行等同执行。 */
export function withToolExecutionAudit(tool: AgentHarnessTool<AskMetricRequestContext>): AgentHarnessTool<AskMetricRequestContext> {
  return {...tool, execute: async (...args) => {
    auditToolCall(args[3], args[0], tool.name, "executed", args[1]);
    const started = performance.now();
    let outcome: "returned" | "threw" = "returned";
    let diagnostic: {result_status?: string; error_code?: string; refs?: DiagnosticFields} = {};
    try {
      const result = await tool.execute(...args);
      const counts = recordToolResult(args[3], tool.name, args[0], result.details);
      const details = result.details as {status?: unknown; code?: unknown; error_code?: unknown; partial_analysis?: unknown} | undefined;
      const status = details?.status, code = details?.error_code ?? details?.code;
      const refs: DiagnosticFields = {};
      if (details && typeof details === "object") for (const name of ["run_ref","task_id","result_id","validation_stage","kind"]) {
        const item = (details as Record<string,unknown>)[name];
        if (typeof item === "string" && /^[A-Za-z0-9_:.-]{1,160}$/u.test(item)) refs[name]=item;
      }
      Object.assign(refs, {row_count: counts.rows, failed_queries: counts.failed, unfinished_queries: counts.unfinished});
      // 删除会话后仍能区分执行错误与参数拒绝；不保留正文、业务条件或异常消息。
      diagnostic = {
        ...(typeof status === "string" && ["succeeded", "partial", "failed", "error", "ARGUMENT_ERROR"].includes(status)
          ? {result_status: status} : {}),
        ...(typeof code === "string" && /^(?:INQUIRY|ANALYSIS|AUTH|QUERY|MODEL|BACKEND)_[A-Z0-9_]{1,72}$/u.test(code)
          ? {error_code: code} : {}), refs,
      };
      return result;
    } catch (error) {
      outcome = "threw";
      args[3].diagnostics?.record("tool.exception",{tool_call_id:args[0],tool:tool.name,...errorFields(error)},"failed",true);
      throw error;
    } finally {
      // returned 只表示工具返回，业务失败仍以正式回执为准；不记录异常正文或结果。
      auditToolCall(args[3], args[0], tool.name, "finished", args[1], {
        duration_ms: Math.round(performance.now() - started),
        execution_outcome: args[5].abortSignal?.aborted ? "aborted" : outcome,
        ...diagnostic,
      });
    }
  }};
}
