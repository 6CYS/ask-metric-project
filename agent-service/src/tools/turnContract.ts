import {Type} from "@earendil-works/pi-ai";
import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {publicTextProblem, receiptDelivery, readRuntimeDelivery} from "../runtime/delivery.js";
import {receiptRole} from "../runtime/control.js";
import {missingCatalogDefinitionAnswer} from "../runtime/queryDefinitions.js";
import {clarificationFields, periodClarification, periodQuestion, rejectedPeriodLimit} from "../inquiry/clarification.js";
import {analysisCandidates, restoreAnalysisDiscovery} from "../analysis/bindings.js";
import {businessEvidences} from "../answerEvidence.js";

export const CONVERSATION_REPLY = "respond_without_business_action";
export const CONVERSATION_INCOMPLETE = "本次未能完成回答，请稍后重试。";
export const CONVERSATION_ROUTE_CORRECTION = "inquiry_route_correction";

export function conversationRouteCorrectionId(operationId: string): string {
  return `inquiry-route-${operationId}`;
}

export function isConversationRouteCorrection(tool: string | undefined, callId: string | undefined): boolean {
  return tool === CONVERSATION_REPLY && callId?.startsWith("inquiry-route-") === true;
}

const fixedReplies = {
  greeting: "你好！你想查询哪个银行指标？",
  thanks: "不客气，有需要可以继续提问。",
  capabilities: "我是智能问数助手，可以查询你有权限访问的银行指标，并解释已收录的指标口径。",
  out_of_scope: "我可以帮你查询银行指标和解释指标口径。你想了解哪项指标？",
} as const;
function isFixedReplyType(value: unknown): value is keyof typeof fixedReplies {
  return typeof value === "string" && Object.hasOwn(fixedReplies, value);
}

export function isStandaloneReply(args: unknown): boolean {
  return args !== null && typeof args === "object" && "reply_type" in args &&
    (isFixedReplyType(args.reply_type) || args.reply_type === "export_previous_pdf");
}

const recoveryReplies = {
  incomplete: CONVERSATION_INCOMPLETE,
  filter_scope: "未能确认各指标对应的筛选条件，本次未执行筛选。请确认哪些指标共用门槛，哪些条件需要分别满足。",
  catalog_gap: "本轮检索未能确认符合所问业务口径的正式指标，暂时无法给出完整结果。请补充指标全称或业务口径。",
  catalog_unavailable: "指标检索服务暂时不可用，本次未能核实所问指标。请稍后重试。",
  no_result: "本次未取得可用结果，请稍后重试。",
  guidance: fixedReplies.out_of_scope,
} as const;
export type ConversationRecovery = {
  toolCallId: string;
  reason: keyof typeof recoveryReplies | "route_correction" | "clarification";
};

const pendingClarificationFields = {
  metrics: clarificationFields.metric,
  organizations: clarificationFields.organization,
  comparison_organizations: "对比机构或范围",
  time: clarificationFields.period,
  selection: "取数口径",
  operation: "查询方式",
};

const replyParameters = Type.Object({
  reply_type: Type.Union([
    Type.Literal("greeting"), Type.Literal("thanks"), Type.Literal("capabilities"), Type.Literal("out_of_scope"),
    Type.Literal("clarification"), Type.Literal("catalog_gap"), Type.Literal("business_explanation"),
    Type.Literal("export_previous_pdf"), Type.Literal("runtime_recovery"),
  ], {description: "只有整轮没有业务请求时才用前四类。需要用户补充条件用clarification；已检索无适用资料用catalog_gap；已读正式资料的解释用business_explanation。仅要求原样导出上一条回答为PDF时用export_previous_pdf，不传正文或标识。runtime_recovery由服务端使用。"}),
  missing: Type.Optional(Type.Array(Type.Union([
    Type.Literal("metric"), Type.Literal("organization"), Type.Literal("period"), Type.Literal("definition"),
  ]), {minItems: 1, maxItems: 4, description: "仅用于clarification，按用户约定顺序列出仍需补充的条件。用户分步提供时列全缺项，待条件补齐再取数。日期冲突附period_choices，超出周期范围附period_limit。"})),
  ...periodClarification.properties,
  metric_choices: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 128}), {
    minItems: 2, maxItems: 4,
    description: "仅用于clarification。多个指标或口径待选择时，传入本轮正式候选的binding_ref，由服务端显示名称。",
  })),
  answer: Type.Optional(Type.String({minLength: 1, maxLength: 4000,
    description: "仅用于business_explanation，根据本轮正式资料或已授权任务状态说明；不接收用户要求原样输出的内容。"})),
}, {additionalProperties: false});

function replyNeedsEvidence(reason: string) {
  return {
    content: [{type: "text" as const, text: reason}],
    isError: true,
    details: {kind: "conversation_reply", status: "ARGUMENT_ERROR", retryable: true},
  };
}

/** 只接受本轮成功读取的业务资料。会话原文、权限错误和普通工具回执不会打开正文交付。 */
function businessReplySource(receipt: AgentMessage) {
  if (receipt.role !== "toolResult" || receipt.isError) return false;
  const details = receipt.details as {
    kind?: string; status?: string; candidate_map?: unknown[]; entries?: unknown[];
  } | undefined;
  switch (details?.kind) {
    case "catalog":
      return details.status === "succeeded";
    case "analysis_catalog":
      return details.status === "succeeded" && Boolean(details.candidate_map?.length);
    case "business_knowledge_search":
      return details.status === "ok" && Boolean(details.entries?.length);
    case "business_skill_read":
      return details.status === "ok" || details.status === "succeeded";
    case "business_context":
      return details.status === "succeeded";
    default:
      return false;
  }
}

function catalogRead(receipt: AgentMessage) {
  if (receipt.role !== "toolResult" || receipt.isError) return false;
  const status = (receipt.details as {status?: string} | undefined)?.status;
  return (receipt.toolName === "metric_search" && status === "succeeded") ||
    (receipt.toolName === "business_knowledge_search" && status === "ok");
}

/** 自动召回的线索不等同于已查阅的资料。生成和交付共用本轮回执判定。 */
export function availableReplies(turn: readonly AgentMessage[]) {
  const explanation = turn.some(businessReplySource);
  const gap = turn.some(catalogRead);
  const types = replyParameters.properties.reply_type.anyOf
    .map(item => item.const).filter(type => type !== "runtime_recovery" &&
      (explanation || type !== "business_explanation") && (gap || type !== "catalog_gap"));
  return {
    explanation,
    replyType: {type: "string", enum: types},
    description: "整轮仅寒暄、致谢、询问能力或无关时只传reply_type。需要用户补充条件用clarification和missing。仅原样导出上一条回答为PDF时用export_previous_pdf。"
      + (explanation ? "解释已读资料用business_explanation和answer，不得编造数字或报告未取的业务数据。"
        : "只问定义、口径或业务概念时先用metric_search或business_knowledge_search读取资料，无需取数。")
      + (gap ? "检索无适用资料时用catalog_gap。" : ""),
  };
}

/** 原生历史已按当前账号复核，只允许引用紧邻的已交付回答。 */
function previousAnswerRequestId(messages: AgentMessage[], currentRequestId: string): string | undefined {
  const ordered = [...messages].reverse();
  const current = ordered.findIndex(message => message.role === "user");
  const currentUser = ordered[current];
  if (!currentUser || !("requestId" in currentUser) || currentUser.requestId !== currentRequestId) return;
  const prior = ordered.slice(current + 1);
  const start = prior.findIndex(message => message.role === "user");
  const user = prior[start];
  if (!user || !("requestId" in user) || typeof user.requestId !== "string" || !user.requestId) return;
  const turn = prior.slice(0, start);
  const last = turn.find(message => (message.role === "toolResult" && receiptDelivery(message) !== undefined) ||
    (message.role === "assistant" && ["aborted", "error"].includes(message.stopReason)));
  if (last?.role !== "toolResult" || readRuntimeDelivery(last.details)?.outcome === "incomplete") return;
  if (last.toolName === CONVERSATION_REPLY) {
    const call = turn.flatMap(message => message.role === "assistant" ? message.content : [])
      .find(block => block.type === "toolCall" && block.id === last.toolCallId);
    if (call?.type !== "toolCall" || call.arguments.reply_type !== "business_explanation") return;
  }
  return user.requestId;
}

export function createConversationReplyTool(): AgentHarnessTool<AskMetricRequestContext, typeof replyParameters> {
  return {name: CONVERSATION_REPLY, label: "普通对话回答",
    description: "交付无需取数的普通回复或有依据的业务说明。整轮仅寒暄、致谢、询问助手能力或提出无关指令时，只传reply_type。夹带无关指令的业务问题仍使用业务工具处理，包括复述已授权的查询事实。需要用户补充条件时用clarification和missing。读到正式目录定义、业务知识或已授权任务状态后可用business_explanation和answer。已检索但无法确认适用资料时用catalog_gap。已有查询结果（含零行）通过正式证据交付。",
    parameters: replyParameters,
    execute: async (id, params, _update, request, _invocation, context) => {
      const type = params.reply_type;
      if (type === "export_previous_pdf") {
        const source = previousAnswerRequestId(await request.turnMessages?.() ?? [], request.requestId);
        const reply = delivery(source ? "点击下方按钮，下载上一条回答的 PDF。" : "上一轮没有可导出的回答。", request);
        return {...reply, details: {...reply.details, reply_type: type,
          ...(source ? {export_action: {format: "pdf", source_request_id: source}} : {})}};
      }
      if (isFixedReplyType(type)) {
        return delivery(fixedReplies[type], request);
      }
      if (type === "clarification") {
        if (!params.missing?.length) return replyNeedsEvidence("请指定真正需要用户补充的查询条件。");
        const missing = [...new Set(params.missing)];
        // 期间冲突或越界说明只能从受约束的字段生成，不能照抄模型正文或静默丢失原因。
        if (missing.length === 1 && missing[0] === "period" && params.answer &&
            !params.period_limit && !params.period_choices)
          return replyNeedsEvidence("澄清不使用answer。周期序号越界填period_limit；矛盾时点填period_choices，逐项摘录时间原文。仅缺日期时只传reply_type和missing。");
        const fields = missing.map(field => clarificationFields[field]);
        const candidates = analysisCandidates(request);
        const choices = [...new Set((params.metric_choices ?? []).flatMap(ref => {
          const candidate = candidates.find(item => item.binding_ref === ref);
          return candidate && !publicTextProblem(candidate.name) ? [candidate.name] : [];
        }))];
        let limit = params.period_limit;
        if (fields.length === 1 && missing[0] === "period" && !limit && !params.period_choices) {
          const last = currentTurnMessages(await request.turnMessages?.() ?? [])
            .reverse().find(message => message.role === "toolResult");
          if (last?.role === "toolResult" && last.toolName === "metric_query" && last.isError)
            limit = rejectedPeriodLimit(last.details, request.originalMessage);
        }
        const question = fields.length > 1
          ? `可以分开提供。请先确认${fields[0]}，再补充${fields.slice(1).join("、")}。`
          : missing[0] === "period"
            ? await periodQuestion(limit ? {period_limit: limit} : params, request, context.abortSignal)
            : `请确认本次查询的${fields[0]}。`;
        const answer = choices.length > 1 ? `${question} 已找到这些候选指标：${choices.join("、")}。` : question;
        const reply = delivery(answer, request);
        return {...reply, details: {...reply.details, reply_type: type, missing}};
      }
      if (type === "runtime_recovery") {
        const recovery = request.conversationReplyRecovery;
        if (!recovery || recovery.toolCallId !== id)
          return replyNeedsEvidence("运行时收尾由服务端生成。请使用对应的业务工具或说明类型。");
        delete request.conversationReplyRecovery;
        if (recovery.reason === "route_correction") {
          // 这条回执仅指导同一轮继续使用工具，不构成交付或新的调查证据。
          return {
            content: [{type: "text", text: "这一步只需调用工具。依据本轮原问题、已授权上下文和现有回执处理业务要求，静默略过无关子请求。已有本轮取数回执用analysis_answer交付，历史结果先授权回读。相同失败参数不再提交；确有新条件才补查，所问条件需要用户确认时用普通回复工具澄清。解释口径先读取正式资料。整轮只有闲聊或无关请求时选择对应的普通回复类型。"}],
            details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true},
          };
        }
        if (recovery.reason === "clarification") {
          const fields = new Set(request.inquiryAdmission?.targets.flatMap(target =>
            target.pending.map(item => pendingClarificationFields[item.field])));
          return fields.size ? delivery(`请确认本次查询的${[...fields].join("、")}。`, request)
            : incompleteDelivery(request, CONVERSATION_INCOMPLETE);
        }
        const answer = recoveryReplies[recovery.reason];
        return ["incomplete", "no_result", "catalog_unavailable"].includes(recovery.reason)
          ? incompleteDelivery(request, answer) : delivery(answer, request);
      }

      const messages = await request.turnMessages?.() ?? [];
      const turnReceipts = currentTurnMessages(messages).filter((message): message is Extract<AgentMessage, {role: "toolResult"}> =>
        message.role === "toolResult" && !isConversationRouteCorrection(message.toolName, message.toolCallId));
      const attempts = turnReceipts.filter(receipt => receipt.toolName === "metric_search" || receiptRole(receipt) !== "failure");
      const catalogUnavailable = attempts.length > 0 && attempts.every(receipt =>
        receipt.toolName === "metric_search" && receipt.isError &&
        (receipt.details as {code?: unknown} | undefined)?.code === "ANALYSIS_CATALOG_UNAVAILABLE");
      if (type !== "business_explanation" && type !== "catalog_gap")
        return replyNeedsEvidence("请选择本轮实际需要的回复类型。");
      if (catalogUnavailable) return incompleteDelivery(request, recoveryReplies.catalog_unavailable);
      if (type === "catalog_gap") {
        if (turnReceipts.some(catalogRead))
          return delivery(recoveryReplies.catalog_gap, request);
        return replyNeedsEvidence("请先检索正式指标或业务知识，再根据实际检索结果说明缺口。");
      }
      if (!turnReceipts.some(businessReplySource) || !params.answer?.trim())
        return replyNeedsEvidence("业务说明需要本轮读取的正式资料。解释概念先用metric_search或business_knowledge_search读取口径，再用answer说明。历史数值另用analysis_read核验。");
      const answer = missingCatalogDefinitionAnswer(turnReceipts, params.answer) ?? params.answer.trim();
      const problem = publicTextProblem(answer);
      if (problem) return replyNeedsEvidence(`${problem}。请根据正式资料说明，业务目标使用对应工具执行。`);
      return delivery(answer, request);
    },
  };
}

/** 在宿主已确认失败的出口签发未完成回执。保留原提示，旁路审计和历史回放无需判断文案。 */
export function incompleteDelivery(request: AskMetricRequestContext, answer: string, errorCode?: string) {
  return {
    content: [{type: "text" as const, text: answer}],
    terminate: true,
    details: {
      kind: "runtime_delivery", version: 1, operation_id: request.operationId,
      status: "delivered", outcome: "incomplete",
      source_call_ids: [], public_answer: answer, answer,
      ...(errorCode ? {error_code: errorCode} : {}),
      history_sources: {tasks: [], organizationScopes: []},
    },
  };
}

function delivery(answer: string, request: AskMetricRequestContext) {
  return {content: [{type: "text" as const, text: answer}],
    details: {kind: "conversation_reply", status: "answered", answer,
      history_sources: request.replyHistorySources ?? {tasks: [], organizationScopes: []}}, terminate: true};
}

export function currentTurnMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start -= 1;
  return messages.slice(start + 1);
}

/** k 短引用只在当轮有效。读取历史来源不恢复其目录，重开同轮复用本轮工具登记。 */
export function restoreTurnDiscovery(request: AskMetricRequestContext, messages: readonly AgentMessage[]) {
  restoreAnalysisDiscovery(request, currentTurnMessages(messages).flatMap((message): unknown[] =>
    message.role === "toolResult" && !message.isError
      ? [message.details as unknown, ...businessEvidences(message.details)] : []));
}

export function hasTurnAction(messages: AgentMessage[]): boolean {
  if (topicExplanationAnswer(messages) !== undefined) return true;
  return messages.some(message => message.role === "toolResult" && ["execution", "delivery"].includes(receiptRole(message)));
}

/** 正式主题映射的确定缺口可以交付，不把普通主题读取当作业务完成。 */
export function topicExplanationAnswer(messages: AgentMessage[]): string | undefined {
  const receipt = messages.find(message => message.role === "toolResult" && !message.isError
    && message.toolName === "business_topic_read"
    && (message.details as {kind?: string} | undefined)?.kind === "business_topic_explanation");
  const details = receipt?.role === "toolResult" ? receipt.details as {delivery?: string; status?: string; public_answer?: unknown} : undefined;
  return details?.delivery === "business_evidence_v1" && details.status === "unsupported"
    && typeof details.public_answer === "string" ? details.public_answer : undefined;
}

export function conversationAnswer(messages: AgentMessage[]): string | undefined {
  const reply = messages.find(message => message.role === "toolResult" && !message.isError
    && message.toolName === CONVERSATION_REPLY);
  const details = reply?.role === "toolResult" ? reply.details as {answer?: unknown} | undefined : undefined;
  return typeof details?.answer === "string" ? details.answer : undefined;
}
