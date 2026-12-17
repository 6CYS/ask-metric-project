import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { ModelWaitPhase } from "./models.js";

export interface ModelTimeoutRecord {
  id: string;
  code: string;
  occurred_at: number;
  recovery: "unrecovered" | "retrying" | "recovered";
}
export interface RoundExecutionSnapshot {
  schema_version: 1;
  request_id: string;
  operation_id: string;
  started_at: number;
  observed_at: number;
  ended_at: number | null;
  total_ms: number | null;
  model_ms: number | null;
  model_calls: number;
  model_phase: "waiting" | "streaming" | "retry_wait" | null;
  /** 仅表示当前重试，历史超时的恢复结果独立保留。 */
  retry_reason?: "timeout" | "other" | null;
  slow_phase: ModelWaitPhase | null;
  timeouts: ModelTimeoutRecord[];
  capture_complete: boolean;
  /** 后端恢复标记；旧 streaming 曾包含工具参数，缺少此标记不能视为已开始最终交付。 */
  answer_started?: boolean;
}
type Interval = { start: number; end: number };
const timeoutCodes = new Set([
  "MODEL_FIRST_RESPONSE_TIMEOUT",
  "MODEL_STREAM_IDLE_EXCEEDED",
  "MODEL_DEADLINE_EXCEEDED",
]);
const active = new AsyncLocalStorage<RoundExecution>();
export const activeRoundExecution = () => active.getStore();
export const observeRoundExecution = <T>(
  execution: RoundExecution | undefined,
  drive: () => T,
): T => (execution ? active.run(execution, drive) : drive());

/** 按实际调用和退避区间取并集；独立于诊断开关，不依赖 usage 或 after_response。 */
export class RoundExecution {
  onChange?: (snapshot: RoundExecutionSnapshot) => void;
  private readonly calls = new Map<string, { start: number }>();
  private readonly waits = new Map<string, number>();
  private readonly intervals: Interval[] = [];
  private readonly timeouts: ModelTimeoutRecord[];
  private slow: ModelWaitPhase | null = null;
  private ended: number | null;
  private count: number;
  private readonly complete: boolean;
  private readonly totalKnown: boolean;
  private readonly start: number;
  private readonly baseModel: number;
  private readonly clock: () => number;
  /** 已经开始最终交付后保持单向阶段，避免模型结束/工具收尾时回退到查询阶段。 */
  private finalAnswerStarted: boolean;
  /** 自动重试期间不显示“正在生成回答”，直到重试本身再次进入最终交付。 */
  private retrying = false;
  private retryReason: "timeout" | "other" | null = null;
  private lastModelError: string | null = null;
  private resumedPhase: "waiting" | "retry_wait" | null;

  constructor(
    private readonly identity: { request_id: string; operation_id: string },
    receivedAt: number,
    previous?: RoundExecutionSnapshot,
    clock?: () => number,
    recovering = false,
    private readonly budgetMs = 120_000,
  ) {
    const epoch = Date.now(),
      mono = performance.now();
    this.clock = clock ?? (() => epoch + performance.now() - mono);
    this.start = previous?.started_at ?? receivedAt;
    this.ended = previous?.ended_at ?? null;
    this.count = previous?.model_calls ?? 0;
    this.timeouts = structuredClone(previous?.timeouts ?? []);
    // 进程恢复时未落盘的执行区间不可补造；整轮起点仍可靠，模型耗时明确缺失。
    this.complete = !previous
      ? !recovering
      : previous.ended_at !== null && previous.capture_complete;
    this.totalKnown = previous ? previous.total_ms !== null : !recovering;
    this.baseModel = previous?.model_ms ?? 0;
    this.finalAnswerStarted = previous?.answer_started === true;
    if (previous?.ended_at === null && (previous.model_phase === "retry_wait" || previous.model_phase === "waiting")) {
      if (previous.retry_reason !== undefined) this.retryReason = previous.retry_reason;
      else if (this.timeouts.at(-1)?.recovery === "retrying") this.retryReason = "timeout";
      else if (previous.model_phase === "retry_wait") this.retryReason = "other";
    }
    this.retrying =
      previous?.ended_at === null &&
      (this.retryReason !== null ||
        (this.finalAnswerStarted && previous.model_phase === "waiting"));
    this.resumedPhase =
      previous?.ended_at === null && previous.model_phase && previous.model_phase !== "streaming"
        ? previous.model_phase === "retry_wait"
          ? "retry_wait"
          : "waiting"
        : null;
  }
  /** 总时限从请求接纳起算。恢复、流式进展和重试均不得重置。 */
  remainingMs(stage: "investigation" | "model" | "delivery" = "delivery"): number {
    const reserve = Math.min(5000, Math.floor(this.budgetMs / 10));
    const reserved = stage === "investigation" ? reserve * 2 : stage === "model" ? reserve : 0;
    return Math.max(0, Math.floor(this.budgetMs - Math.max(0, this.clock() - this.start) - reserved));
  }

  private changed() {
    this.onChange?.(this.snapshot());
  }
  startModel(): string {
    const id = randomUUID();
    if (this.ended !== null) return id;
    this.resumedPhase = null;
    this.calls.set(id, { start: this.clock() });
    this.count++;
    this.changed();
    return id;
  }
  /** 只接受已核验正文开始交付的通知；模型原始增量、工具意图及校验草稿均不能推进阶段。 */
  markFinalAnswer() {
    if (this.ended !== null || (this.finalAnswerStarted && !this.retrying)) return;
    this.finalAnswerStarted = true;
    this.retrying = false;
    this.retryReason = null;
    this.resumedPhase = null;
    this.changed();
  }
  endModel(id: string, code?: string | null) {
    const call = this.calls.get(id);
    if (!call || this.ended !== null) return;
    const end = this.clock();
    this.intervals.push({ start: call.start, end });
    this.calls.delete(id);
    this.slow = null;
    this.lastModelError = code ?? null;
    if (code) this.retrying = true;
    if (code && timeoutCodes.has(code))
      this.timeouts.push({ id, code, occurred_at: Math.round(end), recovery: "unrecovered" });
    this.changed();
  }
  /** 与 Pi 的指数退避一致；尚未等待时不虚增模型调用次数或耗时。 */
  retryFits(baseDelayMs: number, attempt: number): boolean {
    const delay = baseDelayMs * 2 ** Math.max(0, attempt - 1);
    if (delay < this.remainingMs("model")) return true;
    this.lastModelError = "MODEL_DEADLINE_EXCEEDED";
    this.timeouts.push({id: randomUUID(), code: this.lastModelError, occurred_at: Math.round(this.clock()), recovery: "unrecovered"});
    this.changed();
    return false;
  }

  retryScheduled(step: string, code?: string | null) {
    if (this.ended !== null || this.waits.has(step)) return;
    this.retrying = true;
    this.retryReason = code && timeoutCodes.has(code) ? "timeout" : "other";
    this.waits.set(step, this.clock());
    // 后续独立调用也可能因限流等原因重试，此时历史超时应保持原有结果。
    const timeout = this.timeouts.at(-1);
    if (timeout && timeout.code === code && timeout.recovery === "unrecovered")
      timeout.recovery = "retrying";
    this.changed();
  }
  retryStarted(step: string) {
    const start = this.waits.get(step);
    if (start === undefined || this.ended !== null) return;
    this.lastModelError = null;
    this.intervals.push({ start, end: this.clock() });
    this.waits.delete(step);
    this.retrying = true;
    this.changed();
  }
  /** 部分交付工具也会让宿主报告成功，模型本身仍以原始调用结果为准。 */
  get retryFailureCode() {
    return this.lastModelError;
  }
  retryEnded(success: boolean) {
    if (this.ended !== null) return;
    this.retryReason = null;
    // 模型恢复不等于最终正文恢复；由下一份已核验正文恢复交付阶段。
    for (const item of this.timeouts)
      if (item.recovery === "retrying") item.recovery = success ? "recovered" : "unrecovered";
    this.changed();
  }
  setSlow(phase: ModelWaitPhase | null) {
    if (this.ended !== null || this.slow === phase) return;
    this.slow = phase;
    this.changed();
  }
  finish() {
    if (this.ended !== null) return;
    this.ended = this.clock();
    for (const call of this.calls.values())
      this.intervals.push({ start: call.start, end: this.ended });
    for (const start of this.waits.values()) this.intervals.push({ start, end: this.ended });
    this.calls.clear();
    this.waits.clear();
    this.slow = null;
    this.retrying = false;
    this.retryReason = null;
    for (const item of this.timeouts)
      if (item.recovery === "retrying") item.recovery = "unrecovered";
    this.changed();
  }
  snapshot(): RoundExecutionSnapshot {
    const now = this.ended ?? this.clock();
    const intervals = [
      ...this.intervals,
      ...[...this.calls.values()].map((call) => ({ start: call.start, end: now })),
      ...[...this.waits.values()].map((start) => ({ start, end: now })),
    ]
      .map((item) => ({ start: Math.max(this.start, item.start), end: Math.min(now, item.end) }))
      .sort((a, b) => a.start - b.start);
    let covered = this.start,
      model = this.baseModel;
    for (const item of intervals) {
      model += Math.max(0, item.end - Math.max(covered, item.start));
      covered = Math.max(covered, item.end);
    }
    const total = Math.max(0, Math.round(now - this.start));
    return {
      ...this.identity,
      schema_version: 1,
      started_at: Math.round(this.start),
      observed_at: Math.round(now),
      ended_at: this.ended === null ? null : Math.round(this.ended),
      total_ms: this.totalKnown ? total : null,
      model_ms: this.complete ? Math.min(total, Math.round(model)) : null,
      model_calls: this.count,
      model_phase:
        this.ended !== null
          ? null
          : this.waits.size
            ? "retry_wait"
            : (this.resumedPhase ??
              (this.retrying
                ? "waiting"
                : this.finalAnswerStarted
                  ? "streaming"
                  : this.calls.size
                    ? "waiting"
                    : null)),
      // 正文已开始交付后，瞬时等待不再把公开阶段拉回前置状态；真实超时仍保留在 timeouts。
      slow_phase: this.finalAnswerStarted && !this.retrying ? null : this.slow,
      retry_reason: this.retryReason,
      timeouts: structuredClone(this.timeouts),
      capture_complete: this.complete,
      answer_started: this.finalAnswerStarted,
    };
  }
}
