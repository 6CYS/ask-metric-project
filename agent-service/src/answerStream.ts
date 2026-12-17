import type { HarnessEvent, LaneWatchEvent } from "@earendil-works/pi-agent-core";
import { BackendApiError } from "./backendClient.js";
import type { AskMetricRequestContext } from "./requestContext.js";
import { normalizeReportParagraphs } from "./analysis/narrative.js";
import { completeSentenceBoundary } from "./answerSentenceBoundary.js";
import type { BusinessReportChart } from "./analysis/reportCharts.js";

export type AnswerStreamMode = NonNullable<AskMetricRequestContext["answerStream"]>;
export type AnswerResetReason = "tool_call" | "retry" | "error" | "superseded";
export type AnswerPreviewForm = "body" | "diagnosis" | "report_body" | "report_diagnosis"
  | {comparisons: unknown[]};
export type AnswerStreamPreview = string | { text: string; charts?: BusinessReportChart[] };
export type AnswerStreamData =
  | { call_seq: number; mode: "text" | "reply"; text: string; charts?: BusinessReportChart[] }
  | { call_seq: number; reason: AnswerResetReason };

/** 普通正文可按完整句子交付；Markdown 块仍等待空行或同级列表下一项。 */
export function completeAnswerPrefix(source: string, ended: boolean, waitForCitation = false): string {
  const text = normalizeReportParagraphs(source);
  let fence: { character: string; length: number } | undefined;
  let listIndent: number | undefined;
  let boundary = 0,
    offset = 0;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker) {
      const delimiter = marker[1]!;
      if (!fence) fence = { character: delimiter[0]!, length: delimiter.length };
      else if (
        delimiter[0] === fence.character &&
        delimiter.length >= fence.length &&
        !marker[2]!.trim()
      )
        fence = undefined;
    } else if (!fence) {
      if (!line.trim() && index < lines.length - 1) {
        boundary = offset;
        listIndent = undefined;
      } else {
        const item = /^( {0,3})(?:[-+*]|\d{1,9}[.)])[ \t]+\S/u.exec(line);
        if (item) {
          const indent = item[1]!.length;
          // 下一同级项确认前项结束；子列表和普通续行不提前截断父项。
          if (listIndent !== undefined && indent <= listIndent) boundary = offset;
          listIndent = Math.min(listIndent ?? indent, indent);
        }
      }
    }
    offset += line.length + 1;
  }
  if (!ended && !fence && listIndent === undefined) {
    const start = boundary;
    const tail = text.slice(start);
    // 块类型检测忽略引用内的协议分隔符；句界扫描仍读取原文中的完整引用。
    const structure = tail.replace(/\{\{[^{}]+\}\}/gu, "").replace(/\{\{[^{}]*$/u, "");
    if (!/^(?: {4}|\t| {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:=+|-+)[ \t]*$))|\|/mu.test(structure)) {
      boundary = start + completeSentenceBoundary(tail, waitForCitation);
    }
  }
  const prefix = text.slice(0, ended && !fence ? text.length : boundary).trimEnd();
  return prefix.lastIndexOf("{{") > prefix.lastIndexOf("}}") ? "" : prefix;
}

/** 只读观察投影：完整片段经正式报告的同源核验后才发布，最终快照覆盖临时正文。 */
export class AnswerStreamProjector {
  private stream: AnswerStreamMode | undefined;
  private source = "";
  private pending = "";
  private pendingLivePreview = false;
  private automaticCharts = false;
  private form: AnswerPreviewForm = "body";
  private processed = "";
  private sent = "";
  private sentCharts: string | undefined;
  private rejectedPrefix = "";
  private transientFailures = 0;
  private generation = 0;
  private controller: AbortController | undefined;
  private inFlight = false;
  private blocked = false;
  private closed = false;

  constructor(
    private readonly send: (type: "answer_delta" | "answer_reset", data: AnswerStreamData) => void,
    private readonly render: (
      body: string,
      signal: AbortSignal,
      automaticCharts: boolean,
      form: AnswerPreviewForm,
    ) => Promise<AnswerStreamPreview | null | undefined>,
    private readonly sendLivePreview = send,
  ) {}

  onWatchEvent(event: HarnessEvent | LaneWatchEvent, stream: AnswerStreamMode | undefined): void {
    if (this.closed || !stream) return;
    if (stream.callSeq !== this.stream?.callSeq) {
      this.reset("superseded");
      this.stream = stream;
      this.blocked = false;
    }
    if (event.type === "retry_start") {
      this.retry(stream.callSeq);
      return;
    }
    if (event.type === "tool_start") {
      if (event.toolName !== "analysis_answer") {
        this.reset("tool_call");
        this.blocked = true;
        return;
      }
      // 报告执行已开始，保留已发布段落，但不允许晚到预览覆盖正式回执。
      this.invalidate();
      this.blocked = true;
      return;
    }
    if (stream.mode === "none") {
      this.reset("error");
      this.blocked = true;
      return;
    }
    if (this.blocked) return;
    if (event.type !== "message_update" && event.type !== "message_end") return;
    const message = event.message;
    if (message.role !== "assistant") return;
    if (event.type === "message_end" && ["error", "aborted"].includes(message.stopReason)) {
      this.reset("error");
      this.blocked = true;
      return;
    }
    const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));
    // 普通 assistant 文本可能仍是查询计划。仅展示明确的报告正文参数，
    // 自然正文的旧兼容路径继续由正式回执交付，不用词语过滤猜测通道。
    const call = calls[0];
    if (!call || !call.name) return;
    if (calls.length !== 1 || call.name !== "analysis_answer") {
      this.reset("tool_call");
      this.blocked = true;
      return;
    }
    const diagnosis = call.arguments.diagnosis;
    if (diagnosis !== undefined && call.arguments.body !== undefined) {
      this.reset("error");
      this.blocked = true;
      return;
    }
    const body = typeof diagnosis === "string" ? diagnosis : typeof call.arguments.body === "string" ? call.arguments.body : "";
    const ended = event.type === "message_end";
    // 工具参数结束前，正文后面仍可能出现显式选图或空图集。
    const automaticCharts = ended && call.arguments.chart === undefined && call.arguments.charts === undefined;
    const document = call.arguments.document_kind === "report";
    // 增量解析器可能给最后一项临时补上括号。只有下一个顶层参数已开始，
    // 才能把整组比较交给正式报告核实。未完成的调查意见不进预览。
    const checks: unknown = call.arguments.comparisons;
    const keys = Object.keys(call.arguments);
    if (!document && Array.isArray(checks) && checks.length > 0 && checks.length <= 20 &&
        keys.indexOf("comparisons") < keys.length - 1 && call.arguments.interpretations === undefined) {
      const key = JSON.stringify(checks);
      if (typeof this.form === "object" && this.pending === key) return;
      if (this.pending || this.sent) this.reset("superseded");
      this.form = {comparisons:structuredClone(checks)};
      this.pending = key;
      this.pendingLivePreview = !event.recovery && !!event.runId;
      this.automaticCharts = false;
      this.scheduleFlush();
      return;
    }
    if (typeof this.form === "object" && this.pending) this.reset("superseded");
    const form = diagnosis === undefined ? (document ? "report_body" : "body")
      : (document ? "report_diagnosis" : "diagnosis");
    this.acceptBody(body, ended, automaticCharts, form, !event.recovery && !!event.runId);
  }

  private acceptBody(body: string, ended: boolean, automaticCharts: boolean, form: AnswerPreviewForm, livePreview: boolean): void {
    const prefix = completeAnswerPrefix(body, ended, true);
    if (
      this.pending &&
      !prefix.startsWith(this.pending) &&
      (!this.pending.startsWith(prefix) || !body.startsWith(this.source))
    )
      this.reset("superseded");
    if (this.pending && this.form !== form) this.reset("superseded");
    const needsFinalChartPreview = automaticCharts && !this.automaticCharts && prefix === this.processed;
    this.automaticCharts = automaticCharts;
    this.form = form;
    this.source = body;
    // 正文可能与末个草稿完全相同；工具参数结束后才知道是否需要自动配图。
    if (needsFinalChartPreview && this.pending === prefix) {
      this.processed = "";
      this.scheduleFlush();
      return;
    }
    // 原文仅追加时，后续 Markdown 可能让候选边界退回；已核验前文仍有效。
    if (!prefix.trim() || this.pending.startsWith(prefix)) return;
    if (
      this.rejectedPrefix &&
      (prefix === this.rejectedPrefix || prefix.startsWith(this.rejectedPrefix + "\n\n"))
    )
      return;
    this.pending = prefix;
    this.pendingLivePreview = livePreview;
    this.scheduleFlush();
  }

  retry(callSeq: number): void {
    if (this.closed || this.stream?.callSeq !== callSeq) return;
    this.reset("retry");
    this.blocked = false;
  }

  close(): void {
    this.closed = true;
    this.invalidate();
  }

  private invalidate(): void {
    this.generation += 1;
    this.controller?.abort();
    this.source = this.pending = this.processed = "";
  }

  private reset(reason: AnswerResetReason): void {
    this.invalidate();
    if (this.stream && this.sent)
      this.send("answer_reset", { call_seq: this.stream.callSeq, reason });
    this.sent = "";
    this.sentCharts = undefined;
    this.rejectedPrefix = "";
    this.transientFailures = 0;
  }

  private scheduleFlush(): void {
    void this.flush().catch(() => {
      this.close();
      console.warn(
        JSON.stringify({ event: "answer_stream_failed", call_seq: this.stream?.callSeq }),
      );
    });
  }

  private async flush(): Promise<void> {
    if (
      this.closed ||
      this.blocked ||
      this.inFlight ||
      !this.stream ||
      this.stream.mode === "none" ||
      !this.pending ||
      this.pending === this.processed
    )
      return;
    const mode = this.stream.mode;
    // 核验期间可能又收到新段落；发布沿用当前前缀的来源。
    const publishPreview = this.pendingLivePreview ? this.sendLivePreview : this.send;
    const body = this.pending,
      generation = this.generation,
      stream = this.stream;
    const controller = new AbortController();
    this.controller = controller;
    this.inFlight = true;
    this.processed = body;
    try {
      const preview = await this.render(
        typeof this.form === "object" ? "" : body,
        controller.signal,
        this.automaticCharts,
        this.form,
      );
      if (this.closed || generation !== this.generation || controller.signal.aborted) return;
      this.transientFailures = 0;
      // 历史回答的标题可能先于引用到达；等待依据，不把未完整的前缀永久判错。
      if (preview === null) {
        // 需要全文时旧图文已不再独立成立。保留核验期间新到的累计前缀。
        if (this.sent) this.send("answer_reset", { call_seq: stream.callSeq, reason: "superseded" });
        this.sent = "";
        this.sentCharts = undefined;
        return;
      }
      const text = typeof preview === "string" ? preview : preview?.text;
      const charts = typeof preview === "object" ? preview.charts : undefined;
      const chartIdentity = charts === undefined ? this.sentCharts : JSON.stringify(charts);
      if (!text?.trim()) {
        // 后续段落不能修复已拒绝的段落；同段补齐依据后仍需核验累计正文。
        this.rejectedPrefix = body;
        if (this.pending === body || this.pending.startsWith(body + "\n\n"))
          this.processed = this.pending;
      } else if (text !== this.sent || chartIdentity !== this.sentCharts) {
        publishPreview("answer_delta", {
          call_seq: stream.callSeq,
          mode,
          text,
          ...(charts === undefined ? {} : { charts }),
        });
        this.sent = text;
        this.sentCharts = chartIdentity;
      }
    } catch (error) {
      if (!this.closed && generation === this.generation && !controller.signal.aborted) {
        const temporary =
          !(error instanceof BackendApiError) ||
          error.status >= 500 ||
          [408, 429].includes(error.status) ||
          error.code === "ANALYSIS_RUNNING";
        if (temporary) {
          // 只在下一个完整片段到达时再试一次，不增加定时重试或阻塞正式交付。
          this.transientFailures += 1;
          // 在途核验期间已经收到的下一段也有资格重试，不等第三段才恢复。
          if (this.transientFailures >= 2) this.blocked = true;
        } else {
          this.reset("error");
          this.blocked = true;
        }
      }
    } finally {
      this.inFlight = false;
      if (this.controller === controller) this.controller = undefined;
      // 等待期间只保留最新累计前缀，避免逐 token 请求或无界队列。
      if (!this.closed && !this.blocked && this.pending !== this.processed) this.scheduleFlush();
    }
  }
}
