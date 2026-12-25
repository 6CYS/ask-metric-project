import {isDeepStrictEqual} from "node:util";
import { calculateScope, calculationSchema, resolveOperands, scopeFacts, scopeOperation, type Calculation } from "../business-context/organizationSet.js";
import {Type, type Static} from "@earendil-works/pi-ai";
import {Check} from "typebox/value";
import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {BackendApiError} from "../backendClient.js";
import {hasInputEvidence, normalizeInputEvidence} from "../business-context/inputEvidence.js";
import {businessDate} from "../business-context/resolvers.js";
import {orgCatalog, type OrgCatalogItem} from "../business-context/orgCatalog.js";
import {resolveNamedOrganizations, type CheckedOrganizations} from "../business-context/organizationResolution.js";
import {publicTextProblem, receiptDelivery, readRuntimeDelivery} from "../runtime/delivery.js";
import {receiptRole} from "../runtime/control.js";
import {missingCatalogDefinitionAnswer} from "../runtime/queryDefinitions.js";
import {analysisCandidates} from "../analysis/bindings.js";
import {currentTurnEvidence, currentTurnMessages} from "../answerEvidence.js";
import {completeRecordedDates} from "../inquiry/availabilityReuse.js";
import {catalogText, catalogLimit, DISCOVERY_READ, discover, discoveryFacts, exampleReferences, metricReference, metricRequest, preparedDiscovery, validRequest,
  type Discovery, type MetricRequest} from "../inquiry/discovery.js";

export {currentTurnMessages};

export const CONVERSATION_REPLY = "respond_without_business_action";
export const CONVERSATION_INCOMPLETE = "本次未能完成回答，请稍后重试。";
export const ORGANIZATION_CHECK = "organization_check";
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
export function isFixedReplyType(value: unknown): value is keyof typeof fixedReplies {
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

export const calendarCorrection =
  "已有期间原话，尚未完成换算。保留原目标重试同一查询，专题用time，普通取数用target_change.time。"
  + "expression只摘录用户的完整时间短语，保留原有截止日，不抄整句。检查calendar是否超出businessDate。"
  + "若推算的期末尚未到来，去掉该换算，只提交原期间expression由服务端解析，不擅改起止日。"
  + "其他自然周期用unit和count，指定截止日加end，排除截止日所属周期才加include_current:false，其他范围用start和end。不能改查最新或要求用户重复已给条件。";

/** 未识别的时间表达可以重新换算，与非法日期和缺少边界分开处理。 */
export function needsCalendarConversion(message?: AgentMessage) {
  if (message?.role !== "toolResult" || !message.isError) return false;
  const failure = message.details as {
    code?:string; resolution?:{metadata?:{reason?:string}};
  } | undefined;
  return failure?.code === "ANALYSIS_DATE_UNRESOLVED" &&
    ["unsupported_expression", "invalid_conversion"].includes(failure.resolution?.metadata?.reason ?? "");
}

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
  discovery_timeout: "已读取目录，模型响应超时，未能生成可展示的范围说明。请重试。",
  method_unconfirmed: "本轮只读取了分析方法，未能确认可直接交付的说明，也未核实机构权限或业务数据。",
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
  ], {description: "前四类只用于普通对话。权限用organization_scope，同时问哪些数据须附metric_request。指标目录用metric_overview。先取依据，再按回执组织回答。需要补充条件时用clarification和missing。正式资料解释用business_explanation，无适用资料用catalog_gap。业务数值须有正式查询证据。导出上一条回答为PDF用export_previous_pdf，不传正文或标识。runtime_recovery由服务端使用。"}),
  metric_request: Type.Optional(metricRequest),
  scope_operation: Type.Optional(scopeOperation),
  org_scope: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("named"), Type.Literal("exclude"), Type.Literal("previous"), Type.Literal("exclude_previous"),
    Type.Literal("complete_previous"), Type.Literal("confirmed_previous"), Type.Literal("add_previous")], {
    description: "权限范围，泛问全量all，点名named或从全量排除exclude时传org_names原称。上轮完整范围用previous，继续排除exclude_previous、追加add_previous。仅取上轮点名已确认对象用confirmed_previous，用户明确补唯一缺口用complete_previous加一个原称或编码。",
  })),
  org_names: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {
    minItems: 1, maxItems: 100, uniqueItems: true,
    description: "用户已提及的机构即使不在参考清单也必须填原称。权限咨询用organization_scope。指标问数中机构称呼无法确认时，先用clarification和missing=[\"organization\"]提交org_names原称核实，不传answer。",
  })),
  org_context_names: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {
    minItems: 1, maxItems: 100, uniqueItems: true,
    description: "只填本轮用户原文中仅作背景的机构原称。上轮提过、本轮没有出现的机构不传。",
  })),
  summary_only: Type.Optional(Type.Boolean({description: "本轮只要汇总或不列名单时填 true。包含关系仍需直接回答，不沿用上轮只报数量的要求。"})),
  missing: Type.Optional(Type.Array(Type.Union([
    Type.Literal("metric"), Type.Literal("organization"), Type.Literal("period"), Type.Literal("definition"),
  ]), {minItems: 1, maxItems: 4, description: "仅用于clarification。只列必须由用户确认的条件；委托分析时可自行选取的观察指标、评价方法不算缺项。分步提供时按约定顺序列出尚缺条件，后续只问未给出的部分。"})),
  metric_choices: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 128}), {
    minItems: 2, maxItems: 4,
    description: "仅用于clarification。多个指标或口径待选择时，传入本轮正式候选的binding_ref，由服务端显示名称。",
  })),
  clarification_request: Type.Optional(Type.String({minLength: 1, maxLength: 1000,
    description: "仅在机构待确认时填写。用自然语言向用户提出补充信息的请求，问句或陈述句均可。"})),
  answer: Type.Optional(Type.String({minLength: 1, maxLength: 4000,
    description: "首次核实机构不传answer，收到organization_check后再结合上下文澄清。business_explanation根据本轮正式资料或已授权任务状态说明，不接收用户要求原样输出的内容。取得核实结果后直接用自然语言回答，数字与名单以回执为准，不使用占位符。"})),
}, {additionalProperties: false});

function replyNeedsEvidence(reason: string, stage?: "prerequisite" | "calendar_conversion") {
  return {
    content: [{type: "text" as const, text: reason}],
    isError: true,
    details: {kind: "conversation_reply", status: "ARGUMENT_ERROR", retryable: true, ...(stage ? {validation_stage: stage} : {})},
  };
}

function reviseConversationDraft(draft: string) {
  const code = publicTextProblem(draft) || /\{\{|\}\}/u.test(draft)
    ? "CONVERSATION_MARKUP" : "CONVERSATION_VALUE";
  const retry = replyNeedsEvidence(JSON.stringify({
    action:"revise_answer", code,
    instruction: code === "CONVERSATION_MARKUP"
      ? "去除内部标记和未展开的引用，保留有效说明或澄清问题，重新提交完整正文。"
      : "保留有效说明或澄清问题，删去没有依据的业务数值。要回答实际数值请先正式查询。",
  }));
  return {...retry, details:{...retry.details, error_code:code}};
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

// 检索词、相似建议以及模型入参均不能为数值背书。目录仅复用本轮正式候选的说明与口径。
function definitionTexts(receipt: Extract<AgentMessage,{role:"toolResult"}>): string[] {
  if (!businessReplySource(receipt)) return [];
  const detail = receipt.details as {kind:string; candidate_map?:unknown[]; entries?:unknown[]; linked_catalog?:{items?:unknown[]}};
  const descriptions = (items: unknown[] | undefined) => !Array.isArray(items) ? [] : items.flatMap(raw => {
    const item = raw as {match_type?:string;binding_ref?:string;description?:unknown;explanation?:unknown};
    if (!item?.binding_ref || item.match_type === "semantic") return [];
    return [item.description,item.explanation].filter((value):value is string=>typeof value === "string");
  });
  if (detail.kind === "analysis_catalog") return descriptions(detail.candidate_map);
  if (detail.kind === "business_knowledge_search") {
    const texts = Array.isArray(detail.entries) ? detail.entries.flatMap(entry => {
      const text = (entry as {text?: unknown})?.text;
      return typeof text === "string" ? [text] : [];
    }) : [];
    return [...texts, ...descriptions(detail.linked_catalog?.items)];
  }
  if (!["catalog","business_skill_read"].includes(detail.kind)) return [];
  return receipt.content.flatMap(part=>part.type==="text"?[part.text]:[]);
}

export function consultationDefinitions(messages: AgentMessage[]) {
  return currentTurnMessages(messages).flatMap(m => m.role === "toolResult" &&
    ["business_knowledge_search", "metric_search"].includes(m.toolName) ? definitionTexts(m) : [])
    .filter(text => text.trim());
}

/** 数量相同不代表同一事实。带金额或比例的口径解释须由模型明确选择说明类型，不能自动认定为门槛。 */
export function canExplainFromSources(messages: AgentMessage[], answer: string) {
  return messages.every(m => m.role === "toolResult" && !m.isError &&
    ["business_knowledge_search", "metric_search"].includes(m.toolName)) &&
    consultationDefinitions(messages).length > 0 && !consultationProblem(answer);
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

// 目录展示与记录覆盖共用同一份已授权身份。

// 准备回执只提供本轮已核实的事实。最后的 conversation_reply 才是可见回答。
export const ORGANIZATION_SCOPE_READ = "organization_scope_read";
const scopeHistory = Type.Object({
  membership_codes: Type.Optional(Type.Array(Type.String({minLength: 1}), {minItems: 1})),
  organizationScopes: Type.Array(Type.Array(Type.String(), {minItems: 1})),
  excluded: Type.Optional(Type.Array(Type.String(), {minItems: 1, maxItems: 1000})),
  calculation: Type.Optional(calculationSchema),
});
const previousScope = Type.Object({
  kind: Type.Literal("conversation_reply"), status: Type.Literal("answered"),
  reply_type: Type.Literal("organization_scope"), history_sources: scopeHistory,
});
const scopeResult = Type.Object({
  kind: Type.Literal(ORGANIZATION_SCOPE_READ), operation_id: Type.String(), scope: Type.String(),
  summary_only: Type.Boolean(), history_sources: scopeHistory,
});
const pendingScope = Type.Object({
  kind: Type.Literal(ORGANIZATION_CHECK), operation_id: Type.String(), scope: Type.String(),
  summary_only: Type.Boolean(), history_sources: scopeHistory,
  pending: Type.Array(Type.Object({index: Type.Integer({minimum:0}),status: Type.String(),excerpt: Type.Optional(Type.String())})),
});

const partialSelection = Type.Object({
  kind: Type.Literal("conversation_reply"),
  status: Type.Literal("answered"),
  reply_type: Type.Literal("clarification"),
  history_sources: scopeHistory,
  organization_selection: Type.Object({
    codes: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
    pending: pendingScope.properties.pending,
    metric_request: Type.Optional(metricRequest),
  }),
});
function organizationCheckTool(name: string) {
  return name === CONVERSATION_REPLY || name === "metric_availability";
}

export function partialOrganizations(messages: AgentMessage[], operationId?: string) {
  for (const m of currentTurnMessages(messages).reverse()) {
    if (
      m.role !== "toolResult" ||
      !organizationCheckTool(m.toolName) ||
      m.isError ||
      !Check(pendingScope, m.details)
    )
      continue;
    if (operationId && m.details.operation_id !== operationId) continue;
    if (
      m.details.scope !== "named" ||
      m.details.summary_only ||
      !m.details.history_sources.organizationScopes.length
    )
      return;
    return m.details;
  }
}
// 只有正式交付绑定了同一份目录来源才能跨轮复用。单独取过目录或取数失败都不构成已回答的范围。
function deliveredDiscovery(previous: AgentMessage[]) {
  const last = [...previous].reverse().find(m => m.role === "toolResult");
  if (last?.role !== "toolResult" || last.isError || !receiptDelivery(last)) return;
  const report = last.details as {kind?: string; status?: string; discovery_sources?: unknown} | undefined;
  if (report?.kind !== "business_report" || report.status !== "succeeded" || !report.discovery_sources) return;
  const proof = preparedDiscovery(previous);
  if (proof?.scope && isDeepStrictEqual(proof.history_sources, report.discovery_sources)) return proof;
}

export function previousPartialSelection(previous: AgentMessage[]) {
  const proof = deliveredDiscovery(previous);
  if (proof?.scope === "named" && proof.pending.length)
    return {codes:proof.history_sources.organizationScopes.flat(),pending:proof.pending,metric_request:proof.request};
  const last = [...previous].reverse().find((m) => m.role === "toolResult");
  if (
    last?.role !== "toolResult" ||
    last.isError ||
    last.toolName !== CONVERSATION_REPLY ||
    !Check(partialSelection, last.details)
  )
    return;
  const selected = last.details.organization_selection;
  const authorized = new Set(last.details.history_sources.organizationScopes.flat());
  if (!selected.pending.length || !selected.codes.every((code) => authorized.has(code))) return;
  return selected;
}

/** 只认紧邻一轮且已按当前账号复核的最终权限答复，不从正文或更早轮次推测。 */
export function previousOrganizationScope(previous: AgentMessage[]) {
  const last = [...previous].reverse().find((m) => m.role === "toolResult");
  if (last?.role !== "toolResult" || last.isError || receiptDelivery(last) === undefined) return;
  const details: unknown =
    last?.role === "toolResult" && last.toolName === CONVERSATION_REPLY ? last.details : undefined;
  const discovery = deliveredDiscovery(previous);
  const sources = Check(previousScope, details) ? details.history_sources
    : discovery && !discovery.pending.length ? discovery.history_sources : undefined;
  if (!sources) return;
  return {
    codes: sources.organizationScopes.flat(),
    excluded: sources.excluded ?? [],
    calculation: sources.calculation,
  };
}

// h1 永远是紧邻一轮。缺席、撤权或失败的轮次不压缩编号，也不穿透到更早集合。
export function organizationSets(previousTurns: AgentMessage[][]) {
  const sets = new Map<string, string[]>();
  previousTurns.slice(-3).reverse().forEach((messages, index) => {
    const ref = "h" + (index + 1) + ".";
    const full = previousOrganizationScope(messages);
    const partial = previousPartialSelection(messages);
    if (partial?.codes.length) sets.set(ref + "confirmed", partial.codes);
    if (!full) return;
    sets.set(ref + "result", full.codes);
    if (full.excluded.length) sets.set(ref + "excluded", full.excluded);
    if (full.calculation) sets.set(ref + "base", full.calculation.left);
  });
  return sets;
}

function priorSets(messages: AgentMessage[]) {
  const turns: AgentMessage[][] = [];
  for (const m of messages) {
    if (m.role === "user") turns.push([]);
    turns.at(-1)?.push(m);
  }
  return organizationSets(turns.slice(0, -1));
}

function scopeSources(codes: string[], excluded: string[], calculation?: Calculation, membershipCodes?: string[]) {
  // 历史回读按 resolve-field 的单次上限分批复核，汇总数量也须绑定同一范围。
  const scopes: string[][] = [];
  for (let i = 0; i < codes.length; i += 100) scopes.push(codes.slice(i, i + 100));
  // 排除对象也要参与历史鉴权，但不能混入后续追问沿用的结果集。
  return {tasks: [], organizationScopes: scopes, ...(excluded.length ? {excluded} : {}),
    ...(calculation ? {calculation} : {}), ...(membershipCodes?.length ? {membership_codes: membershipCodes} : {})};
}

const organizationGaps = {
  not_found: "当前名称未匹配到机构。",
  ambiguous: "当前称呼不能唯一确定机构。",
  needs_confirmation: "机构身份仍需用户确认，不能自行采纳相似名称。",
  missing: "尚未取得可以核实的机构名称或范围，请用户明确所指对象。",
};

function unresolvedName(status: string | undefined): status is Exclude<keyof typeof organizationGaps, "missing"> {
  return !!status && status !== "missing" && Object.hasOwn(organizationGaps, status);
}

/** 只交付已核实的点名对象和待确认原称。排除集合未完整时不能提前计算剩余名单。 */
function pendingOrganization(request: AskMetricRequestContext, status: keyof typeof organizationGaps,
  result?: CheckedOrganizations, scope = "named", summaryOnly = false) {
  const codes = result?.confirmed.codes ?? [];
  const display = scope === "named" && !summaryOnly && codes.length > 0;
  const sources = scopeSources(scope === "named" ? codes : [], scope === "named" ? [] : codes);
  const facts = {resolution_status: status, missing: ["organization"], permission_verified: false,
    ...(codes.length ? {partial: true} : {}),
    ...(display ? {confirmed_organizations: result?.confirmed.names.map(catalogText)} : {}),
    ...(result ? {pending: result.pending, scope, summary_only: summaryOnly} : {}),
    instruction: (display ? "直接说明已核实机构和待确认原称。问哪些数据可继续metric_overview，逐家独立数值可继续正式取数。机构可查不代表指标有数据。" :
      codes.length ? "范围尚不完整，不列名、不报数量。" : "") +
      organizationGaps[status] + '用clarification和missing=["organization"]答复。answer结合用户的具体问题，解释本次核实的结果和局限。' +
      "一并提出有用的下一步。若上轮已追问过名称，可主动提议列出可查机构，避免只替换名称重复上次回复。" +
      "核对名称只需机构全称或机构编码。不要猜测或举例其他机构。不能断言未确认的机构不存在、有权、无权或不在可查范围内。"};
  return {content: [{type: "text" as const, text: JSON.stringify(facts)}],
    details: {kind: ORGANIZATION_CHECK, operation_id: request.operationId, resolution_status: status,
      ...(result ? {pending: result.pending, scope, summary_only: summaryOnly, history_sources: sources} : {})}};
}

function isClarificationCorrection(message: AgentMessage, operationId?: string) {
  if (message.role !== "toolResult" || message.toolName !== CONVERSATION_REPLY) return false;
  const details = message.details as {error_code?: string; operation_id?: string} | undefined;
  return details?.error_code === "ORG_CLARIFICATION_DRAFT" && (!operationId || details.operation_id === operationId);
}

/** 已按原问核实的缺项保留到本轮澄清。普通查询的参数错误仅在最近一次失败时提示，可继续修正。 */
export function organizationConfirmationSource(messages: AgentMessage[], operationId?: string) {
  const current = currentTurnMessages(messages).reverse();
  for (const m of current) {
    if (m.role !== "toolResult" || m.isError || !organizationCheckTool(m.toolName)) continue;
    const d = m.details as {kind?: string; operation_id?: string; resolution_status?: string} | undefined;
    if (d?.kind === ORGANIZATION_CHECK && (!operationId || d.operation_id === operationId) &&
        (d.resolution_status === "missing" || unresolvedName(d.resolution_status))) return ORGANIZATION_CHECK;
  }
  const last = current.find(m => m.role === "toolResult" && !isConversationRouteCorrection(m.toolName, m.toolCallId) &&
    !isClarificationCorrection(m, operationId));
  if (last?.role !== "toolResult" || !last.isError) return;
  const d = last.details as {kind?: string; code?: string; resolution_status?: string} | undefined;
  if (d?.kind === "inquiry_query_error" && d.code === "ANALYSIS_SCOPE_UNRESOLVED" &&
      unresolvedName(d.resolution_status)) return d.kind;
}

async function checkOrganization(request: AskMetricRequestContext, names: string[], signal?: AbortSignal) {
  const mismatch = () => replyNeedsEvidence("请提交本轮原文里的机构称呼，不代换为推测的机构。", "prerequisite");
  const unavailable = () => incompleteReply(request, "暂时无法核实机构名称，请稍后重试。", "ORG_SCOPE_UNAVAILABLE");
  try {
    const catalog = await orgCatalog(request, signal);
    if (catalog.status) return unavailable();
    if (names.length === 1 && !names.some(name => hasInputEvidence(request.originalMessage, name)) &&
        !catalog.items.some(item => (names.includes(item.name) || names.includes(item.code)) &&
          [item.name, ...item.aliases].some(alias => hasInputEvidence(request.originalMessage, alias))))
      return mismatch();
    const result = await resolveNamedOrganizations(request, names, signal, {requireSource: true, catalog: catalog.items});
    if (result.kind === "invalid") return unavailable();
    if (result.kind === "mismatch") return mismatch();
    if (result.status === "resolved")
      return replyNeedsEvidence("机构已匹配。请按原问继续检索指标或取数，不要重复确认机构。", "prerequisite");
    return pendingOrganization(request, result.status, result);
  } catch (error) {
    if (signal?.aborted || !(error instanceof BackendApiError) || [401, 403].includes(error.status)) throw error;
    return unavailable();
  }
}

function hasUnboundOrganization(prose: string, items: OrgCatalogItem[], verified: Set<string>) {
  return items.some(item => !verified.has(item.code) &&
    [item.name, ...item.aliases].some(term => hasInputEvidence(prose, term)));
}

const organizationCount = /\p{Number}|[零〇一二三四五六七八九十百千万两]+(?:家|个机构)/u;
// 目录与普通会话没有金额或比率取数依据。只识别明确的数值格式，不限制数量、日期和分析措辞。
const businessValue = /[百千]分之[零〇一二三四五六七八九十百千万亿两\d]+|(?:[+-]?\d+(?:[.,，]\d+)*|[零〇一二三四五六七八九十百千万亿两]+)\s*(?:[%‰]|倍|个百分点|[万亿千百]*元|[万亿](?![\p{Number}元])|成|户|笔|张)/u;
const visibleText = (text: string) => text.normalize("NFKC").replace(/[*_~\x60]/gu,"");
// 逐个检查完整词元。泛指量词及连续汉字中的“一成”没有明确的数值边界，
// 仅供后台复核。不能跳过同一句中其他独立的金额、百分比或明确计数。
function consultationValues(text: string) {
  const values = [];
  let ambiguous = false;
  for (const match of text.matchAll(new RegExp(businessValue.source, "gu"))) {
    const token = match[0].replace(/\s/gu, "");
    const rest = text.slice(match.index + match[0].length).trimStart();
    if (/^一[户笔张]$/u.test(token) ||
        ((token === "一成" || token === "千万") && rest && !/^[。！？.!?，,、；;]/u.test(rest))) {
      ambiguous = true;
    } else values.push(match[0]);
  }
  return {values, ambiguous};
}
function consultationProblem(text: string, labels: string[] = [], sources: string[] = []) {
  // 已核实的完整名称和资料中的原始数量格式可以复述。金额与比率的检查按可见格式处理 Markdown。
  let prose = visibleText(text);
  for (const label of labels) if (label && businessValue.test(visibleText(label))) prose = prose.replaceAll(visibleText(label), " ");
  const supplied = new Set(sources.flatMap(source=>consultationValues(visibleText(source)).values));
  return publicTextProblem(text) || /\{\{|\}\}/u.test(text) ||
    consultationValues(prose).values.some(value=>!supplied.has(value));
}
const alteredCount = /[-+−负]\s*\{\{org_count\}\}|\{\{org_count\}\}\s*(?:\{\{org_count\}\}|[%％‰]|[亿万千百]?元|[亿万]|倍|个百分点)/u;

async function organizationClarification(request: AskMetricRequestContext, params: Static<typeof replyParameters>,
  messages: AgentMessage[], signal?: AbortSignal) {
  // 说明可省略。补充请求由模型独立撰写，不按业务词语推断句意。兼容旧客户端的单段问句。
  const explanation = params.answer?.trim();
  const followup = params.clarification_request?.trim();
  const answer = (explanation ?? "") + (followup && !explanation?.endsWith(followup) ? followup : "");
  const catalog = await orgCatalog(request, signal);
  if (catalog.status && partialOrganizations(messages, request.operationId))
    return incompleteReply(request, "暂时无法核实所问机构的查询权限，请稍后重试。", "ORG_SCOPE_UNAVAILABLE");
  const check = currentTurnMessages(messages).reverse().find(m => m.role === "toolResult" &&
    !m.isError && organizationCheckTool(m.toolName) && Check(pendingScope, m.details) &&
    m.details.operation_id === request.operationId);
  const partial = check?.role === "toolResult" && Check(pendingScope, check.details) ? check.details : undefined;
  const verified = new Set(partial?.scope === "named" && !partial.summary_only
    ? partial.history_sources.organizationScopes.flat() : []);
  if ([...verified].some(code => !catalog.items.some(item => item.code === code)))
    return incompleteReply(request, "暂时无法核实所问机构的查询权限，请稍后重试。", "ORG_SCOPE_UNAVAILABLE");
  const list = catalog.items.filter(item => verified.has(item.code)).map(item => catalogText(item.name)).join("、");
  const pending = partial?.pending.map(item => item.excerpt ? "“" + catalogText(item.excerpt) + "”" : "待核实机构").join("、");
  const rendered = answer.replace(/\{\{(org_list|pending_orgs)\}\}/gu, (raw, key: string) =>
    (key === "org_list" ? list : pending) || raw);
  const labels = [...catalog.items.filter(item=>verified.has(item.code)).map(item=>item.name),
    ...(partial?.pending.flatMap(item=>item.excerpt?[item.excerpt]:[]) ?? [])];
  if (!rendered || consultationProblem(rendered,labels)) {
    if (currentTurnMessages(messages).some(m => isClarificationCorrection(m, request.operationId)))
      return incompleteReply(request, "机构名称仍待确认，暂未得到可核实的澄清答复。请提供机构全称或编码。", "ORG_CLARIFICATION_DRAFT");
    const retry = replyNeedsEvidence(JSON.stringify({
      action:"revise_answer", code:"ORG_CLARIFICATION_DRAFT",
      reason: !rendered ? "missing_body" : publicTextProblem(rendered) || /\{\{|\}\}/u.test(rendered)
        ? "internal_markup" : "unverified_quantity",
      instruction:"保留对已核实机构和待确认项的说明，直接向用户说明还需补充什么。不要添加没有业务取数依据的金额、比例或计数，不输出内部标记。",
    }));
    return {...retry, details: {...retry.details, error_code: "ORG_CLARIFICATION_DRAFT", operation_id: request.operationId}};
  }
  const reply = delivery(rendered, request, rendered === answer ? "model" : "model_rendered");
  const history = reply.details.history_sources;
  const checked = partial?.history_sources;
  return {...reply, details: {...reply.details, reply_type: "clarification", missing: ["organization"],
    ...(partial?.scope === "named" ? {organization_selection: {codes: partial.history_sources.organizationScopes.flat(),
      pending:partial.pending},partial: !!verified.size} : {}),
    ...(checked ? {history_sources: {...history, organizationScopes: [
      ...history.organizationScopes, ...checked.organizationScopes, ...(checked.excluded ? [checked.excluded] : []),
    ]}} : {})}};
}

function organizationAnswer(request: AskMetricRequestContext, codes: string[], items: OrgCatalogItem[],
  names: Map<string, string>, summaryOnly: boolean, answer: string, excluded: string[] = [], calculation?: Calculation,
  membershipCodes?: string[]) {
  const legacy = /\{\{|\}\}/u.test(answer);
  const list = !summaryOnly && codes.length > 0;
  const verifiedNames = [...codes,...excluded,...(calculation?.right ?? [])].map(code=>names.get(code) ?? "");
  if (consultationProblem(answer.replace(/\{\{org_(?:count|list)\}\}/gu," "),verifiedNames))
    return replyNeedsEvidence("请按已核实的范围回答，不带业务金额、比率或内部参数。");
  // 旧客户端仍可显式提交引用，普通正文不进入引用协议。
  if (legacy) {
    const verified = new Set(summaryOnly ? [] : [...codes, ...excluded]);
    const prose = normalizeInputEvidence(answer.replace(/\{\{org_(?:count|list)\}\}/gu, "\0"));
    if (hasUnboundOrganization(prose, items, verified) || organizationCount.test(prose) ||
        alteredCount.test(answer) || /\{\{|\}\}/u.test(prose) ||
        (list ? !answer.includes("{{org_list}}") : answer.includes("{{org_list}}") || !answer.includes("{{org_count}}")))
      return replyNeedsEvidence("旧引用格式有误，请直接按核实结果回答，无需占位符。");
  }
  const labels = codes.map(code => names.get(code));
  const rendered = answer.replace(/\{\{org_(count|list)\}\}/gu, (_, field) =>
    field === "count" ? String(codes.length) : labels.join("、"));
  const reply = delivery(rendered, request);
  return {...reply, details: {...reply.details, reply_type: "organization_scope", summary_only: summaryOnly,
    answer_origin: legacy ? "model_rendered" : "model", history_sources: scopeSources(codes, excluded, calculation, membershipCodes)}};
}

async function organizationScope(request: AskMetricRequestContext, params: Static<typeof replyParameters>, signal?: AbortSignal) {
  const catalog = await orgCatalog(request, signal);
  if (catalog.status === "temporary_error")
    return incompleteReply(request, "机构目录暂时不可用，未能核实当前账号的查询范围。", "ORG_CATALOG_UNAVAILABLE");
  const names = new Map(catalog.items.map(item => [item.code, catalogText(item.name)]));
  const unavailable = () => incompleteReply(request, "暂时无法核实所问机构的查询权限，请稍后重试。", "ORG_SCOPE_UNAVAILABLE");
  const messages = await request.turnMessages?.() ?? [];
  const current = currentTurnMessages(messages);
  const prepared = current.find(m => m.role === "toolResult" && !m.isError && m.toolName === CONVERSATION_REPLY &&
    Check(scopeResult, m.details) && m.details.operation_id === request.operationId);
  const answer = params.answer?.trim();
  if (prepared?.role === "toolResult" && Check(scopeResult, prepared.details)) {
    const {organizationScopes, excluded = [], calculation, membership_codes} = prepared.details.history_sources;
    const codes = organizationScopes.flat();
    if ([...codes, ...excluded, ...(membership_codes ?? []), ...(calculation?.left ?? []),
      ...(calculation?.right ?? [])].some(code => !names.has(code))) return unavailable();
    if (!answer || params.scope_operation || (params.org_scope && params.org_scope !== prepared.details.scope) || params.org_names || params.org_context_names)
      return replyNeedsEvidence("本轮范围已核实，请只提交reply_type=organization_scope和answer，不再传范围或机构。");
    return organizationAnswer(request, codes, catalog.items, names, prepared.details.summary_only || !!params.summary_only,
      answer, excluded, calculation, membership_codes);
  }

  const orgNames = params.org_names;
  const operation = params.scope_operation;
  const scope = operation ? operation.operator === "select" && operation.left === "named" ? "named" : "set" : params.org_scope ?? (orgNames ? "named" : undefined);
  const summaryOnly = params.summary_only === true;
  const needsNames = operation ? operation.left === "named" || operation.right === "named"
    : ["named","exclude","exclude_previous","add_previous","complete_previous"].includes(scope ?? "");
  if (operation && (params.org_scope || (operation.operator === "select") === !!operation.right))
    return replyNeedsEvidence("scope_operation 单独使用，select 只需 left，其余运算需要左右两个集合。", "prerequisite");
  if (!scope || needsNames !== Boolean(orgNames?.length))
    return replyNeedsEvidence("请明确范围。泛问传org_scope=all；点名或排除须提交org_names，沿用上轮权限范围用previous。", "prerequisite");

  let calculation: Calculation | undefined;
  let codes = [...names.keys()];
  let excluded: string[] = [];
  const previous = currentTurnMessages(messages.slice(0, messages.length - current.length - 1));
  const inherit = scope === "previous" || scope === "exclude_previous" || scope === "add_previous";
  const prior = inherit ? previousOrganizationScope(previous) : undefined;
  const partial = previousPartialSelection(previous);
  if (scope === "complete_previous" || scope === "confirmed_previous") {
    if (!partial || (scope === "confirmed_previous" && !partial.codes.length)) return pendingOrganization(request,"missing");
    if (scope === "complete_previous" && (partial.pending.length !== 1 || orgNames?.length !== 1))
      return pendingOrganization(request,"needs_confirmation");
    codes = partial.codes;
    if (codes.some(code => !names.has(code))) return unavailable();
  }
  if (inherit) {
    if (!prior) return pendingOrganization(request, "missing");
    codes = prior.codes;
    excluded = prior.excluded;
    if ([...codes,...excluded].some(code => !names.has(code))) return unavailable();
  }

  const sets = operation ? priorSets(messages) : new Map<string, string[]>();
  const applySet = (named?: string[]) => {
    if (!operation) return false;
    calculation = resolveOperands(operation, [...names.keys()], sets, named);
    if (!calculation) return false;
    const {result, common} = calculateScope(calculation);
    codes = result;
    // 计算回执的 common 是本次实际扣除数，跨轮 excluded 记录累计明确排除且尚未加回的成员。
    const source = operation.left.replace(/^previous_/u,"h1.");
    const inherited = source.endsWith(".result") ? sets.get(source.replace(/\.result$/u, ".excluded")) ?? [] : [];
    const remaining = new Set(result);
    excluded = [...new Set([...inherited, ...(calculation.operator === "difference" ? common : [])])]
      .filter(code => !remaining.has(code));
    return true;
  };

  // 提及不等于选择。由模型标明背景对象，目录只核对身份，不能替用户决定纳入或排除。
  const mismatch = (reason: string) => replyNeedsEvidence(reason, "prerequisite");
  const context = new Set<string>();
  const unlistedContext: string[] = [];
  for (const term of params.org_context_names ?? []) {
    // 背景不产生授权或选择。明确点名时忽略多带的旧背景，仍由下方按本轮原文独立核对目标和遗漏。
    if (!hasInputEvidence(request.originalMessage, term)) {
      if (needsNames) continue;
      return mismatch("org_context_names 只接受本轮原文中的背景。请删去历史背景，按用户所指的范围重新选择集合。");
    }
    const matches = catalog.items.filter(item => [item.name, ...item.aliases, item.code].includes(term));
    const ids = new Set(matches.map(item => item.code));
    if (ids.size > 1) return pendingOrganization(request, "needs_confirmation");
    if (!ids.size) unlistedContext.push(term);
    for (const code of ids) context.add(code);
  }
  try {
    // 我行等账号指代仅存在于后端本次解析中。背景身份单独核验，不并入查询或排除集合。
    if (unlistedContext.length) {
      const background = await resolveNamedOrganizations(request, unlistedContext, signal, {
        requireSource: true, catalog: catalog.items,
      });
      if (background.kind === "invalid") return unavailable();
      if (background.kind !== "checked" || background.pending.length)
        return pendingOrganization(request, "needs_confirmation");
      for (const code of background.confirmed.codes) context.add(code);
    }
    if (orgNames) {
      const resolved = await resolveNamedOrganizations(request, orgNames, signal, {
        requireSource: true, catalog: catalog.items, trustedCodes: scope === "exclude_previous" ? prior?.excluded : undefined,
      });
      if (resolved.kind === "invalid") return unavailable();
      if (resolved.kind === "mismatch") return mismatch(
        "org_names 未能对应本轮原文。点名请用本轮原称。沿用历史范围请用已有集合引用，账号清单用 select 和 authorized，不带旧机构名。指代不清时澄清。");
      const value = resolved.confirmed;
      const selected = new Set(value.codes);
      if (value.codes.some(code => context.has(code)))
        return mismatch("同一机构不能同时出现在 org_names 和 org_context_names，请确认本轮选择和背景。");
      if (resolved.unaccounted.some(code => !context.has(code)))
        return mismatch("本轮提到的机构尚未全部对应。查询对象放在 org_names，仅作背景的本轮原称放在 org_context_names。");
      if (resolved.status !== "resolved") {
        if (scope === "complete_previous" || scope === "add_previous") {
          const all = [...new Set([...codes, ...value.codes])];
          return pendingOrganization(request, resolved.status, {...resolved,confirmed: {
            codes:all,names:all.map(code=>names.get(code)!) }}, "named", summaryOnly);
        }
        return pendingOrganization(request, resolved.status, resolved, scope, summaryOnly);
      }
      if (operation) {
        if (!applySet(value.codes)) return pendingOrganization(request, "missing");
      } else if (scope === "named") codes = value.codes;
      else if (scope === "complete_previous" || scope === "add_previous") {
        codes = [...new Set([...codes, ...value.codes])];
        excluded = excluded.filter(code=>!selected.has(code));
      }
      else {
        if (scope === "exclude_previous" && value.codes.some(code=>!codes.includes(code) && !excluded.includes(code)))
          return pendingOrganization(request,"needs_confirmation");
        calculation = {operator: "difference", left: codes, right: value.codes};
        excluded = [...new Set([...excluded, ...value.codes])];
        codes = codes.filter(code => !selected.has(code));
      }
    } else if(scope !== "confirmed_previous") {
      // 即使模型选了全部，仍要求它明确交代原问中点名机构的用途，不能默认铺开全量。
      const goal = await request.backend.inspectBusinessGoal(request.originalMessage, businessDate(), {signal});
      if (goal.fragments.some(part => part.organizations.some(code => !context.has(code))))
        return mismatch("本轮明确提到了机构，请核对 org_names 或集合操作，不能直接改用整个范围。");
      if (operation && !applySet()) return pendingOrganization(request, "missing");
    }
  } catch (error) {
    if (signal?.aborted || !(error instanceof BackendApiError) || [401, 403].includes(error.status)) throw error;
    return unavailable();
  }
  if (scope === "all" && answer && answer.includes("{{"))
    return organizationAnswer(request, codes, catalog.items, names, summaryOnly, answer);
  // 点名只证明本轮对象。模型未选择集合运算时，也提供上轮原范围、结果与点名对象的
  // 交集数量，避免把点名家数误作总数。历史范围须重新授权，不传名单，不改变用户所选集合。
  const membership = [];
  const participants = new Set<string>();
  if (scope === "named" && codes.length) {
    const history = priorSets(messages);
    for (const left of ["h1.base", "h1.result"]) {
      const check = resolveOperands({operator: "contains", left, right: "named"}, [...names.keys()], history, codes);
      if (!check) continue;
      for (const code of check.left) participants.add(code);
      const included = calculateScope(check).common.length;
      membership.push({
        scope: left === "h1.base" ? "上轮运算前的范围" : "上轮运算后的范围",
        count: check.left.length, included_count: included,
        relation: included === codes.length ? "包含全部点名机构" : included ? "包含部分点名机构" : "不包含点名机构",
      });
    }
  }
  const facts = {scope, count: codes.length, summary_only: summaryOnly,
    ...(membership.length ? {membership} : {}),
    ...(calculation ? {calculation: scopeFacts(calculation, names, summaryOnly)} : {}),
    ...(!summaryOnly && codes.length && calculation?.operator !== "contains" && calculation?.operator !== "compare"
      ? {organizations: codes.map(code => names.get(code))} : {}),
    instruction: (scope === "all" ? "这是本轮账号全部有权机构。" : "count 仅为本轮所选集合的家数。") +
      (membership.length ? "按所问范围选择对应的包含关系，首句直接回答该范围，勿混用运算前后口径。不要写内部字段名。" : "") +
      "权限不证明实际有数。问是否包含时说明是否算入所指范围。" +
      "若本轮明确只要数量，整条回复仅写所问家数的阿拉伯数字和单位“家”，不写其他内容。" +
      (summaryOnly ? "不列机构名单。" : "")};
  return {content: [{type: "text" as const, text: JSON.stringify(facts)}],
    details: {kind: ORGANIZATION_SCOPE_READ, status: "succeeded", operation_id: request.operationId, scope,
      summary_only: summaryOnly, history_sources: scopeSources(codes, excluded, calculation, [...participants])}};
}

/** 权限和目录只提供依据，正式数值仍只能交给 analysis_answer。 */
type DiscoveryInput = Pick<
  Static<typeof replyParameters>,
  "org_scope" | "scope_operation" | "org_names" | "org_context_names" | "summary_only"
>;
export async function prepareDiscovery(
  request: AskMetricRequestContext,
  input: DiscoveryInput,
  spec: MetricRequest,
  signal?: AbortSignal,
) {
  if (!validRequest(spec))
    return replyNeedsEvidence("请核对覆盖方式、日期区间及页码。示例不限定期间。", "prerequisite");
  const messages = (await request.turnMessages?.()) ?? [];
  const current = currentTurnMessages(messages);
  const ready = current
    .slice()
    .reverse()
    .find(
      (m) =>
        m.role === "toolResult" &&
        !m.isError &&
        organizationCheckTool(m.toolName) &&
        (Check(scopeResult, m.details) || Check(pendingScope, m.details)) &&
        m.details.operation_id === request.operationId,
    );
  let detail: unknown = ready?.role === "toolResult" ? ready.details : undefined;
  if (detail && (input.org_names || input.org_scope || input.org_context_names || input.scope_operation))
    return replyNeedsEvidence("本轮机构已核实，请省略机构参数，沿用同一范围。", "prerequisite");
  if (!detail && (input.org_names || input.org_scope || input.scope_operation)) {
    const read = await organizationScope(
      request,
      {
        reply_type: "organization_scope",
        ...(input.org_scope ? { org_scope: input.org_scope } : {}),
        ...(input.scope_operation ? {scope_operation:input.scope_operation} : {}),
        ...(input.org_names ? { org_names: input.org_names } : {}),
        ...(input.org_context_names ? { org_context_names: input.org_context_names } : {}),
        summary_only: !!input.summary_only,
      },
      signal,
    );
    detail = read.details;
    if (!Check(scopeResult, detail) && !Check(pendingScope, detail)) return read;
    if (
      Check(pendingScope, detail) &&
      (detail.scope !== "named" || !detail.history_sources.organizationScopes.length)
    )
      return read;
  }
  const scope = Check(scopeResult, detail) || Check(pendingScope, detail) ? detail : undefined;
  const pending = Check(pendingScope, detail) ? detail.pending : [];
  const codes = scope?.history_sources.organizationScopes.flat() ?? [];
  if (pending.length && (!codes.length || scope?.scope !== "named"))
    return replyNeedsEvidence("请先确认机构身份，不能用其他范围代查。", "prerequisite");
  if (spec.mode !== "examples" && (!codes.length || !scope))
    return replyNeedsEvidence("记录覆盖必须指定非空、已核实的机构范围。", "prerequisite");
  const summary = !!(scope?.summary_only || input.summary_only);
  const catalog = scope ? await orgCatalog(request, signal) : undefined;
  const names = new Map(catalog?.items.map((o) => [o.code, catalogText(o.name)]));
  const excluded = scope?.history_sources.excluded ?? [];
  const membershipCodes = scope?.history_sources.membership_codes;
  if (catalog?.status || [...codes, ...excluded, ...(membershipCodes ?? []),
    ...(scope?.history_sources.calculation?.left ?? []), ...(scope?.history_sources.calculation?.right ?? [])].some((code) => !names.has(code)))
    return incompleteReply(request, "当前机构范围暂时无法核实。", "ORG_SCOPE_UNAVAILABLE");
  const facts =
    pending.length && (spec.mode === "common" || spec.mode === "union")
      ? { groups: [], limitation: "尚有机构待确认，暂不能确定完整范围的指标集合。" }
      : await discover(request, spec, codes, signal);
  if (facts.failed && !codes.length)
    return incompleteReply(
      request,
      "指标目录暂时不可用，未能核实已启用的指标。",
      "METRIC_CATALOG_UNAVAILABLE",
    );
  const proof: Discovery = {
    kind: DISCOVERY_READ,
    operation_id: request.operationId,
    status: "succeeded",
    scope: scope?.scope ?? "",
    summary_only: summary,
    request: spec,
    facts,
    pending,
    history_sources: scopeSources(codes, excluded, scope?.history_sources.calculation, membershipCodes),
  };
  const data = {
    scope: proof.scope,
    mode: spec.mode,
    partial: !!pending.length || !!facts.limitation,
    summary_only: summary,
    ...(scope && !summary ? { confirmed_organizations: codes.map((code) => names.get(code)) } : {}),
    ...(scope && !pending.length ? { count: codes.length } : {}),
    ...(pending.length && !summary ? {confirmed_count:codes.length} : {}),
    ...(pending.length ? { pending } : {}),
    metrics: discoveryFacts(proof, names),
    ...(scope?.history_sources.calculation ? {calculation:scopeFacts(scope.history_sources.calculation,names,summary)} : {}),
    instruction: discoveryInstruction(proof),
  };
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: proof };
}

export function discoveryInstruction(d: Discovery) {
  return "按已核实的结构化结果直接用自然语言回答，不使用占位符。无需为列举指标再搜索机构名称。" +
    (d.request.mode === "examples" ? "只从metrics.groups的items中选少量相关示例，保留目录原名，不自行补充或改名。总数如需提及用total精确值。说明全局目录不能证明具体机构有记录。" : "说明实际覆盖范围、期间及限制。") +
    (d.pending.length ? "区分已核实和待确认原称，后者请用户补充，不推断其权限或完整范围。" : "") +
    (d.summary_only ? "只给所问数量，不列名。" : "") +
    "若还要求实际数值，必须先正式取数，取数结论交给analysis_answer。";
}

export async function discoveryAnswer(
  request: AskMetricRequestContext,
  d: Discovery,
  draft?: string,
  signal?: AbortSignal,
  recovery = false,
  explanation = false,
) {
  const codes = d.history_sources.organizationScopes.flat();
  const catalog = d.scope ? await orgCatalog(request, signal) : undefined;
  const names = new Map(catalog?.items.map((o) => [o.code, catalogText(o.name)]));
  if (
    catalog?.status ||
    [...codes, ...(d.history_sources.excluded ?? []), ...(d.history_sources.membership_codes ?? []),
      ...(d.history_sources.calculation?.left ?? []), ...(d.history_sources.calculation?.right ?? [])].some((code) => !names.has(code))
  )
    return incompleteReply(request, "暂时无法复核当前机构范围。", "ORG_SCOPE_UNAVAILABLE");
  const list = codes.length > 0 && !d.summary_only;
  const pending = d.pending
    .map((m) => (m.excerpt ? "“" + catalogText(m.excerpt) + "”" : "待核实机构"))
    .join("、");
  const required = [
    ...(list ? ["org_list"] : d.scope && !pending ? ["org_count"] : []),
    ...(pending ? ["pending_orgs"] : []),
  ];
  const refs = new Map([["metrics", metricReference(d, names)]]);
  const examples = exampleReferences(d);
  for (const item of examples) refs.set(item.ref, item.name);
  if (list) refs.set("org_list", codes.map((code) => names.get(code)).join("、"));
  if (d.scope && !pending) refs.set("org_count", codes.length + "家机构");
  if (pending) refs.set("pending_orgs", pending);
  const used = new Set<string>();
  const pattern = /\{\{(\w+)\}\}/gu;
  const prose = (draft ?? "").replace(pattern, (raw, key: string) => {
    if (!refs.has(key)) return raw;
    used.add(key);
    return "\0";
  });
  const selected = examples.some((item) => used.has(item.ref));
  const labels = d.facts.groups.flatMap(group => group.items.flatMap(item => [item.metric_name,catalogText(item.metric_name)]));
  labels.push(...codes.map(code=>names.get(code) ?? ""),...d.pending.flatMap(item=>item.excerpt?[item.excerpt]:[]));
  const messages = (await request.turnMessages?.()) ?? [];
  const definitions = explanation ? consultationDefinitions(messages) : [];
  const natural = draft?.trim() && !consultationProblem(draft,labels,definitions);
  const valid = draft && (natural || (
    selected !== used.has("metrics") &&
    required.every((key) => used.has(key)) &&
    !publicTextProblem(prose) &&
    !/\{\{|\}\}/u.test(prose) &&
    !organizationCount.test(prose) &&
    !consultationValues(visibleText(prose)).values.length &&
    !alteredCount.test(draft) &&
    !hasUnboundOrganization(prose, catalog?.items ?? [], new Set())));
  const failures = currentTurnMessages(messages).filter(
    (m) =>
      m.role === "toolResult" &&
      m.toolName === CONVERSATION_REPLY &&
      (m.details as { error_code?: string })?.error_code === "DISCOVERY_DRAFT" &&
      (m.details as { operation_id?: string }).operation_id === request.operationId,
  ).length;
  if (!valid) {
    if (recovery || failures >= 2) return incompleteReply(request, draft
      ? "目录说明含有未核实的数值或引用，无法确认这份回答。"
      : "已读取目录，模型未能返回可展示的范围说明。", "DISCOVERY_DRAFT");
    const retry = replyNeedsEvidence(JSON.stringify({
      action: failures ? "revise_from_verified" : "revise_answer",
      issues: [{code:"DISCOVERY_DRAFT",message: draft
        ? "目录不能证明具体业务数值。请移除未核实的值或无效引用，保留独立说明。"
        : "请提供回答正文。"}],
      instruction: discoveryInstruction(d) + (consultationDefinitions(messages).length
        ? "如需复述资料中的数值门槛，请用 business_explanation 说明口径。" : ""),
    }));
    return {
      ...retry,
      details: {
        ...retry.details,
        error_code: "DISCOVERY_DRAFT",
        ...(failures ? {final_revision:true} : {}),
        operation_id: request.operationId,
      },
    };
  }
  const answer = natural ? draft : draft
    .replace(/\{\{org_count\}\}\s*家(?:机构)?/gu, "{{org_count}}")
    .replace(pattern, (_, key: string) => refs.get(key)!) + (selected ? "\n\n" + catalogLimit : "");
  const unfinished =
    !currentTurnEvidence(messages).some(
      (item) => item.evidence.kind === "analysis_evidence" && item.evidence.status === "succeeded",
    ) &&
    currentTurnMessages(messages).some(
      (m) => m.role === "toolResult" && ["metric_query", "topic_query"].includes(m.toolName),
    );
  const reply = delivery(
    unfinished ? answer + "\n\n本轮业务取数未完成，以上范围说明不能作为具体数值的依据。" : answer,
    request,
  );
  return {
    ...reply,
    details: {
      ...reply.details,
      answer_origin: unfinished ? "model_with_notice" : !natural ? "model_rendered"
        : failures >= 2 ? "model_limited" : failures ? "model_revision" : "model",
      reply_type: pending ? "clarification" : d.scope ? "organization_scope" : "metric_overview",
      ...(pending
        ? {
            missing: ["organization"],
            organization_selection: { codes, pending: d.pending, metric_request: d.request },
          }
        : {}),
      ...(pending || d.facts.limitation || failures >= 2 || unfinished ? { partial: true } : {}),
      metric_request: d.request,
      history_sources: d.history_sources,
    },
  };
}

export function createConversationReplyTool(): AgentHarnessTool<AskMetricRequestContext, typeof replyParameters> {
  return {name: CONVERSATION_REPLY, label: "普通对话回答",
    description: "交付无需取数的普通回复或有依据的业务说明。整轮仅寒暄、致谢或询问助手能力时选相应类型，可用answer自然回应，不提供业务值。夹带无关指令的业务问题仍使用业务工具处理，包括复述已授权的查询事实。需要用户补充条件时用clarification和missing。点名机构即使目录未匹配，也要先传org_names核实，不传answer。读到正式目录定义、业务知识或已授权任务状态后可用business_explanation和answer。已检索但无法确认适用资料时用catalog_gap。已有查询结果（含零行）通过正式证据交付。",
    parameters: replyParameters,
    execute: async (id, params, _update, request, _invocation, context) => {
      const type = params.reply_type;
      if (type === "business_explanation") {
        const messages = await request.turnMessages?.() ?? [];
        const discovery = preparedDiscovery(messages,request.operationId);
        if (discovery) return discoveryAnswer(request, discovery, params.answer, context.abortSignal, false, true);
      }
      if (type === "organization_scope" || type === "metric_overview") {
        const messages=await request.turnMessages?.()??[];
        const ready=preparedDiscovery(messages,request.operationId);
        if (ready) return discoveryAnswer(request,ready,params.answer,context.abortSignal);
        const current=currentTurnMessages(messages);
        const prior=params.org_scope==="complete_previous"?
          previousPartialSelection(currentTurnMessages(messages.slice(0,messages.length-current.length-1))):undefined;
        const spec=params.metric_request??prior?.metric_request??(type==="metric_overview"?{mode:"examples" as const}:undefined);
        if(spec) return prepareDiscovery(request,params,spec,context.abortSignal);
        return organizationScope(request, params, context.abortSignal);
      }
      if (type === "export_previous_pdf") {
        const source = previousAnswerRequestId(await request.turnMessages?.() ?? [], request.requestId);
        const reply = delivery(source ? "点击下方按钮，下载上一条回答的 PDF。" : "上一轮没有可导出的回答。", request);
        return {...reply, details: {...reply.details, reply_type: type,
          ...(source ? {export_action: {format: "pdf", source_request_id: source}} : {})}};
      }
      if (isFixedReplyType(type)) {
        const draft = params.answer?.trim();
        if (draft) return consultationProblem(draft) ? reviseConversationDraft(draft) : delivery(draft, request, "model");
        return delivery(fixedReplies[type], request, "system_action");
      }
      if (type === "clarification") {
        if (!params.missing?.length) return replyNeedsEvidence("请指定真正需要用户补充的查询条件。");
        const missing = [...new Set(params.missing)];
        if (missing.length === 1 && missing[0] === "organization") {
          const messages = await request.turnMessages?.() ?? [];
          if (organizationConfirmationSource(messages, request.operationId))
            return organizationClarification(request, params, messages, context.abortSignal);
          if (params.org_names?.length) return checkOrganization(request, params.org_names, context.abortSignal);
          return pendingOrganization(request, "missing");
        }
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
        const draft = params.answer?.trim();
        const prose = draft && !consultationProblem(draft, choices) ? draft : undefined;
        if (!prose && missing.length === 1 && missing[0] === "period") {
          const turn = currentTurnMessages(await request.turnMessages?.() ?? []);
          const previous = [...turn].reverse().find(m => m.role === "toolResult" &&
            !isConversationRouteCorrection(m.toolName, m.toolCallId));
          if (needsCalendarConversion(previous)) return replyNeedsEvidence(calendarCorrection, "calendar_conversion");
          if (previous?.role === "toolResult" && previous.toolName === CONVERSATION_REPLY &&
              (previous.details as {validation_stage?: string} | undefined)?.validation_stage === "calendar_conversion")
            return unresolvedPeriod(request);
        }
        if (draft && !prose) return reviseConversationDraft(draft);
        const lead = prose ?? question;
        const append = choices.length > 1 && !choices.every(name => lead.includes(name));
        const answer = append ? `${lead}\n\n候选指标：${choices.join("、")}。` : lead;
        const reply = delivery(answer, request, prose ? append ? "model_rendered" : "model" : "system_action");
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
        if (recovery.reason==="incomplete" || recovery.reason==="no_result") {
          const messages=await request.turnMessages?.()??[];
          const ready=preparedDiscovery(messages,request.operationId);
          if(ready) return discoveryAnswer(request,ready,undefined,context.abortSignal,true);
          // 重复拒绝不带执行器详情，保留最近一次真正的目标校验失败，不能把它当作查空。
          const last = currentTurnMessages(messages).reverse().find(m => m.role === "toolResult" &&
            !isConversationRouteCorrection(m.toolName,m.toolCallId) && m.details !== undefined && m.details !== null);
          if (last?.role === "toolResult" && last.isError && ["metric_query","metric_availability"].includes(last.toolName)) {
            const data = last.details as {code?:string;resolution?:{action?:string}};
            if (data.code === "INQUIRY_TARGET_INVALID" && data.resolution?.action === "correct_target_change")
              return incompleteReply(request,"本轮未能完整确认查询目标，相关查询尚未执行。可重试或分步查询。",data.code);
          }
        }
        if (recovery.reason === "route_correction") {
          const previous = currentTurnMessages(await request.turnMessages?.() ?? []).reverse().find(m => m.role === "toolResult");
          const correctingParameters = previous?.role === "toolResult" && previous.toolName === CONVERSATION_REPLY &&
            (previous.details as {validation_stage?: string} | undefined)?.validation_stage === "prerequisite";
          const methodRead = id === conversationRouteCorrectionId(request.operationId) + "-method";
          // 这条回执仅指导同一轮继续使用工具，不构成交付或新的调查证据。
          return {
            content: [{type: "text", text: needsCalendarConversion(previous) ? calendarCorrection : correctingParameters
              ? "上次参数未通过，尚未核实该范围。请保留本轮目标，只修改反馈指出的参数。仍有歧义时用 clarification、missing 和 answer 直接提出需要确认的问题，不推测权限。"
              : methodRead ? JSON.stringify({
                action:"select_reply", code:"REPLY_TYPE_REQUIRED",
                instruction:"已读取分析方法。使用指导用 capabilities，解释所读方法用 business_explanation。调用 respond_without_business_action 并在 answer 保留自然说明。机构权限用 organization_scope 另行核实，业务数值先取数。",
              }) : "保留当前问题和已核实结果，只补齐缺失依据。机构范围用 organization_scope，点名只交本轮原称，选集合用 scope_operation。已有正式取数回执用 analysis_answer，历史结果先授权回读。仅需用户补充时用 clarification、missing 和 answer 自然提问。仅问使用方法时用 capabilities 和 answer 保留自然说明。"}],
            details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true},
          };
        }
        if (recovery.reason === "date_coverage")
          return coverageReply(await request.turnMessages?.() ?? [], request) ?? incompleteReply(request, CONVERSATION_INCOMPLETE);
        if (recovery.reason === "period_unresolved") return unresolvedPeriod(request);
        if (recovery.reason === "no_result" || recovery.reason === "catalog_unavailable" ||
            recovery.reason === "discovery_timeout" || recovery.reason === "method_unconfirmed")
          return incompleteReply(request, recoveryReplies[recovery.reason]);
        if (recovery.reason === "clarification") {
          const fields = new Set(request.inquiryAdmission?.targets.flatMap(target =>
            target.pending.map(item => pendingClarificationFields[item.field])));
          return delivery(fields.size ? `请确认本次查询的${[...fields].join("、")}。` : CONVERSATION_INCOMPLETE, request);
        }
        if (recovery.reason === "incomplete") return incompleteReply(request, CONVERSATION_INCOMPLETE);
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
          return params.answer?.trim() && !consultationProblem(params.answer)
            ? delivery(params.answer.trim(), request, "model")
            : delivery(recoveryReplies.catalog_gap, request);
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
      // 正式口径确实未维护时不能把推测当作定义发布。
      const gap = missingCatalogDefinitionAnswer(turnReceipts, supported);
      const answer = gap ?? supported;
      const definitions = turnReceipts.flatMap(definitionTexts);
      if (!gap && consultationProblem(answer, analysisCandidates(request).map(c => c.name), definitions))
        return replyNeedsEvidence("请仅按本轮资料说明定义，实际业务值须先正式查询。", "prerequisite");
      if (gap && publicTextProblem(gap)) return replyNeedsEvidence("请根据可公开的目录资料说明。");
      return delivery(answer, request, gap ? "verified_partial" : "model");
    },
  };
}

function unresolvedPeriod(request: AskMetricRequestContext) {
  return incompleteReply(request, "本次未能核实查询期间，取数未完成。可以按原问题重试。", "ANALYSIS_DATE_UNRESOLVED");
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

function delivery(answer: string, request: AskMetricRequestContext, origin = "system_fallback") {
  return {content: [{type: "text" as const, text: answer}],
    details: {kind: "conversation_reply", status: "answered", answer, answer_origin: origin,
      ...(consultationValues(visibleText(answer)).ambiguous ? {quantity_review: true} : {}),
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
