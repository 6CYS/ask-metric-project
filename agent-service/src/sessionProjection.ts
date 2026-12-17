/**
 * 唯一投影：原生 lane 记录/快照/事件 → 浏览器协议（V3）消息与事件。
 * 历史（GET）、实时（SSE）与重连共用这里的映射，不按工具名取最近一条，
 * 一律按 entry_id/seq、operation_id、tool_call_id 稳定关联。
 */
import type { Entry, LaneSnapshot, OperationResultRecord } from "@earendil-works/pi-agent-core";
import { businessEvidence, businessEvidences, combinedEvidenceAnswer, evidenceAnswer, presentedAnswer, type BusinessEvidence } from "./answerEvidence.js";
import { EVIDENCE_BLOCKED_ANSWER, TOOL_LIMIT_ANSWER, mayDeliverWithoutEvidence } from "./replyGuard.js";
import { modelFailure } from "./modelFailure.js";
import type {AgentActivity} from "./requestContext.js";
import type { MetricAskDetails } from "./tools/shared.js";
import {isSemanticFeedback} from "./semantic-task/feedback.js";
import {readDirectAnswerSnapshot} from "./semantic-task/directDelivery.js";
import type {NativeSemanticTaskStore} from "./semantic-task/store.js";
import type {AnswerReceipt, QuestionStatus} from "./semantic-task/questions.js";
import {factualReceiptAnswer, lastReceiptDelivery, receiptDelivery, RUNTIME_INCOMPLETE} from "./runtime/delivery.js";
import {LEGACY_OPERATION_INTERRUPTED_MESSAGE} from "./inquiry/legacyRecovery.js";
import {AUTHENTICATION_REQUIRED, authenticationFailure} from "./runtime/authentication.js";
import {isConversationRouteCorrection} from "./tools/turnContract.js";
import {isAnswerDeliveryTool} from "./executionPresentation.js";
import { reportFeedbackKeys, reportInvestigations } from "./analysis/narrative.js";
import type {RoundExecution} from "./roundExecution.js";

// 仅处理正式回执和已知包装，不遍历事实表。公共历史、流式事件和重连均不带管理端片段。
export function withoutRevisionNotes(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const data = value as Record<string, unknown>;
  let out = data;
  for (const field of ["revision_notes", ...reportFeedbackKeys]) {
    if (!(field in data)) continue;
    if (out === data) out = {...data};
    delete out[field];
  }
  if ("investigations" in data) {
    const investigations = reportInvestigations(data);
    out = {...out};
    if (investigations.length) out.investigations = investigations;
    else delete out.investigations;
  }
  for (const key of ["report", "semantic_task", "state", "evidence", "results", "result", "payloads"]) {
    const item = data[key];
    if (!item || typeof item !== "object") continue;
    const child = Array.isArray(item) ? item.map(withoutRevisionNotes) : withoutRevisionNotes(item);
    if (child !== item) out = { ...out, [key]: child };
  }
  return out;
}

/** 同一正式回执同时投影任务状态和结果表；不从模型正文重建业务结果。 */
function browserToolDetails(details: unknown, isError = false, content?: unknown): unknown {
  const block: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  if (isError && (details === null || details === undefined) && block && typeof block === "object" &&
      "text" in block && typeof block.text === "string" && block.text.startsWith('Validation failed for tool "'))
    return {kind: "tool_schema_error", status: "error", code: "TOOL_SCHEMA_VALIDATION"};
  details = withoutRevisionNotes(details);
  if (!isSemanticFeedback(details) || !details.state.evidence) return details;
  return {...details.state.evidence, semantic_task: details};
}

/** 历史消息条目（与前端 AgentSessionMessage 对齐） */
export type ProjectedMessage =
  | { role: "user"; request_id?: string; text: string; answer_receipts?: AnswerReceipt[]; timestamp: number | null; entry_id: string }
  | { role: "assistant"; text: string; error?: string; error_code?: string; retryable?: boolean; tools: string[]; business_protocol?: "frame_v1"; tool_calls?: { id: string; tool: string }[]; timestamp: number | null; entry_id: string }
  | {
      role: "tool";
      tool: string;
      tool_call_id: string;
      details: unknown;
      is_error: boolean;
      timestamp: number | null;
      entry_id: string;
    };

/** 浏览器 SSE 事件（协议 V3）；公共字段由路由层补齐 session/operation/request 关联 */
export type ProjectedEvent =
  | ({type: "activity"} & AgentActivity)
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; tool: string; tool_call_id: string }
  | { type: "tool_end"; occurred_at?: number; tool: string; tool_call_id: string; details: unknown; isError: boolean;
      answer?: Extract<ProjectedMessage, {role: "assistant"}> }
  | { type: "message_done"; text: string; entry_id?: string };

/** 只投影正式工具回执中的版本化快照，稳定身份与原生 assistant 记录明确分开。 */
function directAnswer(details: unknown, timestamp: number | null): Extract<ProjectedMessage, {role: "assistant"}> | undefined {
  const snapshot = readDirectAnswerSnapshot(details);
  return snapshot ? {role: "assistant", text: snapshot.public_answer, tools: [], tool_calls: [],
    business_protocol: "frame_v1", timestamp, entry_id: `direct:${snapshot.answer_id}`} : undefined;
}

interface MessageContentBlock {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
}

/** 从条目文本块提取可见正文；隐藏思考块不进入投影 */
function visibleText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as MessageContentBlock[])
      .filter((block) => block?.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      // 工具轮次前的纯空行文本不展示
      .replace(/^\n+/, "");
  }
  return "";
}

function messageToolCalls(content: unknown): MessageContentBlock[] {
  if (!Array.isArray(content)) return [];
  return (content as MessageContentBlock[]).filter((block) => block?.type === "toolCall");
}

/** 本轮未完成时的固定说明；模型服务超时（含自动重试后仍失败）单独说明，不让用户误以为条件有误。 */
function incompleteFailure(errorMessage: string) {
  if (errorMessage === "BUSINESS_BATCH_ARGUMENTS_INVALID") {
    return {code: errorMessage, retryable: true,
      message: "本轮业务参数批次未通过校验，原条件已保留，未执行新的查询。请重试本轮请求。"};
  }
  if (errorMessage === "HISTORY_AUTHORIZATION_UNAVAILABLE" || errorMessage === "HISTORY_SCOPE_UNAVAILABLE")
    return {code: errorMessage, retryable: false, message: errorMessage === "HISTORY_SCOPE_UNAVAILABLE"
      ? "本轮结果来源无法核实，已停止使用相关内容。" : "本轮上下文暂时无法核实，请稍后重试。"};
  if (errorMessage === "CONTEXT_ACCESS_CHANGED") {
    return {code: errorMessage, retryable: false,
      message: "当前访问权限已变化，本轮已停止。请重新打开会话并确认访问权限后再试。"};
  }
  return modelFailure(errorMessage);
}

/** 原生重试沿父子链追加响应；仅隐藏被后续正常响应覆盖的失败，保留原始记录。 */
function recoveredAssistantFailures(entries: readonly Entry[]): Set<string> {
  const recovered = new Set<string>();
  let failures: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      failures = [];
      continue;
    }
    if (entry.parentId !== failures.at(-1)) failures = [];
    const message = entry.message;
    if (message.stopReason === "error" && message.errorMessage) {
      failures.push(entry.id);
      continue;
    }
    const hasResponse = !!visibleText(message.content).trim() || message.content.some(block =>
      block.type === "toolCall" && !!block.id.trim() && !!block.name.trim()
      && !!block.arguments && typeof block.arguments === "object" && !Array.isArray(block.arguments));
    if (!message.errorMessage && ["stop", "toolUse"].includes(message.stopReason) && hasResponse) {
      for (const id of failures) recovered.add(id);
    }
    failures = [];
  }
  return recovered;
}

/**
 * 原生条目 → 页面消息。压缩与摘要条目不直接展示；
 * 旧自建 JSON 会话不进入本投影（旧历史只读能力由旧文件承担）。
 */
export function projectEntries(entries: Entry[], results: readonly OperationResultRecord[] = []): ProjectedMessage[] {
  const messages: ProjectedMessage[] = [];
  const recoveredFailures = recoveredAssistantFailures(entries);
  let evidence: BusinessEvidence[] = [];
  let question = "";
  let contextClarification = false;
  let frameTurn = false;
  let turnReceipts: Array<{role: "toolResult"; toolName?: string; isError?: boolean; details?: unknown}> = [];
  /** 由终止回执投影出的助手回答位置；同轮随后若有真实助手正文（旧会话或兜底路径）则以其替换。 */
  let conversationAnswerAt: number | undefined;
  let directTurnAnswerId: string | undefined;
  const directAnswerIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === "askmetric.legacy-interrupted") {
      messages.push({role: "assistant", text: LEGACY_OPERATION_INTERRUPTED_MESSAGE, tools: [],
        timestamp: entry.timestamp, entry_id: entry.id});
      continue;
    }
    if (entry.type !== "message" || recoveredFailures.has(entry.id)) continue;
    const message = entry.message as {
      role?: string;
      content?: unknown;
      timestamp?: number;
      toolName?: string;
      toolCallId?: string;
      details?: unknown;
      isError?: boolean;
      errorMessage?: string;
      stopReason?: string;
      businessProtocol?: string;
      displayText?: string;
      requestId?: string;
      inquiryAdmission?: {answerReceipts: AnswerReceipt[]};
    };
    const timestamp = message.timestamp ?? entry.timestamp ?? null;
    if (message.role === "user") {
      evidence = [];
      turnReceipts = [];
      contextClarification = false;
      conversationAnswerAt = undefined;
      directTurnAnswerId = undefined;
      frameTurn = ["frame_v1", "semantic_v2"].includes(message.businessProtocol ?? "");
      question = visibleText(message.content);
      messages.push({ role: "user", ...(typeof message.requestId === "string" ? {request_id: message.requestId} : {}), ...(message.inquiryAdmission?.answerReceipts.length ? {answer_receipts: message.inquiryAdmission.answerReceipts} : {}), text: typeof message.displayText === "string" ? message.displayText : visibleText(message.content), timestamp, entry_id: entry.id });
    } else if (message.role === "assistant") {
      const rawCalls = messageToolCalls(message.content);
      const calls = rawCalls.filter(call => !isConversationRouteCorrection(call.name, call.id));
      // 分流纠正保留在原生会话供模型续跑，页面只显示实际查询与交付。
      if (rawCalls.length && !calls.length) continue;
      if (directTurnAnswerId && !calls.length) {
        // 正式交付已持久化；非相邻的重放和旧兜底正文也不能再生成第二份答案。
        if (!message.errorMessage && message.stopReason !== "aborted") continue;
        const saved = messages.findIndex(item => item.entry_id === directTurnAnswerId);
        if (saved >= 0) messages.splice(saved, 1);
        directAnswerIds.delete(directTurnAnswerId);
        directTurnAnswerId = undefined;
      }
      // 旧会话在普通回答后仍有一次模型往返，其正文已被宿主替换为同一回答；保留原记录，不重复展示。
      if (conversationAnswerAt === messages.length - 1 && !calls.length) messages.pop();
      conversationAnswerAt = undefined;
      const failure = message.errorMessage && message.stopReason !== "aborted"
        ? incompleteFailure(message.errorMessage) : undefined;
      messages.push({
        role: "assistant",
        text: message.stopReason === "aborted" ? "已停止生成。" : calls.length ? "" : frameTurn && message.errorMessage
          ? failure?.message ?? ""
          : frameTurn ? lastReceiptDelivery(turnReceipts) ?? factualReceiptAnswer(turnReceipts) ?? RUNTIME_INCOMPLETE : visibleText(message.content) === EVIDENCE_BLOCKED_ANSWER
          ? EVIDENCE_BLOCKED_ANSWER : visibleText(message.content) === TOOL_LIMIT_ANSWER
          ? [combinedEvidenceAnswer(evidence), TOOL_LIMIT_ANSWER].filter(Boolean).join("\n\n") : evidence.length
          ? combinedEvidenceAnswer(evidence) + (message.errorMessage ? "\n\n本轮处理未完成，以上仅为已取得的结果。" : "")
          : contextClarification ? visibleText(message.content) : safeUnverifiedText(visibleText(message.content), question),
        ...(failure ? {
          error: failure.message, error_code: failure.code, retryable: failure.retryable,
        } : {}),
        ...(frameTurn ? {business_protocol: "frame_v1" as const} : {}),
        tools: calls.map(block => block.name ?? ""),
        tool_calls: calls.flatMap(block => block.id && block.name ? [{id: block.id, tool: block.name}] : []),
        timestamp,
        entry_id: entry.id,
      });
    } else if (message.role === "toolResult") {
      if (isConversationRouteCorrection(message.toolName, message.toolCallId)) continue;
      turnReceipts.push({role: "toolResult", toolName: message.toolName ?? "", isError: !!message.isError, details: message.details});
      // 新协议保存 Pi 正文；旧历史继续按其原交付契约回放。
      if (["resolve_business_turn", "business_context_read", "execute_business_frame", "read_business_result"].includes(message.toolName ?? "")) frameTurn = true;
      // 校验/拦截只记入执行过程，不伪造成业务证据覆盖宿主最终说明。
      if (message.toolName === "resolve_business_turn") contextClarification = (message.details as {status?: string})?.status === "NEEDS_CLARIFICATION";
      const current = businessEvidence(message.details);
      if (current) evidence.push(current);
      messages.push({
        role: "tool",
        tool: message.toolName ?? "",
        tool_call_id: message.toolCallId ?? "",
        details: browserToolDetails(message.details, Boolean(message.isError), message.content) ?? null,
        is_error: Boolean(message.isError),
        timestamp,
        entry_id: entry.id,
      });
      if (authenticationFailure(message.details)) {
        messages.push({role: "assistant", text: AUTHENTICATION_REQUIRED, tools: [], tool_calls: [],
          timestamp, entry_id: `auth:${message.toolCallId}`});
        continue;
      }
      const reply = receiptDelivery(message);
      const savedAnswer = !message.isError ? directAnswer(message.details, timestamp) : undefined;
      if (savedAnswer) {
        directTurnAnswerId = savedAnswer.entry_id;
        conversationAnswerAt = undefined;
        if (!directAnswerIds.has(savedAnswer.entry_id)) {
          messages.push(savedAnswer); directAnswerIds.add(savedAnswer.entry_id);
        }
      } else if (reply !== undefined) {
        // 普通回答或保存状态生成的澄清回执即结束本轮；重连与快照也从同一正式回执投影正文。
        messages.push({role: "assistant", text: frameTurn ? reply : safeUnverifiedText(reply, question),
          ...(frameTurn ? {business_protocol: "frame_v1" as const} : {}), tools: [], tool_calls: [],
          timestamp, entry_id: `${entry.id}:answer`});
        conversationAnswerAt = messages.length - 1;
      }
      const delivered = presentedAnswer(message.details);
      if (delivered) {
        // 最终正文和表格使用同一引用选择；执行日志保留所有步骤，重连不复活排查结果。
        let start = messages.length - 1;
        while (start >= 0 && messages[start]?.role !== "user") start -= 1;
        let index = 0;
        for (const item of messages.slice(start + 1)) {
          if (item.role !== "tool" || !businessEvidence(item.details)) continue;
          index += 1;
          item.details = {...item.details as object, answer_selected: delivered.evidence_refs.includes(`e${index}`)};
        }
      } else if (!frameTurn && current && !current.retryable && !["succeeded", "catalog", "reference_mismatch"].includes(current.status.toLowerCase())) {
        messages.push({role: "assistant", text: evidenceAnswer(current), tools: [], timestamp, entry_id: `${entry.id}:answer`});
      }
      // 原生 before_tool 的终止拦截不会再产生 assistant；只交付宿主固定的预算理由，
      // 不把任意工具错误当作正文，也不让中间成功掩盖整轮未完成。
      if (message.isError && visibleText(message.content) === TOOL_LIMIT_ANSWER) {
        messages.push({role: "assistant", text: [combinedEvidenceAnswer(evidence), TOOL_LIMIT_ANSWER].filter(Boolean).join("\n\n"),
          tools: [], timestamp, entry_id: `${entry.id}:answer`});
      }
    }
  }
  // 工具执行或首个模型响应前取消时，Pi 只保存 operation 终态，不一定产生取消消息。
  // 从同一持久记录补齐展示；不另写消息，也不覆盖已正式交付的业务回答。
  const entryPositions = new Map(entries.map((entry, index) => [entry.id, index]));
  for (const result of new Map(results.map(item => [item.operationId, item])).values()) {
    if (result.kind !== "run" || result.status !== "aborted" || !result.tipId) continue;
    const end = entryPositions.get(result.tipId);
    if (end === undefined) continue;
    const from = result.fromTipId ? (entryPositions.get(result.fromTipId) ?? -1) : -1;
    let start = end;
    while (start > from) {
      const entry = entries[start];
      if (entry?.type === "message" && entry.message.role === "user") break;
      start -= 1;
    }
    if (start <= from) continue;
    const turn = entries.slice(start, end + 1);
    const alreadyAnswered = turn.some(entry => entry.type === "message" && (
      entry.message.role === "assistant" && entry.message.stopReason === "aborted"
      || entry.message.role === "toolResult" && receiptDelivery(entry.message) !== undefined
    ));
    if (alreadyAnswered) continue;
    const nextUser = entries.slice(end + 1).find(entry => entry.type === "message" && entry.message.role === "user");
    const next = nextUser ? messages.findIndex(message => message.entry_id === nextUser.id) : -1;
    messages.splice(next < 0 ? messages.length : next, 0, {
      role: "assistant", text: "已停止生成。", tools: [], tool_calls: [], business_protocol: "frame_v1",
      timestamp: result.endedAt, entry_id: `operation:${result.operationId}:aborted`,
    });
  }
  return messages;
}

/** 快照投影：重连与进入会话时使用的完整状态 */
export function projectSnapshot(snapshot: LaneSnapshot, results: readonly OperationResultRecord[] = []): {
  running: boolean;
  operation_id: string | null;
  messages: ProjectedMessage[];
} {
  return {
    running: snapshot.operation !== null,
    operation_id: snapshot.operation?.id ?? null,
    messages: projectEntries(snapshot.transcript, snapshot.lastResult ? [...results, snapshot.lastResult] : results),
  };
}

/** 终态提示与历史共用本轮已脱敏错误，不从上一轮或未核验草稿提取原因。 */
export function projectedModelFailure(messages: readonly ProjectedMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === "user") break;
    if (message?.role === "assistant" && message.error_code && message.error)
      return {error_code: message.error_code, error_message: message.error, retryable: message.retryable};
  }
  return {};
}

export interface ProjectedQuestionState {question_id: string; version: number; status: QuestionStatus}

function projectionSemanticFeedback(details: unknown) {
  if (isSemanticFeedback(details)) return details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const wrapped = (details as {semantic_task?: unknown}).semantic_task;
    if (isSemanticFeedback(wrapped)) return wrapped;
  }
  return undefined;
}

/** 只读取当前投影中仍可见的问题身份；脱敏或回撤后消失的题不补状态。 */
export async function projectQuestionStates(messages: readonly ProjectedMessage[],
  store: Pick<NativeSemanticTaskStore, "questionStates">): Promise<ProjectedQuestionState[]> {
  const visible = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const feedback = projectionSemanticFeedback(message.details);
    if (!feedback) continue;
    for (const question of [...(feedback.pending_questions ?? []), ...(feedback.answer_receipts ?? [])]) {
      if (typeof question.question_id !== "string" || !question.question_id) continue;
      visible.delete(question.question_id);
      visible.add(question.question_id);
    }
  }
  const ids = [...visible].slice(-100);
  if (!ids.length) return [];
  const allowed = new Set(ids);
  const states = (await store.questionStates(ids)).filter(state => allowed.has(state.question_id)).slice(0, 100);
  for (const message of messages) if (message.role === "user") {
    for (const receipt of message.answer_receipts ?? []) {
      const state = states.find(item => item.question_id === receipt.question_id && item.version === receipt.version);
      if (state && ["applied", "declined"].includes(receipt.outcome))
        state.status = receipt.outcome === "applied" ? "answered" : "rejected";
    }
  }
  return states;
}

/** 原生 watch 事件 → 浏览器事件；无关事件返回 null */
export function projectWatchEvent(event: {
  type: string;
  message?: unknown;
  frame?: { type?: string; delta?: string };
  toolName?: string;
  toolCallId?: string;
  result?: { details?: unknown; content?: unknown };
  isError?: boolean;
  step?: string;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  errorMessage?: string;
  finalError?: string;
  success?: boolean;
}, round?: RoundExecution): ProjectedEvent | null {
  const execution = round?.snapshot();
  // 原生账本仍记录全部调用；冻结前端的 running tool 优先于阶段，不能让内部收尾覆盖交付/终态。
  if (typeof execution?.ended_at === "number" && ["tool_start", "retry_scheduled", "retry_start", "retry_end"].includes(event.type)) return null;
  if (["retry_scheduled", "retry_start", "retry_end"].includes(event.type)) {
    const attempt = Math.max(1, (event.attempt ?? 2) - 1);
    const success = event.success && !round?.retryFailureCode;
    const interrupted = event.type === "retry_end" && !event.success
      && /^(?:Aborted|Assistant request ended with aborted)$/u.test(event.finalError ?? "");
    return {type: "activity", activity_id: `model-retry:${event.step ?? "generation"}`,
      label: "重试模型服务",
      status: event.type !== "retry_end" ? "running" : success ? "done" : interrupted ? "interrupted" : "error",
      note: event.type === "retry_scheduled"
        ? `${modelFailure(event.errorMessage ?? "").reason}，${Math.ceil((event.delayMs ?? 0) / 1000)} 秒后自动进行第 ${attempt} 次重试。可以停止等待。`
        : event.type === "retry_start" ? `正在进行第 ${attempt} 次重试，可停止等待。`
          : success ? "模型已恢复响应。" : interrupted ? "已停止重试。"
            : event.success ? "本次模型重试未成功。" : modelFailure(event.finalError ?? "").message};
  }
  if (event.type === "message_update") {
    // 原生帧不作为正式正文；开启一期时由 AnswerStreamProjector 单独投影可撤回的临时文本。
    return null;
  }
  if (event.type === "message_end") return null;

  if (isConversationRouteCorrection(event.toolName, event.toolCallId)) return null;
  if (event.type === "tool_start") {
    if (isAnswerDeliveryTool(event.toolName) || execution?.model_phase === "streaming") return null;
    return { type: "tool_start", tool: event.toolName ?? "", tool_call_id: event.toolCallId ?? "" };
  }
  if (event.type === "tool_end") {
    const answer = authenticationFailure(event.result?.details)
      ? {role: "assistant" as const, text: AUTHENTICATION_REQUIRED, tools: [], tool_calls: [], timestamp: null,
        entry_id: `auth:${event.toolCallId}`} : !event.isError ? directAnswer(event.result?.details, null) : undefined;
    return {
      type: "tool_end",
      occurred_at: Date.now(),
      tool: event.toolName ?? "",
      tool_call_id: event.toolCallId ?? "",
      details: browserToolDetails(event.result?.details, Boolean(event.isError), event.result?.content) ?? null,
      isError: Boolean(event.isError),
      ...(answer ? {answer} : {}),
    };
  }
  return null;
}

/** 从投影消息中提取最近一次 metric_ask 结果引用（表格/导出用），没有则为空 */
export function latestResultRef(messages: ProjectedMessage[]): { task_id: string; result_id?: string } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "tool") continue;
    const details = message.details as MetricAskDetails | null | undefined;
    if (["metric_ask", "metric_query_structured", "metric_read"].includes(details?.kind ?? "") && details?.task_id && details.status === "succeeded") {
      return { task_id: details.task_id, ...(details.result_id ? { result_id: details.result_id } : {}) };
    }
  }
  return null;
}

function safeUnverifiedText(text: string, question: string): string {
  // 历史/重连与宿主使用同一规则，列表序号、用户给定日期不能被误判为无证据金额。
  return mayDeliverWithoutEvidence(text, question) ? text : EVIDENCE_BLOCKED_ANSWER;
}

/** 三种状态分别输出，不能把 Agent completed 当成查询成功。 */
export function projectBusinessTasks(messages: ProjectedMessage[]): Array<Record<string, unknown>> {
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start -= 1;
  const tasks = new Map<string, BusinessEvidence>();
  for (const message of messages.slice(start + 1)) {
    if (message.role !== "tool") continue;
    for (const evidence of businessEvidences(message.details)) {
      if (evidence.task_id && evidence.kind !== "metric_calculate") tasks.set(evidence.task_id, evidence);
    }
  }
  return [...tasks.values()].map(item => ({ task_id: item.task_id, status: item.status,
    result_id: item.result_id ?? null, error_code: item.error_code ?? null }));
}
