import {Type} from "@earendil-works/pi-ai";
import {Check} from "typebox/value";
import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {BackendApiError} from "../backendClient.js";
import {orgCatalog} from "../business-context/orgCatalog.js";
import {publicTextProblem, receiptDelivery, readRuntimeDelivery} from "../runtime/delivery.js";
import {receiptRole} from "../runtime/control.js";
import {missingCatalogDefinitionAnswer} from "../runtime/queryDefinitions.js";
import {analysisCandidates} from "../analysis/bindings.js";
import {currentTurnMessages} from "../answerEvidence.js";
import {completeRecordedDates} from "../inquiry/availabilityReuse.js";

export {currentTurnMessages};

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
  capabilities: "我是智能问数助手，可以查询你有权限查看的银行指标、分析变化趋势，也可以解释已收录的指标口径。\n\n可以直接问“我行最近一个月的存款余额有什么变化？”\n\n想查其他数据，换成你关心的机构、时间和指标就行。",
  out_of_scope: "我可以帮你查询银行指标和解释指标口径。你想了解哪项指标？",
} as const;
function isFixedReplyType(value: unknown): value is keyof typeof fixedReplies {
  return typeof value === "string" && Object.hasOwn(fixedReplies, value);
}

export function isStandaloneReply(args: unknown): boolean {
  return args !== null && typeof args === "object" && "reply_type" in args &&
    (isFixedReplyType(args.reply_type) || args.reply_type === "export_previous_pdf" ||
      args.reply_type === "organization_scope" || args.reply_type === "metric_overview");
}

export const clarificationFields = {
  metric: "指标名称",
  organization: "机构或范围",
  period: "查询日期或期间",
  definition: "指标统计口径",
} as const;

/** 只有本轮目标日期的正式校验失败才说明月序越界，不能从模型正文推断原因。 */
export function invalidMonthOrdinal(message: AgentMessage): boolean {
  if (message.role !== "toolResult" || !message.isError) return false;
  const failure = message.details as {
    kind?: string; code?: string; validation_stage?: string;
    resolution?: {status?: string; metadata?: {reason?: string; invalid_month_ordinal?: unknown}};
  } | undefined;
  return failure?.kind === "inquiry_query_error" && failure.code === "ANALYSIS_DATE_UNRESOLVED" &&
    failure.validation_stage === "target_date" && failure.resolution?.status === "invalid" &&
    failure.resolution.metadata?.reason === "invalid_calendar" &&
    typeof failure.resolution.metadata.invalid_month_ordinal === "string";
}

const recoveryReplies = {
  incomplete: CONVERSATION_INCOMPLETE,
  period_confirmation: "请确认要查询的统计日期或起止期间。如果要比较多个时点，请分别列出日期。",
  catalog_gap: "本轮检索未能确认符合所问业务口径的正式指标，暂时无法给出完整结果。请补充指标全称或业务口径。",
  catalog_unavailable: "指标检索服务暂时不可用，本次未能核实所问指标。请稍后重试。",
  no_result: "本次未取得可用结果，请稍后重试。",
  guidance: fixedReplies.out_of_scope,
} as const;
export type ConversationRecovery = {
  toolCallId: string;
  reason: keyof typeof recoveryReplies | "route_correction" | "clarification" | "period_unresolved" | "date_coverage";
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
    Type.Literal("organization_scope"), Type.Literal("metric_overview"),
    Type.Literal("clarification"), Type.Literal("catalog_gap"), Type.Literal("business_explanation"),
    Type.Literal("export_previous_pdf"), Type.Literal("runtime_recovery"),
  ], {description: "前四类只用于普通对话。询问助手能力、使用方法或提问示例用capabilities。询问当前账号的数据权限或可查机构用organization_scope，了解已启用的指标种类、总数或示例用metric_overview。两者由系统读取正式目录，不传answer。需要用户补充条件用clarification；已检索无适用资料用catalog_gap；已读正式资料的解释用business_explanation。仅要求原样导出上一条回答为PDF时用export_previous_pdf，不传正文或标识。runtime_recovery由服务端使用。"}),
  org_names: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {
    minItems: 1, maxItems: 100, uniqueItems: true,
    description: "仅用于organization_scope。核实指定机构权限时填写用户所指的机构名称或别名，保留原称。泛问账号权限时省略，不能填入整份目录。",
  })),
  summary_only: Type.Optional(Type.Boolean({description: "目录问答只要数量、只说范围或不列名单时填 true；要具体机构名称或指标示例时省略。"})),
  missing: Type.Optional(Type.Array(Type.Union([
    Type.Literal("metric"), Type.Literal("organization"), Type.Literal("period"), Type.Literal("definition"),
  ]), {minItems: 1, maxItems: 4, description: "仅用于clarification。分步提供时按约定顺序列出尚缺条件，后续只问未给出的部分。"})),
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
    history_sources?: {tasks?: unknown[]};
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
    case "session_history_read":
      return details.status === "ok" && Boolean(details.history_sources?.tasks?.length);
    default:
      return false;
  }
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

/** 日期覆盖只能单独说明，不能替代取数或跳过已接纳的查询目标。 */
export function currentRecordedDates(messages: readonly AgentMessage[], request: AskMetricRequestContext): string[] | undefined {
  if (request.inquiryAdmission || request.timeOverride) return;
  const probes: unknown[] = [];
  for (const item of currentTurnMessages(messages)) {
    if (item.role !== "toolResult" || item.toolName === CONVERSATION_REPLY) continue;
    if (!item.isError && item.toolName === "metric_availability") {
      probes.push(item.details);
      continue;
    }
    if (item.isError) {
      const failure = item.details as {validation_stage?: string; code?: string} | undefined;
      // 首次查证前允许纠正未执行的参数。之后只有本地拒绝的期间变更不影响已核验范围。
      if (!probes.length && (!failure || (failure.validation_stage &&
          (failure.code === "INQUIRY_TARGET_INVALID" || failure.code === "ANALYSIS_DATE_UNRESOLVED")))) continue;
      if (item.toolName === "metric_availability" && failure?.validation_stage === "target_date" &&
          failure.code === "INQUIRY_TARGET_CHANGED") continue;
      return;
    } else if (probes.length || receiptRole(item) !== "preparation" ||
        ["metric_query", "topic_query", "analysis_read"].includes(item.toolName)) return;
  }
  return completeRecordedDates(probes, request.operationId);
}

// 目录字段只作普通文本，不能改变回答的 Markdown 结构。
function catalogText(name: string) {
  return name.trim().replace(/\s+/gu, " ").replace(/[\\`*_[\]<>|]/gu, "\\$&");
}

function organizationReply(request: AskMetricRequestContext, codes: string[], answer: string) {
  // 历史回读只复核本次回答涉及的机构，按 resolve-field 的单次上限分批。
  const scopes: string[][] = [];
  for (let i = 0; i < codes.length; i += 100) scopes.push(codes.slice(i, i + 100));
  const reply = delivery(answer, request);
  return {...reply, details: {...reply.details, reply_type: "organization_scope",
    history_sources: {tasks: [], organizationScopes: scopes}}};
}

/** 模型只选择要核实的对象，授权结论与展示名称都来自本轮正式目录。 */
async function organizationScope(request: AskMetricRequestContext, summaryOnly: boolean, orgNames?: string[], signal?: AbortSignal) {
  const catalog = await orgCatalog(request, signal);
  if (catalog.status === "temporary_error")
    return incompleteReply(request, "机构目录暂时不可用，未能核实当前账号的查询范围。", "ORG_CATALOG_UNAVAILABLE");
  const names = new Map(catalog.items.map(item => [item.code, catalogText(item.name)]));
  if (orgNames) {
    const unavailable = () => incompleteReply(request, "暂时无法核实所问机构的查询权限，请稍后重试。", "ORG_SCOPE_UNAVAILABLE");
    let resolved;
    try {
      resolved = await request.backend.resolveBusinessField("organization", orgNames, {signal});
    } catch (error) {
      // 401/403 交给统一鉴权处理，权限拒绝后不能回退到先前查询的机构。
      if (signal?.aborted || !(error instanceof BackendApiError) || [401, 403].includes(error.status)) throw error;
      return unavailable();
    }
    if (resolved.status === "temporary_error") return unavailable();
    if (resolved.status !== "resolved" || resolved.metadata?.resolution_source === "corrected") {
      const reply = delivery("未能准确识别所问机构，请提供机构全称或机构编码。", request);
      return {...reply, details: {...reply.details, reply_type: "clarification", missing: ["organization"]}};
    }
    const value = resolved.value;
    if (!Check(Type.Object({codes: Type.Array(Type.String(), {minItems: 1, uniqueItems: true})}), value) ||
        !value.codes.every(code => names.has(code))) return unavailable();
    const target = summaryOnly ? `所问的 **${value.codes.length}** 家机构` : value.codes.map(code => names.get(code)).join("、");
    return organizationReply(request, value.codes, `可以，当前账号有权查询${target}的数据。`);
  }
  const codes = [...names.keys()];
  const lines = [codes.length ? `当前账号可查询 **${codes.length}** 家机构的数据。` : "当前账号暂无可查询的已启用机构。"];
  if (codes.length && !summaryOnly) {
    const list = [...names.values()];
    for (let i = 0; i < list.length; i += 5) lines.push(list.slice(i, i + 5).join("、"));
    lines.push("具体指标在所选统计日是否有数据，以实际查询结果为准。");
  }
  return organizationReply(request, codes, lines.join("\n\n"));
}

async function metricOverview(request: AskMetricRequestContext, summaryOnly: boolean, signal?: AbortSignal) {
  const unavailable = () => incompleteReply(request, "指标目录暂时不可用，未能核实已启用的指标。", "METRIC_CATALOG_UNAVAILABLE");
  try {
    const {total, groups} = await request.backend.metricCatalogOverview({signal});
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(groups) ||
        groups.some(group => !Number.isSafeInteger(group.count) || group.count <= 0 ||
          !group.unit.trim() || !Array.isArray(group.examples) || !group.examples.length ||
          group.examples.some(item => !item.name.trim())) ||
        groups.reduce((sum, group) => sum + group.count, 0) !== total) return unavailable();
    const lines = [total ? `当前目录共启用 **${total}** 个指标。` : "当前目录暂无已启用的指标。"];
    if (total && !summaryOnly) {
      lines.push("以下按单位列出指标示例。", groups.map(group =>
        `- ${catalogText(group.unit)}（${group.count} 个） ${group.examples.map(item => catalogText(item.name)).join("、")}`).join("\n"));
    }
    if (total) lines.push("实际可查的数据取决于机构权限和统计日。你可以指定机构、指标和日期继续查询。");
    const reply = delivery(lines.join("\n\n"), request);
    return {...reply, details: {...reply.details, reply_type: "metric_overview"}};
  } catch (error) {
    if (signal?.aborted || (error instanceof BackendApiError && [401, 403].includes(error.status))) throw error;
    return unavailable();
  }
}

export function createConversationReplyTool(): AgentHarnessTool<AskMetricRequestContext, typeof replyParameters> {
  return {name: CONVERSATION_REPLY, label: "普通对话回答",
    description: "交付无需取数的普通回复或有依据的业务说明。整轮仅寒暄、致谢、询问助手能力或提出无关指令时，只传reply_type。夹带无关指令的业务问题仍使用业务工具处理，包括复述已授权的查询事实。需要用户补充条件时用clarification和missing。读到正式目录定义、业务知识或已授权任务状态后可用business_explanation和answer。已检索但无法确认适用资料时用catalog_gap。已有查询结果（含零行）通过正式证据交付。",
    parameters: replyParameters,
    execute: async (id, params, _update, request, _invocation, context) => {
      const type = params.reply_type;
      if (type === "organization_scope") return organizationScope(request, params.summary_only === true, params.org_names, context.abortSignal);
      if (type === "metric_overview") return metricOverview(request, params.summary_only === true, context.abortSignal);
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
        const fields = missing.map(field => clarificationFields[field]);
        const candidates = analysisCandidates(request);
        const choices = [...new Set((params.metric_choices ?? []).flatMap(ref => {
          const candidate = candidates.find(item => item.binding_ref === ref);
          return candidate && !publicTextProblem(candidate.name) ? [candidate.name] : [];
        }))];
        const question = fields.length > 1
          ? `可以分步提供。请先确认${fields[0]}，再提供${fields.slice(1).join("、")}。等条件补齐后再查询。`
          : missing[0] === "period" && currentTurnMessages(await request.turnMessages?.() ?? []).some(invalidMonthOrdinal)
            ? "所问的月份超出所属期间的范围，请确认要查询的月份。"
            : `请确认${fields[0]}。`;
        const answer = choices.length > 1 ? `${question} 已找到这些候选指标：${choices.join("、")}。` : question;
        const reply = delivery(answer, request);
        // 复用本轮已核验的候选，避免外部接入方从澄清正文猜测指标。
        const clarification = missing.length === 1 && missing[0] === "metric" && choices.length > 1
          ? {kind: "metric_choice", prompt: question, names: choices} : undefined;
        return {...reply, details: {...reply.details, reply_type: type, missing,
          ...(clarification ? {clarification} : {})}};
      }
      if (type === "runtime_recovery") {
        const recovery = request.conversationReplyRecovery;
        if (!recovery || recovery.toolCallId !== id)
          return replyNeedsEvidence("运行时收尾由服务端生成。请使用对应的业务工具或说明类型。");
        delete request.conversationReplyRecovery;
        if (recovery.reason === "route_correction") {
          // 这条回执仅指导同一轮继续使用工具，不构成交付或新的调查证据。
          return {
            content: [{type: "text", text: "这一步只需调用工具。依据本轮原问题、已授权上下文和现有回执处理业务要求，静默略过无关子请求。已有本轮取数回执用analysis_answer交付，历史结果先授权回读。相同失败参数不再提交，按原话修正不符的条件，原意仍不明确时用普通回复工具澄清。解释口径先读取正式资料。整轮只有闲聊或无关请求时选择对应的普通回复类型。"}],
            details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true},
          };
        }
        if (recovery.reason === "date_coverage")
          return coverageReply(await request.turnMessages?.() ?? [], request) ?? incompleteReply(request, CONVERSATION_INCOMPLETE);
        if (recovery.reason === "period_unresolved")
          return incompleteReply(request, "本次未能核实查询期间，取数未完成。可以按原问题重试。", "ANALYSIS_DATE_UNRESOLVED");
        if (recovery.reason === "no_result" || recovery.reason === "catalog_unavailable")
          return incompleteReply(request, recoveryReplies[recovery.reason]);
        if (recovery.reason === "clarification") {
          const fields = new Set(request.inquiryAdmission?.targets.flatMap(target =>
            target.pending.map(item => pendingClarificationFields[item.field])));
          return delivery(fields.size ? `请确认本次查询的${[...fields].join("、")}。` : CONVERSATION_INCOMPLETE, request);
        }
        return delivery(recoveryReplies[recovery.reason], request);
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
      if (catalogUnavailable) return incompleteReply(request, recoveryReplies.catalog_unavailable, "ANALYSIS_CATALOG_UNAVAILABLE");
      if (type === "catalog_gap") {
        if (turnReceipts.some(receipt => {
          const status = (receipt.details as {status?: string} | undefined)?.status;
          return !receipt.isError && (
            (receipt.toolName === "metric_search" && status === "succeeded") ||
            (receipt.toolName === "business_knowledge_search" && status === "ok")
          );
        }))
          return delivery(recoveryReplies.catalog_gap, request);
        return replyNeedsEvidence("请先检索正式指标或业务知识，再根据实际检索结果说明缺口。");
      }
      const supported = turnReceipts.some(businessReplySource) && params.answer?.trim();
      if (!supported || turnReceipts.some(item => item.toolName === "metric_availability" &&
          (item.details as {reused?: boolean} | undefined)?.reused)) {
        const coverage = coverageReply(messages, request);
        if (coverage) return coverage;
      }
      if (!supported)
        return replyNeedsEvidence("业务说明需要本轮读取的正式资料。请读取对应资料，或在缺少查询条件时选择澄清。");
      const answer = missingCatalogDefinitionAnswer(turnReceipts, supported) ?? supported;
      const problem = publicTextProblem(answer);
      if (problem) return replyNeedsEvidence(`${problem}。请根据正式资料说明，业务目标使用对应工具执行。`);
      return delivery(answer, request);
    },
  };
}

export function incompleteReply(request: AskMetricRequestContext, answer: string, errorCode?: string) {
  return {
    content: [{ type: "text" as const, text: answer }],
    terminate: true,
    details: {
      kind: "runtime_delivery",
      version: 1,
      operation_id: request.operationId,
      status: "delivered",
      outcome: "incomplete",
      source_call_ids: [],
      public_answer: answer,
      ...(errorCode ? { error_code: errorCode } : {}),
      history_sources: { tasks: [], organizationScopes: [] },
    },
  };
}

function coverageReply(messages: readonly AgentMessage[], request: AskMetricRequestContext) {
  const dates = currentRecordedDates(messages, request);
  if (!dates || dates.length > 1) return;
  if (!dates.length) return delivery("在所查机构范围内，该指标没有记录，无法提供数值或比较变化。", request);
  const day = dates[0];
  return delivery(`在所查机构范围内，该指标只查到 ${day} 这一天的记录，没有更早或更晚的统计日，无法比较两期变化。仅凭日期记录无法确认具体数值。`, request);
}

function delivery(answer: string, request: AskMetricRequestContext) {
  return {content: [{type: "text" as const, text: answer}],
    details: {kind: "conversation_reply", status: "answered", answer,
      history_sources: request.replyHistorySources ?? {tasks: [], organizationScopes: []}}, terminate: true};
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
