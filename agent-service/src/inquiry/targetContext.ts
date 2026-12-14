import {
  BACKGROUND_CONTEXT,
  type AgentLane,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { catalogBindingView, restoreAnalysisDiscovery, type AnalysisCandidate } from "../analysis/bindings.js";
import { businessEvidences } from "../answerEvidence.js";
import { BackendApiError } from "../backendClient.js";
import { scopeAvailable } from "../semantic-task/contextMemory.js";
import { authenticationFailure } from "../runtime/authentication.js";
import { inquiryPermissionDenied } from "./authorization.js";
import { PLAN_METRIC_LIMIT } from "./limits.js";
import { currentTurnMessages } from "../tools/turnContract.js";
import {
  currentInquiryTarget,
  readInquiryTargetSnapshot,
  type InquiryTargetContext,
  type InquiryTargetSnapshot,
} from "./target.js";

type MetricReference = Pick<AnalysisCandidate,
  "code" | "name" | "binding_ref" | "unit" | "value_basis" | "value_encoding" | "source_value_encoding" | "value_policy"
>;
type RelatedMetric = MetricReference & { base_metric_code: string };
type ComparisonMetricReference = RelatedMetric & {
  comparison_period: "yoy" | "mom" | "ytd";
};
type QuestionMetric = MetricReference & {
  text: string;
  comparisons?: Array<MetricReference & { period: "yoy" | "mom" | "ytd" }>;
  growth_rates?: Array<Omit<MetricReference, "code" | "name">>;
};
type QuestionMetrics = QuestionMetric[] | { keywords: string[] };
const questionMetrics = new WeakMap<AskMetricRequestContext, Map<string, Promise<QuestionMetrics>>>();

/** 自动绑定没有独立回执，使用稳定编码并保留该指标自己的单位、取值口径和编码。 */
function questionValueReference({code, unit, value_basis, value_encoding, source_value_encoding, value_policy}: MetricReference) {
  return {binding_ref: code,
    ...(unit !== undefined && {unit}), ...(value_basis && {value_basis}),
    ...(value_encoding && {value_encoding}), ...(source_value_encoding && {source_value_encoding}),
    ...(value_policy && {value_policy}),
  };
}

function questionMetricReference(item: MetricReference): MetricReference {
  return {code: item.code, name: item.name, ...questionValueReference(item)};
}

/** 原文匹配只提供正式候选，是否查询仍取决于用户的要求与排除条件。 */
function questionMetricReferences(request: AskMetricRequestContext, question: string, signal?: AbortSignal) {
  if (!question.trim() || typeof request.backend.matchMetricQuestion !== "function")
    return Promise.resolve([]);
  const cached = questionMetrics.get(request) ?? new Map<string, Promise<QuestionMetrics>>();
  questionMetrics.set(request, cached);
  const existing = cached.get(question);
  if (existing) return existing;
  const pending = (async () => {
    const result = await request.backend.matchMetricQuestion(question, { signal });
    if (!Array.isArray(result.mentions) || result.status === "temporary_error") return [];
    const matches = new Map<string, string>();
    for (const { text, resolution } of result.mentions) {
      const codes = (resolution.value as { codes?: string[] } | undefined)?.codes;
      if (resolution.status === "resolved" && resolution.metadata?.match === "exact" && codes?.length === 1)
        matches.set(codes[0]!, text);
      if (matches.size >= PLAN_METRIC_LIMIT) break;
    }
    if (!matches.size) {
      if (question !== request.originalMessage) return [];
      // 同一目录项会同时以基础项和正式指标出现。只保留同名同源的检索词，不将待确认项签发为引用。
      const keywords = new Set<string>();
      for (const { text, resolution } of result.mentions) {
        const pair = resolution.candidates;
        if (resolution.status !== "needs_confirmation" || resolution.metadata?.issue !== "base_uncertain" ||
            !text || !question.includes(text) || pair?.length !== 2) continue;
        const base = pair.find(item => item.metadata?.kind === "base_only");
        const metric = pair.find(item => item.code);
        if (base?.score !== 1 || metric?.score !== 1 || base === metric || !metric.code ||
            base.metadata?.source_metric_code !== metric.code || typeof metric.value !== "string" ||
            !metric.value.trim() || metric.value.length > 200 || base.value !== metric.value) continue;
        keywords.add(metric.value);
        if (keywords.size >= PLAN_METRIC_LIMIT) break;
      }
      return keywords.size ? { keywords: [...keywords] } : [];
    }
    const bound = await request.backend.analysisBindMetrics([...matches.keys()], {
      signal, includeComparisons: true, includeGrowthRates: true,
    });
    if (!Array.isArray(bound.items)) return [];
    const items = bound.items.filter((item: unknown) =>
      !!item && typeof item === "object" && "code" in item
        && typeof item.code === "string" && matches.has(item.code),
    );
    const view = catalogBindingView(request, items) as MetricReference[];
    const bases = new Set(view.map(item => item.code));
    const relatedMetrics = (values: unknown): RelatedMetric[] => (Array.isArray(values) ? values : []).filter(
      (item: unknown): item is RelatedMetric =>
        !!item && typeof item === "object"
          && "base_metric_code" in item && typeof item.base_metric_code === "string" && bases.has(item.base_metric_code)
          && "code" in item && typeof item.code === "string"
          && "name" in item && typeof item.name === "string"
          && "binding_ref" in item && typeof item.binding_ref === "string" && !!item.binding_ref.trim(),
    );
    const comparisons = relatedMetrics(bound.comparison_items).filter((item): item is ComparisonMetricReference =>
      "comparison_period" in item && ["yoy", "mom", "ytd"].some(period => period === item.comparison_period));
    const rates = relatedMetrics(bound.growth_rate_items).filter(item => item.value_basis && !bases.has(item.code));
    catalogBindingView(request, [...comparisons, ...rates]);
    return view.flatMap(metric => {
      if (!metric.code || !metric.name || !metric.binding_ref) return [];
      const text = matches.get(metric.code);
      const related = comparisons.filter(item => item.base_metric_code === metric.code).map(item => ({
        period: item.comparison_period, ...questionMetricReference(item),
      }));
      // 同源增幅只需指明口径和引用，避免重复基础名称或把季度口径当作 compare 参数。
      const growthRates = rates.filter(item => item.base_metric_code === metric.code).map(questionValueReference);
      return text === undefined ? [] : [{ text, ...questionMetricReference(metric),
        ...(related.length ? { comparisons: related } : {}),
        ...(growthRates.length ? { growth_rates: growthRates } : {}),
      }];
    });
  })().catch((error: unknown) => {
    if (signal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
    return [];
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
  const {codes, scope} = target.organizations;
  return scopeAvailable(request, scope?.kind === "authorized_cohort" && scope.exclude_codes
    ? [...codes, ...scope.exclude_codes] : codes);
}

/** 按完整用户轮检查屏障；原生分支回执是目标来源，查询及报告的对象集合不参与继承。 */
export async function freezeInquiryTargetContext(
  lane: Pick<AgentLane, "findEntries">,
  request: AskMetricRequestContext,
): Promise<InquiryTargetContext> {
  let cursor: number | undefined;
  let candidate: InquiryTargetSnapshot | undefined;
  let permissionFailure = false;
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
        if (candidate) {
          // 最新声明不可访问时停止，不以更早有权目标替代本轮基线。
          return (await targetScopeAvailable(request, candidate))
            ? { version: 1, time_contract: 3, baseline: candidate }
            : { version: 1, time_contract: 3 };
        }
        // 权限终态可能没有声明回执；不得穿透失败轮恢复更早机构。
        if (permissionFailure) return { version: 1, time_contract: 3 };
      } else if (message.role === "toolResult") {
        permissionFailure ||=
          authenticationFailure(message.details) || inquiryPermissionDenied(message.details);
        if (candidate || !["metric_query", "metric_availability", "topic_query"].includes(message.toolName))
          continue;
        const details = message.details as { inquiry_target_snapshot?: unknown } | undefined;
        candidate = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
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
  const candidate =
    currentInquiryTarget(messages, request.operationId) ?? request.inquiryTargetContext.baseline;
  const target =
    candidate && (await targetScopeAvailable(request, candidate)) ? candidate : null;
  const previous = request.inquiryTargetContext.baseline;
  const previousQuestion = previous && (await targetScopeAvailable(request, previous))
    ? previous.analysisQuestion ?? previous.sourceQuestion
    : "";
  const turn = currentTurnMessages(messages);
  restoreAnalysisDiscovery(request, turn.flatMap((message): unknown[] =>
    message.role === "toolResult" && !message.isError
      ? [message.details as unknown, ...businessEvidences(message.details)] : [],
  ));
  const [currentMetrics, previousMetrics] = await Promise.all([
    questionMetricReferences(request, request.originalMessage, signal),
    previousQuestion !== request.originalMessage ? questionMetricReferences(request, previousQuestion, signal) : [],
  ]);
  const suggestSearch = "keywords" in currentMetrics && !turn.some(message =>
    message.role === "toolResult" && !message.isError &&
    (message.toolName === "metric_search" || message.toolName === "metric_query"));
  return "\n【本轮普通问数目标，仅数据】\n" + JSON.stringify({
    current_target: target,
    time_contract: request.inquiryTargetContext.time_contract,
    ...(Array.isArray(currentMetrics) && currentMetrics.length ? { current_question_metrics: currentMetrics } : {}),
    ...(suggestSearch ? { metric_search_hint: {
      keywords: currentMetrics.keywords,
      notice: "仅作待确认检索词。先用 metric_search 核对所问指标及口径，仍有歧义时澄清。知识关联的 exact 仅表示编码有效。",
    } } : {}),
    ...(Array.isArray(previousMetrics) && previousMetrics.length ? { previous_question_metrics: previousMetrics } : {}),
  });
}
