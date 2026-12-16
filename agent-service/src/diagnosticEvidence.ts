import type { InquiryDiagnostic, DiagnosticEvent } from "./inquiryDiagnostics.js";
import { diagnosticAssessment } from "./diagnosticPresentation.js";
import type { LogSession, LogRound } from "./queryLogs.js";

/** 显式凭据格式脱敏；不把原始请求头、模型输入、隐藏思考及业务结果行复制到诊断。 */
export function diagnosticTextSafe(text: string): string {
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu,
      "[私钥已移除]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [已脱敏]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gu,
      "[令牌已脱敏]",
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/giu, "$1[凭据已脱敏]@")
    .replace(
      /(["']?(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret|密码|令牌)["']?\s*[=:：]\s*["']?)[^\s,;，；"'}]+/giu,
      "$1[已脱敏]",
    );
}
export function diagnosticSafeValue(input: unknown, key = "", depth = 0): unknown {
  if (
    /^(?:authorization|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|set-cookie|secret|credential)$/iu.test(
      key,
    )
  )
    return "[已移除]";
  if (typeof input === "string") return diagnosticTextSafe(input);
  if (depth > 12) return "[结构深度超限]";
  if (Array.isArray(input)) return input.map((item) => diagnosticSafeValue(item, "", depth + 1));
  if (input && typeof input === "object")
    return Object.fromEntries(
      Object.entries(input).map(([k, v]) => [k, diagnosticSafeValue(v, k, depth + 1)]),
    );
  return input;
}
export interface DiagnosticBusinessContext {
  trace?: Omit<NonNullable<LogRound["trace"]>, "parent"> & {parent_round?: number; parent_goal?: string; steps: LogRound["steps"]};
  round_number: number | null;
  question: string | null;
  history: {
    round_number: number;
    question: string;
    answer_excerpt: string;
    request_id: string | null;
    operation_id: string | null;
    conditions: { organizations: string[]; metrics: string[]; dates: string[] };
    task_ids: string[];
  }[];
  history_status: "available" | "restricted" | "not_recorded";
  question_truncated: boolean;
  history_truncated: boolean;
}
export function diagnosticBusinessContext(
  log: LogSession | undefined,
  identity: Pick<InquiryDiagnostic, "request_id" | "operation_id" | "session_id">,
): DiagnosticBusinessContext {
  // 授权的会话、请求和执行三者都匹配才拼接业务信息，不能按轮次位置补配。
  const rounds = log?.session_id === identity.session_id ? log.rounds : [];
  const index = rounds.findIndex((round) => round.request_id === identity.request_id &&
    round.operation_id === identity.operation_id);
  const round = rounds[index];
  const prior = index > 0 ? rounds.slice(Math.max(0, index - 2), index) : [];
  let trace: DiagnosticBusinessContext["trace"];
  if (round?.trace && !round.access_restricted) {
    const {parent, ...visible} = round.trace;
    const origin = parent ? rounds.slice(0, index).find(r =>
      !r.access_restricted && r.operation_id && "target:" + r.operation_id === parent) : undefined;
    trace = {...visible, steps: round.steps, ...(origin ? {parent_round: origin.number} : {}),
      ...(origin?.trace?.goal ? {parent_goal: origin.trace.goal} : {})};
  }
  return {
    ...(trace ? {trace} : {}),
    round_number: round?.number ?? null,
    question: round && !round.access_restricted ? diagnosticTextSafe(round.question).slice(0, 8000) : null,
    question_truncated: (round?.question.length ?? 0) > 8000,
    history: prior
      .filter((r) => !r.access_restricted)
      .map((r) => ({
        round_number: r.number,
        question: diagnosticTextSafe(r.question).slice(0, 2000),
        answer_excerpt: `上轮执行状态 ${r.status}；已记录 ${r.answers.length} 段回答。业务数值及完整回答正文未复制。`,
        request_id: r.request_id,
        operation_id: r.operation_id,
        conditions: r.context,
        task_ids: r.task_ids,
      })),
    history_status:
      !log || !round
        ? "not_recorded"
        : round.access_restricted || prior.some((r) => r.access_restricted)
          ? "restricted"
          : "available",
    history_truncated: index > 2 || prior.some((r) => r.question.length > 2000),
  };
}
const stages: Record<string, string> = {
  "model.call.start": "向模型提交请求",
  "model.stream.end": "模型输出结束",
  "tool.executed": "执行工具",
  "tool.finished": "工具返回",
  "query.conditions": "核对实际查询条件",
  "query.task.failed": "查询任务未完成",
  "retry.start": "开始自动重试",
  "retry.end": "自动重试结束",
  "delivery.result": "生成业务结果",
  "run.end": "本轮执行结束",
};
export function modelCallLabels(events: DiagnosticEvent[]) {
  let request = 0;
  const labels = new Map<
    string,
    { request_number: number; attempt: number | null; retry_number: number | null; label: string }
  >();
  for (const event of events)
    if (event.event_type === "model.call.start" && typeof event.fields.model_call_id === "string") {
      request++;
      const recorded = typeof event.fields.model_request_number === "number";
      const number = recorded ? Number(event.fields.model_request_number) : request;
      const attempt = typeof event.fields.attempt === "number" ? event.fields.attempt : null;
      labels.set(event.fields.model_call_id, {
        request_number: number,
        attempt,
        retry_number: attempt === null ? null : Math.max(0, attempt - 1),
        label: `${recorded ? "本轮" : "本段已采集"}模型请求序号 ${number} · ${attempt === null ? "尝试序号未采集" : attempt > 1 ? "自动重试第 " + (attempt - 1) + " 次" : "首次尝试"}`,
      });
    }
  return labels;
}
function conditionSummary(raw: unknown): string {
  if (typeof raw !== "string") return "该阶段未采集具体输入，需结合关联回执核查";
  try {
    const input = JSON.parse(raw) as Record<string, unknown>;
    const labels: Record<string, string> = {
      org_codes: "实际查询机构码",
      metric_codes: "正式指标码",
      metric_refs: "指标引用",
      time: "统计期间",
      selection: "取数策略",
      target_change: "本轮目标变化",
      method: "查询方法",
      start: "起始日",
      end: "结束日",
      as_of: "截至日",
      omitted: "条件省略原因",
    };
    return (
      Object.entries(input)
        .map(([k, v]) => (labels[k] ?? k) + "：" + (typeof v === "string" ? v : JSON.stringify(v)))
        .join("；") || "工具未携带额外查询条件"
    );
  } catch {
    return "旧记录输入格式不可解析，原始内容保留在技术证据中";
  }
}
export function diagnosticExplanation(
  record: InquiryDiagnostic,
  context?: DiagnosticBusinessContext,
) {
  const assessment = diagnosticAssessment(record),
    labels = modelCallLabels(record.events);
  const steps = record.events
    .filter((e) => stages[e.event_type])
    .map((event) => ({
      event_id: event.event_id,
      at: event.occurred_at,
      action: stages[event.event_type],
      observed_status: event.outcome,
      model_request:
        typeof event.fields.model_call_id === "string"
          ? (labels.get(event.fields.model_call_id) ?? null)
          : null,
      model_call_id: event.fields.model_call_id ?? null,
      tool_call_id: event.fields.tool_call_id ?? null,
      input: event.fields.input_json ?? event.fields.conditions_json ?? null,
      input_summary: conditionSummary(event.fields.input_json ?? event.fields.conditions_json),
      output: {
        status:
          event.fields.result_status ??
          event.fields.delivery_result ??
          {
            success: "该步骤成功结束",
            failed: "该步骤记录异常",
            warning: "该步骤有待核对项",
            info: "已记录该动作",
          }[event.outcome],
        rows: event.fields.row_count ?? null,
        task_id: event.fields.task_id ?? null,
        result_id: event.fields.result_id ?? null,
        run_ref: event.fields.run_ref ?? null,
      },
    }));
  const issues = assessment.issues.map((issue) => {
    const event = record.events.find((e) => e.event_id === issue.event_id);
    const model = issue.model_call_id ? labels.get(issue.model_call_id) : null;
    const index = event ? record.events.indexOf(event) : -1;
    // 工具与模型共用调用标识时，模型重试成功不能证明工具或后端已经恢复。
    const step = event?.event_type.startsWith("model.") && issue.model_call_id
      ? record.events.slice(0, index + 1).find(s =>
          s.event_type === "model.call.start" && s.execution_segment_id === event.execution_segment_id &&
          s.fields.model_call_id === issue.model_call_id)?.fields.step
      : null;
    const retry = typeof step === "number"
      ? record.events
          .slice(index + 1)
          .find(
            (e) =>
              e.event_type === "retry.end" &&
              e.outcome === "success" &&
              e.execution_segment_id === event?.execution_segment_id &&
              e.fields.step === step,
          )
      : undefined;
    const constraint = issue.code === "QUERY_DATE_RANGE_TOO_WIDE";
    const invalidFields = typeof event?.fields.fields === "string" ? event.fields.fields : null;
    const relatedInput = record.events.find(
      (e) =>
        e.fields.tool_call_id === issue.tool_call_id && typeof e.fields.input_json === "string",
    );
    return {
      ...issue,
      location: [
        context?.round_number ? `对话第 ${context.round_number} 轮` : "对话轮次未记录",
        model?.label,
        issue.tool_call_id ? `工具调用 ${issue.tool_call_id}` : null,
        issue.task_id ? `查询任务 ${issue.task_id}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      confirmed_fact:
        issue.explanation +
        (invalidFields ? "；未通过校验的字段：" + invalidFields : "") +
        (issue.evidence ? "；" + issue.evidence : "") +
        (relatedInput ? "；" + conditionSummary(relatedInput.fields.input_json) : ""),
      expected: constraint
        ? "查询日期跨度不超过服务端执行上限"
        : issue.code.startsWith("MODEL_")
          ? "模型在生效阈值内持续产生有效输出"
          : "输入应符合工具契约，输出应带有明确状态及可核验结果",
      recovery: retry
        ? "已观测到后续自动重试成功事件"
        : record.outcome === "completed"
          ? "本轮最终正常结束；此项是否逐项恢复请对照后续工具回执"
          : "未观测到明确恢复结果",
      recovery_event_id: retry?.event_id ?? null,
      cause_status: constraint ? "confirmed_constraint" : "needs_investigation",
      cause: constraint
        ? "实测日期跨度超过执行硬上限"
        : "当前记录确认异常现象与阶段，不能直接判定模型算力、网络或上游服务为根因",
    };
  });
  return {
    business_goal: context?.question ?? "原问题未记录或当前不可访问",
    round_number: context?.round_number ?? null,
    session_id: record.session_id,
    request_id: record.request_id,
    operation_id: record.operation_id,
    execution: assessment.label,
    business_result: assessment.delivery,
    issues,
    steps,
    model_requests: [...labels.entries()].map(([id, data]) => ({ model_call_id: id, ...data })),
    completeness: {
      capture: record.capture_status,
      truncated: record.truncated,
      dropped_events: record.dropped_event_count,
      warnings: record.capture_warnings,
      question: context?.question ? "available" : "not_recorded",
      history: context?.history_status ?? "not_recorded",
      question_truncated: context?.question_truncated ?? false,
      history_truncated: context?.history_truncated ?? false,
      text_redaction: "credential_patterns_applied",
      historical_answer_capture: "authorized_structural_summary_only",
      historical_context_source: "prior_authorized_log_rounds_not_exact_model_payload",
      tool_input_truncated: record.events.some((e) => e.fields.input_truncated === true),
      raw_event_capture:
        record.capture_level === "summary" ? "summary_outline_only" : "detailed_observed_events",
      outline_omitted_events: Math.max(
        0,
        record.captured_event_count - record.events.length - record.dropped_event_count,
      ),
      model_payload: "not_collected",
      hidden_reasoning: "not_collected",
      business_rows: "not_collected",
      tool_io: record.events.some((e) => e.fields.input_json || e.fields.conditions_json)
        ? "allowlisted_summary"
        : "not_collected",
    },
  };
}
