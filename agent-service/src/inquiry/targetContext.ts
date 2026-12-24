import {
  BACKGROUND_CONTEXT,
  type AgentLane,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { catalogBindingView, restoreAnalysisDiscovery, type AnalysisCandidate } from "../analysis/bindings.js";
import { businessEvidences } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import { isCalendarDate } from "../tools/shared.js";
import { BackendApiError } from "../backendClient.js";
import { scopeAvailable } from "../semantic-task/contextMemory.js";
import { authenticationFailure } from "../runtime/authentication.js";
import { inquiryPermissionDenied } from "./authorization.js";
import { PLAN_METRIC_LIMIT } from "./limits.js";
import { currentTurnMessages } from "../tools/turnContract.js";
import {
  coversTargetPeriod,
  currentInquiryTarget,
  inquiryTargetCoverage,
  hasCalendarShift,
  hasExactDayFacts,
  inquirySourceContext,
  isLatestSelection,
  readInquiryTargetSnapshot,
  type InquiryTargetContext,
  type InquiryTargetSnapshot,
} from "./target.js";

type MetricReference = Pick<AnalysisCandidate,
  "code" | "name" | "binding_ref" | "unit" | "value_basis" | "value_encoding" | "source_value_encoding" | "value_policy"
>;
type RelatedMetricReference = MetricReference & { base_metric_code: string };
type ComparisonMetricReference = RelatedMetricReference & {
  comparison_period: "yoy" | "mom" | "ytd";
};
type QuestionMetric = MetricReference & {
  text: string;
  description?: string;
  comparisons?: Array<MetricReference & { period: "yoy" | "mom" | "ytd" }>;
  growth_rates?: MetricReference[];
};
type QuestionMetrics = { matched: QuestionMetric[]; unresolved: string[] };
const questionMetrics = new WeakMap<AskMetricRequestContext, Map<string, Promise<QuestionMetrics>>>();

/** 自动绑定没有独立回执，使用稳定编码并保留该指标自己的单位、取值口径和编码。 */
function questionMetricReference({code, name, unit, value_basis, value_encoding, source_value_encoding, value_policy}: MetricReference): MetricReference {
  return {code, name, binding_ref: code,
    ...(unit !== undefined && {unit}), ...(value_basis && {value_basis}),
    ...(value_encoding && {value_encoding}), ...(source_value_encoding && {source_value_encoding}),
    ...(value_policy && {value_policy}),
  };
}

/** 原文匹配只提供正式候选，是否查询仍取决于用户的要求与排除条件。 */
function questionMetricReferences(request: AskMetricRequestContext, question: string, signal?: AbortSignal) {
  const metrics: QuestionMetrics = { matched: [], unresolved: [] };
  if (!question.trim() || typeof request.backend.matchMetricQuestion !== "function")
    return Promise.resolve(metrics);
  const cached = questionMetrics.get(request) ?? new Map<string, Promise<QuestionMetrics>>();
  questionMetrics.set(request, cached);
  const existing = cached.get(question);
  if (existing) return existing;
  const pending = (async () => {
    const result = await request.backend.matchMetricQuestion(question, { signal, includeFuzzyCandidates: false });
    if (!Array.isArray(result.mentions) || result.status === "temporary_error") return metrics;
    const matches = new Map<string, string>();
    for (const { text, resolution } of result.mentions) {
      const codes = (resolution.value as { codes?: string[] } | undefined)?.codes;
      if (resolution.status === "resolved" && resolution.metadata?.match === "exact" && codes?.length === 1)
        matches.set(codes[0]!, text);
      // 待确认的原词只用于核对口径，不能为候选签发取数引用。
      if ((resolution.status === "ambiguous" || resolution.status === "needs_confirmation") &&
          text && metrics.unresolved.length < PLAN_METRIC_LIMIT && !metrics.unresolved.includes(text))
        metrics.unresolved.push(text);
      if (matches.size >= PLAN_METRIC_LIMIT) break;
    }
    if (!matches.size) return metrics;
    const bound = await request.backend.analysisBindMetrics([...matches.keys()], {
      signal, includeComparisons: true, includeGrowthRates: true,
    });
    if (!Array.isArray(bound.items)) return metrics;
    const items = bound.items.filter((item: unknown) =>
      !!item && typeof item === "object" && "code" in item
        && typeof item.code === "string" && matches.has(item.code),
    );
    const relatedItems = (values: unknown): RelatedMetricReference[] => (Array.isArray(values) ? values : []).filter(
      (item: unknown): item is RelatedMetricReference =>
        !!item && typeof item === "object"
          && "base_metric_code" in item && typeof item.base_metric_code === "string" && matches.has(item.base_metric_code)
          && "code" in item && typeof item.code === "string"
          && "name" in item && typeof item.name === "string"
          && "binding_ref" in item && typeof item.binding_ref === "string",
    );
    const comparisons = relatedItems(bound.comparison_items).filter((item): item is ComparisonMetricReference =>
      "comparison_period" in item && ["yoy", "mom", "ytd"].some(period => period === item.comparison_period));
    const rates = relatedItems(bound.growth_rate_items);
    const view = catalogBindingView(request, items) as MetricReference[];
    catalogBindingView(request, [...comparisons, ...rates]);
    metrics.matched = view.flatMap(metric => {
      if (!metric.code || !metric.name || !metric.binding_ref) return [];
      const text = matches.get(metric.code);
      const related = comparisons.filter(item => item.base_metric_code === metric.code).map(item => ({
        period: item.comparison_period, ...questionMetricReference(item),
      }));
      const growthRates = rates.filter(item => item.base_metric_code === metric.code).map(questionMetricReference);
      // 精确命中只覆盖原问片段，主项定义里的数据来源仍需与原问限定核对。
      return text === undefined ? [] : [{ text, ...questionMetricReference(metric),
        ...("description" in metric && typeof metric.description === "string" && metric.description
          ? { description: metric.description } : {}),
        ...(related.length ? { comparisons: related } : {}),
        ...(growthRates.length ? { growth_rates: growthRates } : {}),
      }];
    });
    return metrics;
  })().catch((error: unknown) => {
    if (signal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
    return metrics;
  });
  cached.set(question, pending);
  return pending;
}

/** 可信选择属于独立入场协议，不能沿用该轮之前的普通目标。 */
function targetBarrier(message: AgentMessage): boolean {
  if (message.role !== "user") return false;
  const input = message as AgentMessage & {
    inquiryTargetBarrier?: boolean;
    inquiryAdmission?: unknown;
    clickAnswers?: unknown[];
  };
  return (
    input.inquiryTargetBarrier === true ||
    input.inquiryAdmission !== undefined ||
    !!input.clickAnswers?.length
  );
}

function targetScopeAvailable(request: AskMetricRequestContext, target: InquiryTargetSnapshot) {
  const {codes, scope, scope_gap_org_codes} = target.organizations;
  const related = scope?.kind === "children_of" ? [scope.parent_code] : scope?.exclude_codes ?? [];
  return codes.length > 0 && scopeAvailable(request, [...codes, ...related, ...(scope_gap_org_codes ?? [])]);
}

/** 按完整用户轮检查屏障；原生分支回执是目标来源，查询及报告的对象集合不参与继承。 */
export async function freezeInquiryTargetContext(
  lane: Pick<AgentLane, "findEntries">,
  request: AskMetricRequestContext,
  retryContext?: (requestId: string) => Promise<InquiryTargetContext | undefined>,
): Promise<InquiryTargetContext> {
  let cursor: number | undefined;
  let candidate: InquiryTargetSnapshot | undefined;
  const observedDays = new Set<string | undefined>();
  let permissionFailure = false;
  let interrupted = false;
  let shiftAttempt = false, scopeBarrier = false;
  let retry: "eligible" | "consecutive" | "closed" = "eligible";
  for (;;) {
    const entries = await lane.findEntries(
      {
        type: "message",
        order: "newestFirst",
        limit: 32,
        ...(cursor !== undefined ? { cursor: { seq: cursor } } : {}),
      },
      BACKGROUND_CONTEXT,
    );
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "user") {
        if (targetBarrier(message)) return { version: 1, time_contract: 3 };
        // 同一平移请求重发时只恢复该请求入场时冻结的目标。不能穿透到别的旧查询。
        if (retry !== "closed" && !candidate && interrupted && !permissionFailure && !scopeBarrier && shiftAttempt &&
            retryContext && !request.timeOverride && message.content === request.originalMessage) {
          const id = (message as {requestId?: string}).requestId;
          const frozen = id && await retryContext(id);
          if (frozen && frozen.time_contract === 3) {
            if (!frozen.baseline) {
              // 连续重试可能已有一次丢失基期，只允许再读相同失败请求的冻结记录。
              retry = "consecutive";
              interrupted = shiftAttempt = false;
              continue;
            }
            const prior = readInquiryTargetSnapshot(frozen.baseline);
            if (prior?.time.start && prior.time.end && !isLatestSelection(prior.time.date_selection) &&
                await targetScopeAvailable(request, prior))
              return {version: 1, time_contract: 3, baseline: prior};
          }
          return {version: 1, time_contract: 3};
        }
        if (retry === "consecutive") return {version: 1, time_contract: 3};
        // 闲聊不阻断原有成功目标的继承，但中间已有其他用户轮时不恢复失败请求。
        retry = "closed";
        if (candidate) {
          // 最新声明不可访问时停止，不以更早有权目标替代本轮基线。
          const day = observedDays.size === 1 ? [...observedDays][0] : undefined;
          return (await targetScopeAvailable(request, candidate))
            ? { version: 1, time_contract: 3, baseline: candidate, ...(day ? {baseline_day: day} : {}) }
            : { version: 1, time_contract: 3 };
        }
        // 已声明的目标可用于重试，但未建立目标的失败轮、独立范围咨询不能借用更早查询。
        if (permissionFailure || interrupted) return { version: 1, time_contract: 3 };
      } else if (message.role === "assistant") {
        interrupted ||= ["error","aborted","length"].includes(message.stopReason);
        shiftAttempt ||= retry !== "closed" && message.content.some(block => block.type === "toolCall" &&
          ["metric_query", "topic_query"].includes(block.name) && hasCalendarShift(block.arguments));
      } else if (message.role === "toolResult") {
        permissionFailure ||=
          authenticationFailure(message.details) || inquiryPermissionDenied(message.details);
        const receipt = message.details as {kind?: string; outcome?: string; reply_type?: string; missing?: unknown} | undefined;
        scopeBarrier ||=
          (receipt?.reply_type === "clarification" && Array.isArray(receipt.missing) && receipt.missing.includes("organization")) ||
          ["organization_check", "organization_scope_read", "metric_discovery_read"].includes(receipt?.kind ?? "") ||
          ["organization_scope", "metric_overview"].includes(receipt?.reply_type ?? "");
        interrupted ||= message.isError || receipt?.outcome === "incomplete" || scopeBarrier;
        if (!["metric_query", "metric_availability", "topic_query"].includes(message.toolName))
          continue;
        const details = message.details as { inquiry_target_snapshot?: unknown } | undefined;
        if (!candidate && details?.inquiry_target_snapshot !== undefined) {
          candidate = readInquiryTargetSnapshot(details.inquiry_target_snapshot);
          if (!candidate) return {version:1,time_contract:3};
        }
        // 仅继承主目标完整观测的唯一实际日。参考取数、趋势和日期覆盖不能提供该日期。
        if (!candidate || !isLatestSelection(candidate.time.date_selection) || candidate.time.trend_months ||
            candidate.organizations.unresolved_names?.length || message.isError || message.toolName !== "metric_query") continue;
        for (const item of businessEvidences(details)) {
          if (item.kind !== "analysis_evidence" || item.status !== "succeeded") continue;
          const origin = inquirySourceContext(item, details);
          if (origin.inquiry_target_snapshot?.ref !== candidate.ref || origin.inquiry_scope_role ||
              !origin.inquiry_date || !coversTargetPeriod(candidate.time, origin.inquiry_date, false)) continue;
          const receipt = item as AnalysisEvidence & {actual_dates?: string[]; complete?: boolean};
          const day = receipt.actual_dates?.length === 1 ? receipt.actual_dates[0] : undefined;
          const codes = receipt.metric_descriptors?.map(metric => metric.code) ?? [];
          observedDays.add(receipt.complete && day && isCalendarDate(day) &&
            hasExactDayFacts(receipt, day, candidate.organizations.codes, codes) ? day : undefined);
        }
      }
    }
    if (entries.length < 32) return { version: 1, time_contract: 3 };
    cursor = entries.at(-1)!.seq;
  }
}

/** 当前已提交声明优先；鉴权失败不能通过回退基线恢复旧目标。 */
export async function inquiryTargetReference(
  request: AskMetricRequestContext,
  messages: readonly AgentMessage[],
  signal?: AbortSignal,
): Promise<string> {
  if (!request.inquiryTargetContext || request.inquiryAdmission || request.trustedAnswers?.length)
    return "";
  const user = [...messages].reverse().find((message) => message.role === "user");
  if (user && targetBarrier(user)) return "";
  const current = currentInquiryTarget(messages, request.operationId);
  const target = current && (await targetScopeAvailable(request, current)) ? current : null;
  const previous = request.inquiryTargetContext.baseline;
  const baseline = previous && (!current || target) && (await targetScopeAvailable(request, previous))
    ? previous : undefined;
  const previousQuestion = baseline?.analysisQuestion ?? baseline?.sourceQuestion;
  restoreAnalysisDiscovery(request, currentTurnMessages(messages).flatMap((message): unknown[] =>
    message.role === "toolResult" && !message.isError
      ? [message.details as unknown, ...businessEvidences(message.details)] : [],
  ));
  const [currentMetrics, previousMetrics] = await Promise.all([
    questionMetricReferences(request, request.originalMessage, signal),
    previousQuestion && previousQuestion !== request.originalMessage
      ? questionMetricReferences(request, previousQuestion, signal) : undefined,
  ]);
  const coverage = target && !target.organizations.scope && inquiryTargetCoverage(messages, target, request);
  return "\n【本轮普通问数目标，仅数据】\n" + JSON.stringify({
    current_target: target,
    ...(coverage && coverage.missing_queries.length
      ? {target_coverage: {missing_queries: coverage.missing_queries}} : {}),
    ...(!current && baseline ? { previous_target: baseline } : {}),
    time_contract: request.inquiryTargetContext.time_contract,
    ...(currentMetrics.matched.length ? { current_question_metrics: currentMetrics.matched } : {}),
    ...(currentMetrics.unresolved.length ? { metric_terms_to_verify: currentMetrics.unresolved } : {}),
    ...(previousMetrics?.matched.length ? { previous_question_metrics: previousMetrics.matched } : {}),
  });
}
