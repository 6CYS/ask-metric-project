import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { value } from "@earendil-works/pi-agent-core";

export const DIAGNOSTIC_NAMESPACE = "askmetric.diagnostics.v1";
export const diagnosticAddress = (requestId: string) =>
  value<InquiryDiagnostic>(DIAGNOSTIC_NAMESPACE, `round/${requestId}`);
export const DIAGNOSTIC_LIMITS = {
  roundBytes: 128 * 1024,
  summaryBytes: 4 * 1024,
  totalBytes: 64 * 1024 * 1024,
  maxActive: 1024,
  retentionDays: 30,
};
const bootId = randomUUID();
const nodeId = hostname();
type Field = string | number | boolean | null;
export type DiagnosticFields = Record<string, Field>;
export interface DiagnosticEvent {
  event_id: string;
  event_type: string;
  occurred_at: number;
  execution_segment_id: string;
  event_seq: number;
  node_id: string;
  outcome: "info" | "success" | "failed" | "warning";
  fields: DiagnosticFields;
}
export interface DiagnosticIdentity {
  session_id: string;
  conversation_id?: string | null;
  lane?: string;
  request_id: string;
  operation_id: string;
  model_name: string;
  model_context_window: number;
  model_max_tokens: number;
  first_response_timeout_ms: number | null;
  stream_idle_timeout_ms: number | null;
  max_retries: number;
  config_version: string | null;
  skill_version: string | null;
  prompt_version?: string;
  prompt_version_number?: number;
  topic_version: string | null;
  app_version: string | null;
}
export interface InquiryDiagnostic extends DiagnosticIdentity {
  context_trace?: DiagnosticFields;
  execution?: import("./roundExecution.js").RoundExecutionSnapshot;
  schema_version: 1;
  node_id: string;
  boot_id: string;
  harness_version: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number;
  expires_at: number;
  outcome: string;
  has_anomaly: boolean;
  /** 读取投影；不覆盖原始 has_anomaly 事实。 */
  execution_anomaly?: boolean;
  capture_level: "summary" | "detailed";
  capture_status: "checkpoint" | "finalized";
  failure_stage: string | null;
  error_code: string | null;
  outcome_error_code: string | null;
  delivery_status: "partial" | "settled" | "pending";
  delivery_result?: {
    status: "complete" | "partial" | "no_answer" | "no_data";
    row_count: number;
    failed_queries: number;
    unfinished_queries: number;
    query_execution_status?: string;
    data_status?: string;
  };
  truncated: boolean;
  dropped_event_count: number;
  captured_event_count: number;
  capture_warnings: string[];
  summary: {
    model_calls: number;
    tool_calls: number;
    retries: number;
    compactions: number;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    total_tokens: number | null;
    known_total_tokens: number;
    usage_known_calls: number;
    usage_unknown_calls: number;
  };
  events: DiagnosticEvent[];
}

// 仅保留明确的技术标识和字段，绝不持久化异常正文、任意请求头或模型消息。
export const technicalCode = (value: unknown): string | null =>
  typeof value === "string" && /^[A-Z][A-Z0-9_]{1,100}$/u.test(value) ? value : null;
export function errorCode(value: unknown): string | null {
  if (value instanceof Error)
    return technicalCode((value as Error & { code?: unknown }).code) ?? errorCode(value.message);
  if (typeof value !== "string") return null;
  return technicalCode(value.split(":", 1)[0]?.trim()) ?? null;
}
export function errorFields(value: unknown): DiagnosticFields {
  if (!(value instanceof Error))
    return { error_code: errorCode(value), error_type: "UnknownError" };
  // 堆栈只保留文件名与定位行列，避免异常文本、目录、参数或局部变量进入诊断。
  const frames = (value.stack ?? "")
    .split("\n")
    .slice(1, 9)
    .flatMap((line) => {
      const match = /([A-Za-z0-9_.-]+\.(?:js|ts|mjs|cjs|py)):(\d+)(?::(\d+))?/u.exec(line);
      return match ? [`${match[1]}:${match[2]}${match[3] ? `:${match[3]}` : ""}`] : [];
    });
  return {
    error_code: errorCode(value),
    error_type: /^[A-Za-z][A-Za-z0-9_]{0,80}$/u.test(value.name) ? value.name : "Error",
    frames: frames.join(" | "),
  };
}
export function diagnosticWarning(sessionId: string, requestId: string, reason: string) {
  console.warn(
    JSON.stringify({
      event: "inquiry_diagnostic_unavailable",
      session_id: sessionId,
      request_id: requestId,
      reason,
    }),
  );
}

/** 预留固定每轮预算，避免异步提交及 JSON 快照复制在高并发下无界增长。 */
export class DiagnosticBudget {
  active = 0;
  bytes = 0;
  constructor(
    readonly totalBytes = DIAGNOSTIC_LIMITS.totalBytes,
    readonly maxActive = DIAGNOSTIC_LIMITS.maxActive,
  ) {}
  reserve(bytes: number): boolean {
    if (this.bytes + bytes > this.totalBytes) return false;
    this.bytes += bytes;
    return true;
  }
  release(bytes: number) {
    this.bytes -= bytes;
  }
}
const budget = new DiagnosticBudget();
const scope = new AsyncLocalStorage<RoundDiagnostics>();
// 同一轮可并发执行多个工具，后端事件必须关联实际调用，不能取最近出现的工具。
const toolScope = new AsyncLocalStorage<string>();
export const activeDiagnosticTool = () => toolScope.getStore();
export function withDiagnosticTool<T>(id: string, action: () => T): T {
  return toolScope.run(id, action);
}
export const activeDiagnostic = () => scope.getStore();
export function withDiagnostic<T>(diagnostic: RoundDiagnostics | undefined, action: () => T): T {
  return diagnostic ? scope.run(diagnostic, action) : action();
}

export class RoundDiagnostics {
  readonly segmentId = randomUUID();
  private readonly startedAt: number;
  private readonly startedMonotonic = performance.now();
  private events: DiagnosticEvent[] = [];
  private contextTrace: DiagnosticFields = {};
  private usedBytes = 0;
  private eventSeq = 0;
  private captured = 0;
  private dropped = 0;
  private anomaly = false;
  private warnings = new Set<string>();
  private stage: string | null = null;
  private code: string | null = null;
  private partial = false;
  private terminalCode: string | null = null;
  private deliveryResult?: InquiryDiagnostic["delivery_result"];
  private executionSnapshot?: InquiryDiagnostic["execution"];
  private readonly failedTasks = new Set<string>();
  private checkpoint?: Promise<void>;
  private checkpointStarted = false;
  private closed = false;
  private modelCalls = 0;
  private tools = 0;
  private retries = 0;
  private compactions = 0;
  private input = 0;
  private output = 0;
  private cache = 0;
  private total = 0;
  private usageCalls = 0;
  currentCallId: string | null = null;

  private constructor(
    readonly identity: DiagnosticIdentity,
    private readonly limit: number,
    private readonly pool: DiagnosticBudget,
    private readonly persist: (record: InquiryDiagnostic) => Promise<void>,
    private readonly retentionDays: number,
    previous?: InquiryDiagnostic,
  ) {
    this.startedAt = previous?.started_at ?? Date.now();
    if (previous) {
      this.checkpointStarted = true;
      this.contextTrace = {...previous.context_trace};
      this.anomaly = previous.has_anomaly;
      this.stage = previous.failure_stage;
      this.code = previous.error_code;
      this.partial = previous.delivery_status === "partial";
      this.deliveryResult = previous.delivery_result;
      this.executionSnapshot = previous.execution;
      this.modelCalls = previous.summary.model_calls;
      this.tools = previous.summary.tool_calls;
      this.retries = previous.summary.retries;
      this.compactions = previous.summary.compactions;
      this.input = previous.summary.input_tokens ?? 0;
      this.output = previous.summary.output_tokens ?? 0;
      this.cache = previous.summary.cache_read_tokens ?? 0;
      this.total = previous.summary.known_total_tokens ?? previous.summary.total_tokens ?? 0;
      this.usageCalls = previous.summary.usage_known_calls;
      this.dropped = previous.dropped_event_count;
      for (const event of previous.events) {
        this.storeEvent(event);
        if (event.event_type === "query.task.failed" && typeof event.fields.task_id === "string")
          this.failedTasks.add(event.fields.task_id);
      }
      this.captured = Math.max(previous.captured_event_count, this.captured);
      for (const warning of previous.capture_warnings) this.warnings.add(warning);
      this.warnings.add("RECOVERY_GAP_POSSIBLE");
    }
  }
  static create(
    identity: DiagnosticIdentity,
    persist: (record: InquiryDiagnostic) => Promise<void>,
    {
      pool = budget,
      retentionDays = DIAGNOSTIC_LIMITS.retentionDays,
      previous,
    }: { pool?: DiagnosticBudget; retentionDays?: number; previous?: InquiryDiagnostic } = {},
  ): RoundDiagnostics | undefined {
    if (pool.active >= pool.maxActive) return undefined;
    const limit = pool.reserve(DIAGNOSTIC_LIMITS.roundBytes)
      ? DIAGNOSTIC_LIMITS.roundBytes
      : pool.reserve(DIAGNOSTIC_LIMITS.summaryBytes)
        ? DIAGNOSTIC_LIMITS.summaryBytes
        : 0;
    if (!limit) return undefined;
    pool.active++;
    try {
      const collector = new RoundDiagnostics(identity, limit, pool, persist, retentionDays, previous);
      if (limit < DIAGNOSTIC_LIMITS.roundBytes) collector.warnings.add("GLOBAL_BUDGET_LIMIT");
      return collector;
    } catch {
      pool.release(limit);
      pool.active--;
      diagnosticWarning(identity.session_id,identity.request_id,"INITIALIZATION_FAILED");
      return undefined;
    }
  }
  startModel(fields: DiagnosticFields): string {
    this.currentCallId = randomUUID();
    this.modelCalls++;
    this.record("model.call.start", { ...fields, model_request_number: this.modelCalls, model_call_id: this.currentCallId });
    return this.currentCallId;
  }
  modelUsage(fields: DiagnosticFields) {
    if (fields.usage_known === true && typeof fields.total_tokens === "number") {
      this.usageCalls++;
      this.total += fields.total_tokens;
      this.input += Number(fields.input_tokens ?? 0);
      this.output += Number(fields.output_tokens ?? 0);
      this.cache += Number(fields.cache_read_tokens ?? 0);
    }
    this.record("model.usage", { ...fields, model_call_id: this.currentCallId });
  }
  record(
    eventType: string,
    fields: DiagnosticFields = {},
    outcome: DiagnosticEvent["outcome"] = "info",
    critical = false,
  ) {
    if (this.closed) return;
    if (eventType === "query.task.failed" && typeof fields.task_id === "string") {
      if (this.failedTasks.has(fields.task_id)) return;
      this.failedTasks.add(fields.task_id);
    }
    if (eventType === "tool.executed" || eventType === "tool.schema_failed") this.tools++;
    if (eventType === "retry.start") this.retries++;
    if (eventType === "compaction.start") this.compactions++;
    if (eventType === "delivery.partial") this.partial = true;
    if (eventType === "delivery.result") {
      const state = fields.delivery_result;
      if (["complete", "partial", "no_answer", "no_data"].includes(String(state))) {
        this.deliveryResult = {
          status: state as NonNullable<InquiryDiagnostic["delivery_result"]>["status"],
          row_count: Number(fields.row_count ?? 0),
          failed_queries: Number(fields.failed_queries ?? 0),
          unfinished_queries: Number(fields.unfinished_queries ?? 0),
          ...(typeof fields.query_execution_status === "string" ? {query_execution_status:fields.query_execution_status} : {}),
          ...(typeof fields.data_status === "string" ? {data_status:fields.data_status} : {}),
        };
        this.partial = state === "partial";
      }
    }
    if (outcome === "failed" || outcome === "warning") {
      this.anomaly = true;
      // 第一处实质异常保留为定位入口；其余失败仍保存于事件序列。
      this.stage ??= typeof fields.failure_stage === "string" ? fields.failure_stage : eventType;
      this.code ??= technicalCode(fields.error_code);
    }
    const boundedFields: DiagnosticFields = {};
    for (const [key, field] of Object.entries(fields)) {
      if (typeof field === "string" && field.length > 1024) {
        boundedFields[key + "_truncated"] = true;
        this.warnings.add("FIELD_TRUNCATED");
      }
      boundedFields[key] =
        typeof field === "string"
          ? field.slice(0, 1024)
          : typeof field === "number" && !Number.isFinite(field)
            ? null
            : field;
    }
    const event: DiagnosticEvent = {
      event_id: randomUUID(),
      event_type: eventType,
      occurred_at: Date.now(),
      execution_segment_id: this.segmentId,
      event_seq: ++this.eventSeq,
      node_id: nodeId,
      outcome,
      fields: boundedFields,
    };
    this.collectContext(event);
    this.storeEvent(event);
    if (critical && !this.checkpointStarted) {
      this.checkpointStarted = true;
      // 原生 hook 可能处于提交中，异步离开该调用栈后写入；结束时按顺序等待。
      this.checkpoint = Promise.resolve().then(async () => {
        const snapshot = this.snapshot("checkpoint", "running", null);
        const bytes = Buffer.byteLength(JSON.stringify(snapshot));
        if (!this.pool.reserve(bytes)) {
          this.warnings.add("CHECKPOINT_BUDGET_LIMIT");
          return;
        }
        try {
          await this.persist(snapshot);
        } catch {
          this.warnings.add("CHECKPOINT_WRITE_FAILED");
          diagnosticWarning(
            this.identity.session_id,
            this.identity.request_id,
            "CHECKPOINT_WRITE_FAILED",
          );
        } finally {
          this.pool.release(bytes);
        }
      });
    }
  }
  // 正常摘要会裁掉早期事件。另存有限的版本、标识与长度，不留正文、查询参数或结果。
  private collectContext({event_type, outcome, fields}: DiagnosticEvent) {
    const trace = this.contextTrace;
    if (event_type === "context.ready") {
      for (const key of ["knowledge_status", "knowledge_revision", "knowledge_entry_hashes", "knowledge_matches",
        "knowledge_plan_count", "knowledge_metric_count", "organization_bytes", "knowledge_bytes",
        "method_bytes", "history_source_bytes", "target_bytes"]) {
        const value = fields[key];
        if (value === undefined || trace[key] === value) continue;
        if (trace[key] !== undefined && key.endsWith("_bytes")) continue;
        if (trace[key] !== undefined && key.startsWith("knowledge_")) {
          trace.knowledge_changed = true;
          continue;
        }
        if (fields[key + "_truncated"] || (typeof value === "string" && value.length > 320)) {
          trace.knowledge_incomplete = true;
          continue;
        }
        trace[key] = value;
      }
    }
    if (event_type === "skill.context" || (event_type === "skill.read" && outcome === "success")) {
      for (const key of event_type === "skill.context" ? ["catalog", "attached"] : ["name"]) {
        const value = fields[key];
        if (typeof value !== "string" || fields[key + "_truncated"]) {
          trace.incomplete = true;
          continue;
        }
        const previous = String(trace[key] ?? "").split(",");
        const names = [...new Set([...previous, ...value.split(",")].filter(Boolean))].join(",");
        if (names.length <= 256) trace[key] = names;
        else trace.incomplete = true;
      }
    }
  }
  private storeEvent(event: DiagnosticEvent) {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    this.captured++;
    // 预留摘要和 JSON 外层空间。发生溢出时优先保存异常和终止事件。
    const available = Math.max(0, this.limit - 3072);
    if (
      bytes <= available &&
      this.usedBytes + bytes > available &&
      (event.outcome === "failed" || event.event_type === "run.end")
    ) {
      for (let index = 0; index < this.events.length && this.usedBytes + bytes > available;) {
        const candidate = this.events[index]!;
        if (candidate.outcome !== "failed") {
          this.usedBytes -= Buffer.byteLength(JSON.stringify(candidate));
          this.events.splice(index, 1);
          this.dropped++;
        } else index++;
      }
    }
    if (bytes > available || this.usedBytes + bytes > available || this.events.length >= 512) {
      this.dropped++;
      return;
    }
    this.events.push(event);
    this.usedBytes += bytes;
  }
  private usageSummary(): InquiryDiagnostic["summary"] {
    return {
        model_calls: this.modelCalls,
        tool_calls: this.tools,
        retries: this.retries,
        compactions: this.compactions,
        input_tokens: this.usageCalls ? this.input : null,
        output_tokens: this.usageCalls ? this.output : null,
        cache_read_tokens: this.usageCalls ? this.cache : null,
        total_tokens:
          this.usageCalls > 0 && this.usageCalls === this.modelCalls ? this.total : null,
        known_total_tokens: this.total,
        usage_known_calls: this.usageCalls,
        usage_unknown_calls: Math.max(0, this.modelCalls - this.usageCalls),
    };
  }
  evaluationUsage() {
    const {model_calls, tool_calls, total_tokens, usage_unknown_calls, input_tokens, output_tokens} = this.usageSummary();
    const revision = this.contextTrace.knowledge_revision;
    return {model_calls, tool_calls, total_tokens, usage_unknown_calls, input_tokens, output_tokens,
      ...(typeof revision === "string" ? {knowledge_revision: revision} : {})};
  }
  private snapshot(
    status: InquiryDiagnostic["capture_status"],
    outcome: string,
    endedAt: number | null,
  ): InquiryDiagnostic {
    const detailed =
      status === "checkpoint" ||
      this.anomaly ||
      !["completed", "aborted", "declined"].includes(outcome);
    const result: InquiryDiagnostic = {
      ...this.identity,
      ...(Object.keys(this.contextTrace).length ? {context_trace: {...this.contextTrace}} : {}),
      schema_version: 1,
      node_id: nodeId,
      boot_id: bootId,
      harness_version: "0.85.1",
      started_at: this.executionSnapshot?.started_at ?? this.startedAt,
      ended_at: this.executionSnapshot?.ended_at ?? endedAt,
      duration_ms: this.executionSnapshot?.total_ms ?? Math.max(
        Math.round(performance.now() - this.startedMonotonic),
        Date.now() - this.startedAt,
      ),
      expires_at: (endedAt ?? Date.now()) + this.retentionDays * 86400000,
      outcome,
      has_anomaly: this.anomaly,
      capture_level: detailed ? "detailed" : "summary",
      capture_status: status,
      failure_stage: this.stage,
      error_code: this.code,
      outcome_error_code: this.terminalCode,
      delivery_status: this.partial ? "partial" : status === "checkpoint" ? "pending" : "settled",
      ...(this.deliveryResult ? {delivery_result: {...this.deliveryResult}} : {}),
      ...(this.executionSnapshot ? {execution: this.executionSnapshot} : {}),
      truncated: this.dropped > 0 || this.limit < DIAGNOSTIC_LIMITS.roundBytes || this.warnings.has("FIELD_TRUNCATED"),
      dropped_event_count: this.dropped,
      captured_event_count: this.captured,
      capture_warnings: [...this.warnings],
      summary: this.usageSummary(),
      // 正常请求仅保留流程骨架，仍遵守原有 4 KiB 摘要上限。
      events: detailed ? [...this.events] : this.events.filter(event => ["model.call.start","tool.finished","skill.context","skill.read","query.conditions","delivery.result","run.end"].includes(event.event_type)),
    };
    const limit = detailed ? this.limit : DIAGNOSTIC_LIMITS.summaryBytes;
    while (Buffer.byteLength(JSON.stringify(result)) > limit && result.events.length) {
      const redundant = result.events.findIndex(event => event.event_type === "run.end" ||
        event.event_type === "delivery.result" && !!result.delivery_result);
      result.events.splice(redundant < 0 ? 0 : redundant, 1);
      result.truncated = true;
      result.dropped_event_count++;
    }
    if (result.context_trace && Buffer.byteLength(JSON.stringify(result)) > limit) {
      delete result.context_trace;
      result.truncated = true;
      result.capture_warnings.push("CONTEXT_TRACE_LIMIT");
    }
    return result;
  }
  async finish(outcome: string, code?: string | null, execution?: import("./roundExecution.js").RoundExecutionSnapshot) {
    if (this.closed) return;
    this.executionSnapshot = execution ?? this.executionSnapshot;
    this.terminalCode = technicalCode(code);
    if (outcome === "failed" || outcome === "unknown") {
      this.anomaly = true;
      this.stage ??= "run.end";
      this.code ??= technicalCode(code);
    }
    this.record(
      "run.end",
      { status: outcome, error_code: technicalCode(code) },
      outcome === "failed" ? "failed" : "info",
    );
    this.closed = true;
    try {
      await this.checkpoint;
      const final = this.snapshot(
          outcome === "waiting" ? "checkpoint" : "finalized",
          outcome,
          outcome === "waiting" ? null : Date.now(),
        );
      await this.persist(final);
    } catch {
      diagnosticWarning(this.identity.session_id, this.identity.request_id, "FINAL_WRITE_FAILED");
    } finally {
      this.events = [];
      this.pool.release(this.limit);
      this.pool.active--;
    }
  }
}
