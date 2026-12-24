import type { HarnessEvent, LaneWatchEvent } from "@earendil-works/pi-agent-core";
import { BackendApiError } from "./backendClient.js";
import type { AskMetricRequestContext } from "./requestContext.js";
import { normalizeReportParagraphs } from "./analysis/narrative.js";
import { completeSentenceBoundary } from "./answerSentenceBoundary.js";
import type { BusinessReportChart } from "./analysis/reportCharts.js";

export type AnswerStreamMode = NonNullable<AskMetricRequestContext["answerStream"]>;
export type AnswerResetReason = "tool_call" | "retry" | "error" | "superseded";
export type AnswerPreviewForm = "body" | "diagnosis" | "report_body" | "report_diagnosis";
/** 布尔值控制自动配图。前置选图仍是模型输入，由报告工具用正式参数定义核验。 */
export type AnswerPreviewCharts = boolean | { selections: unknown[] };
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
  private previewCharts: AnswerPreviewCharts = false;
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
      charts: AnswerPreviewCharts,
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
    const {body, diagnosis} = call.arguments;
    const ended = event.type === "message_end";
    if (body !== undefined && diagnosis !== undefined && body !== diagnosis) {
      this.reset("error");
      // 流式参数中的第二份旧正文可能尚未写完，闭合后再决定能否预览。
      this.blocked = ended;
      return;
    }
    const text: unknown = body ?? diagnosis;
    // 增量解析可能补全尚未闭合的数组。只有正文出现在选图之后，才确认这份选图已写完。
    const { chart, charts } = call.arguments;
    let previewCharts: AnswerPreviewCharts = false;
    if (chart === undefined && charts === undefined) {
      previewCharts = ended;
    } else if (chart === undefined || charts === undefined) {
      const keys = Object.keys(call.arguments);
      const selectionIndex = keys.indexOf(charts !== undefined ? "charts" : "chart");
      const selections: unknown = charts !== undefined ? charts : [chart];
      if (selectionIndex < keys.indexOf(body !== undefined ? "body" : "diagnosis") &&
          Array.isArray(selections) && selections.length) {
        previewCharts = { selections };
      }
    }
    const document = call.arguments.document_kind === "report";
    const form = body !== undefined ? (document ? "report_body" : "body")
      : (document ? "report_diagnosis" : "diagnosis");
    this.acceptBody(typeof text === "string" ? text : "", ended, previewCharts, form, !event.recovery && !!event.runId);
  }

  private acceptBody(body: string, ended: boolean, charts: AnswerPreviewCharts, form: AnswerPreviewForm, livePreview: boolean): void {
    const prefix = completeAnswerPrefix(body, ended, true);
    if (
      this.pending &&
      !prefix.startsWith(this.pending) &&
      (!this.pending.startsWith(prefix) || !body.startsWith(this.source))
    )
      this.reset("superseded");
    if (this.pending && this.form !== form) this.reset("superseded");
    const needsFinalChartPreview = charts === true && !this.previewCharts && prefix === this.processed;
    this.previewCharts = charts;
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
        body,
        controller.signal,
        this.previewCharts,
        this.form,
      );
      if (this.closed || generation !== this.generation || controller.signal.aborted) return;
      this.transientFailures = 0;
      // 历史回答的标题可能先于引用到达；等待依据，不把未完整的前缀永久判错。
      if (preview === null) return;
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
