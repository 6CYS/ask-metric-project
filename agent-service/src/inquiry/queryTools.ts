import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type {
  AgentHarnessTool,
  AgentMessage,
  AgentToolResult,
} from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { BackendApiError } from "../backendClient.js";
import { businessEvidences, currentTurnEvidence, type EvidenceReference } from "../answerEvidence.js";
import {
  analysisCandidates,
  catalogBindingState,
  catalogBindingView,
  restoreAnalysisDiscovery,
  type AnalysisCandidate,
} from "../analysis/bindings.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import { canonicalFilterUnit, planFilterCriteria } from "./filterCriteria.js";
import type { AnalysisPlan } from "../analysis/contracts.js";
import type {
  FieldResolution,
  DateModelValue,
  ResolvedOrganizations,
  TimeAlternative,
} from "../business-context/types.js";
import { businessDate } from "../business-context/resolvers.js";
import { queryMembers, resolveNamedOrganizations, verifiedOrganizationCodes } from "../business-context/organizationResolution.js";
import { businessKey } from "../business-context/service.js";
import { inquiryCatalogView, inquiryEvidenceView, inquiryMetadataBlockers, type InquiryMetadataBlocker } from "./view.js";
import { formalDifferencePeriod, getPriorComparisonConclusions, previousFilterSelection, previousOrganizationGroups, type ComparisonConclusion } from "./comparisonConclusions.js";
import { attributionMetricCodes, selectAttributionConclusions } from "./attributionQuery.js";
import { MAX_QUERY_METRICS, PLAN_METRIC_LIMIT } from "./limits.js";
import { isCalendarDate } from "../tools/shared.js";
import { hasInputEvidence } from "../business-context/inputEvidence.js";
import { calendarCorrection, currentTurnMessages, partialOrganizations, prepareDiscovery } from "../tools/turnContract.js";
import { coverageKind, preparedDiscovery } from "./discovery.js";
import {queryResultStatus} from "../queryResultStatus.js";
import type { InquiryAcceptedTarget } from "./admission.js";
import { queryIdentity, rankingLimit } from "./queryIdentity.js";
import { availabilityScopeKey, isLatestRecordedDate, reusableAvailability } from "./availabilityReuse.js";
import {
  inquiryAttributionSource,
  inquiryTargetChangeSchema,
  inquirySummaryOnlySchema,
  inquiryDateCalendarSchema,
  currentInquiryTarget,
  coversTargetPeriod,
  hasExactDayFacts,
  currentInquiryAttributionRequest,
  inquiryTargetCoverage,
  evidenceMatchesOrganizations,
  inquirySourceContext,
  inquiryTargetHasAncestor,
  readInquiryTargetSnapshot,
  isLatestSelection,
  resolveInquiryTarget,
  InquiryTargetError,
  type InquiryTargetSnapshot,
} from "./target.js";
import {
  sourceConditions,
  uniformQueryDate,
  rangeSelection,
  type QueryDate,
  type QuerySourceContext,
} from "./sourceConditions.js";

const SEARCH_CONCURRENCY = 4;
const searchKeywordGuide =
  "每项独立匹配一个指标，名称与所需口径写在一起。多个指标或替代名称放在 keywords 数组的不同项，不拼接查询机构、日期或分析目的。保留指标正式名称中的限定词。";
const searchParameters = Type.Object(
  {
    keywords: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
      minItems: 1,
      maxItems: PLAN_METRIC_LIMIT,
      description: searchKeywordGuide,
    }),
    page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
  },
  { additionalProperties: false },
);
const queryParameters = Type.Object(
  {
    target_change: Type.Optional(inquiryTargetChangeSchema),
    target_ref: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 300,
        description:
          "本轮参考资料中已接纳目标的targetRef；多个目标时必须明确选择，单个目标可省略。已确认指标、机构、期间由宿主绑定，不受其他参数改写。",
      }),
    ),
    independent: Type.Optional(
      Type.Boolean({
        description:
          "所有已接纳目标已完成本轮取数后，显式设为true进行其他独立补查；不能与target_ref同时填写。",
      }),
    ),
    purpose: Type.String({ minLength: 1, maxLength: 500, description: "本批要解决的业务问题；成组选择所需指标，补查时说明现有证据尚待解决的事项。" }),
    metric_refs: Type.Array(Type.String({ minLength: 1 }), {
      maxItems: MAX_QUERY_METRICS,
      uniqueItems: true,
      description:
        "引用上轮结论时可传空数组自动查直接分项，也可选分项和辅助指标。其他查询至少选择一个正式指标。同范围、同期间、同方法所需的指标合并提交，包括正式值、变化额和增幅。执行器按现有单步、单批容量拆分，同条件已完成来源可复用。",
    }),
    scope: Type.Optional(
      Type.Union([Type.Literal("all_banks"), Type.Literal("named")], {
        description:
          "本次取数的机构范围，通常省略时继承主目标。单机构目标执行ranking且未指定scope/org_names时默认比较包含该机构的授权农商行集合，主机构不变；显式范围优先。named配合org_names选择目标子集，all_banks为授权农商行集合；其他目标外取数用independent。已接纳target_ref仍由宿主绑定。",
      }),
    ),
    org_names: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
        maxItems: 100,
        uniqueItems: true,
        description:
          "scope=named时须填写非空的名称、目录别名或正式编码；all_banks省略或传空数组，不携带具体名单。结合本轮问题与已授权历史选择；首次未指定机构时用参考资料中的账号机构，真正延续原对象时沿用历史机构，已有信息无需用户重复说明。比较多家时保留全部目标。",
      }),
    ),
    date: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          "本次取数的统计期或latest；普通查询省略时继承主目标期间，填写时仅改变本次取数，不改变会话主目标。已接纳target_ref及页面选定期间仍由宿主绑定。旧无目标协议省略时沿用所选机构和指标已确认期间。",
      }),
    ),
    date_calendar: Type.Optional(inquiryDateCalendarSchema),
    method: Type.Union(
      [
        Type.Literal("observe"),
        Type.Literal("compare"),
        Type.Literal("trend"),
        Type.Literal("ranking"),
        Type.Literal("structure"),
        Type.Literal("filter"),
      ],
      {
        description:
          "observe读取正式指标及变动分布；compare从同一指标的不同期间值计算变化；trend查询多个统计期的变化，structure按正式指标关系计算结构；ranking用于排名和榜内列值；按条件找机构、统计命中家数用filter，正式增减方向也是筛选条件（以0为界），多个条件用criteria取交集。先筛后比组内极值只传筛选条件，查看matched_extrema。仅先排榜再筛选时传rank_by和top_n。",
      },
    ),
    criteria: Type.Optional(Type.Array(Type.Object({
      metric_ref: Type.String({minLength: 1}),
      operator: Type.Union([Type.Literal("gt"), Type.Literal("gte"), Type.Literal("lt"), Type.Literal("lte")]),
      value: Type.String({pattern: "^-?[0-9]{1,30}(\\.[0-9]{1,20})?$", maxLength: 52}),
      unit: Type.String({minLength: 1, maxLength: 12}),
      source: Type.Optional(Type.Object({
        kind: Type.Union([Type.Literal("quantity"), Type.Literal("positive_change"), Type.Literal("negative_change"), Type.Literal("inherit")]),
        excerpt: Type.String({minLength: 1, maxLength: 500}),
      }, {additionalProperties: false, description: "本轮新增或调整条件，摘录该指标新阈值的原文（共用单位摘录整个区间）；继承条件用inherit并摘录授权沿用或本轮仅改变其他条件的原文；原操作、指标、数值与单位必须和父目标一致。正式比较指标仅表述增减方向时，用positive_change或negative_change并引用对应原文，边界为0。"})),
    }, {additionalProperties: false}), {
      minItems: 1, maxItems: 12,
      description: "filter的全部条件；同一组同时满足，仅作排序的指标无需条件。阈值使用十进制字符串和用户原单位，不自行缩放。例如低于1.8%为lt、1.8、%。",
    })),
    filter_groups: Type.Optional(Type.Array(
      Type.Array(Type.Integer({minimum: 1, maximum: 12}), {minItems: 1, maxItems: 12, uniqueItems: true}),
      {minItems: 1, maxItems: 12, description: "一次回答多个筛选子问时，每组列出属于该子问的criteria序号（从1开始）。每个条件恰好列一次；每组独立计算一份名单和家数。单一交集可省略，沿用父目标时默认保持已执行分组。"},
    )),
    rank_by: Type.Optional(Type.String({minLength: 1, description:
      "引用metric_refs中决定名次的指标本身，无需另找排名指标。ranking指定rank_by时，其余指标仅列榜内机构同日值，省略则各指标分别排名。filter指定rank_by时只在榜内按criteria筛选，不补位。求命中组内极值时省略。"})),
    comparisons: Type.Optional(
      Type.Array(Type.Union([Type.Literal("mom"), Type.Literal("yoy"), Type.Literal("ytd")]), {
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
        description: "compare按两期观测值计算：mom取上月同日、yoy取上年同日、ytd取上年末。用observe读取已发布的正式比较指标时，此字段选择本轮用户要求的期间，其基期按指标定义。",
      }),
    ),
    comparison_basis: Type.Optional(Type.Literal("period_values", {
      description: "归因同时查询当日值及对应的正式差额时，仅在用户还要求比较这两项指标各自的两期观测值时填写，配合compare和comparisons。仅解释已发布的变动额时使用observe。",
    })),
    top_n: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 100,
        description:
          "排名数量；省略时返回本次授权机构范围内的完整排名，最多100家。用户只要求前/后若干名时明确填写。",
      }),
    ),
    position: Type.Optional(Type.Union([Type.Literal("top"), Type.Literal("bottom")])),
    relation_id: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
  },
  { additionalProperties: false },
);
export type QueryInput = Static<typeof queryParameters>;

/** 普通取值允许直接提交目录全名或别名。整批确认后再注册引用，避免只查到部分指标。 */
async function resolveObservationTerms(input: QueryInput, request: AskMetricRequestContext, signal?: AbortSignal) {
  const bindings = catalogBindingState(request);
  const terms = input.metric_refs.filter(ref => !Object.hasOwn(bindings, ref) && !Object.hasOwn(bindings, `code:${ref}`));
  // 未签发的短引用仍由原绑定校验拒绝，不能在同批解析名称时恰好为它分配一个指标。
  if (!terms.length || terms.some(term => /^k\d+$/.test(term) || !term.trim() || term.length > 200)) return input;

  const batch = await request.backend.analysisBindMetrics(terms, { signal, resolveTerms: true });
  const matches = records(batch.term_matches);
  const items = records(batch.items);
  const resolved = new Map<string, string>();
  const unresolved = [];
  for (const term of terms) {
    const options = matches.filter(row => row.term === term);
    const match = options.length === 1 ? options[0] : undefined;
    const code = match?.code;
    const descriptors = items.filter(item => item.code === code);
    const item = descriptors.length === 1 ? descriptors[0] : undefined;
    if (typeof code === "string" && code.trim() && !match?.candidates && item &&
        typeof item.name === "string" && item.name.trim() && typeof item.binding_ref === "string" &&
        item.binding_ref.trim() && (item.match_type === undefined || item.match_type === "exact")) {
      resolved.set(term, code);
    } else {
      const candidates = records(match?.candidates).map(({ code, name, unit, value_basis }) => ({ code, name, unit, value_basis }));
      unresolved.push({ term, candidates });
    }
  }
  if (unresolved.length) {
    return error("ANALYSIS_BINDING_INVALID", "本批尚未取数。请核对候选口径，缺少候选时用metric_search检索。",
      { unresolved }, ["metric_refs"], { validation_stage: "binding_resolution" });
  }
  const codes = new Set(resolved.values());
  catalogBindingView(request, items.filter(item => typeof item.code === "string" && codes.has(item.code)));
  return { ...input, metric_refs: input.metric_refs.map(ref => resolved.get(ref) ?? ref) };
}

/** 正式比较指标本身就是两期比较结果，按本轮的期间选择取数，无须再次计算差额。 */
function selectReportedComparisons(input: QueryInput, request: AskMetricRequestContext) {
  const catalog = analysisCandidates(request);
  const entries = input.metric_refs.map(ref => {
    const metric = catalog.find(item => item.binding_ref === ref || item.code === ref);
    const basis = metric?.value_basis;
    const period = formalDifferencePeriod(basis?.endsWith("增幅") ? basis.slice(0, -2) : basis);
    return {ref, metric, period};
  });
  const available = new Set(entries.flatMap(({period}) => period ? [period] : []));
  if (!available.size) return input;
  if (!input.comparisons) return input;
  if (input.comparisons.some(period => !available.has(period)))
    return error("ANALYSIS_BINDING_INVALID", "所选期间缺少对应的正式比较指标，请补齐metric_refs或使用compare查询基础指标。", undefined, ["comparisons","metric_refs"]);
  const {comparisons, ...observation} = input;
  return {...observation, metric_refs:entries.filter(({period}) => !period || comparisons.includes(period)).map(({ref}) => ref)};
}

/** 识别同批的正式差额与基础指标，以区分读取已发布差额和重新比较两期观测值。 */
function hasPairedCatalogDifferences(metrics: AnalysisCandidate[], period: "mom" | "yoy" | "ytd"): boolean {
  const basis = { mom: "较上月", yoy: "较同期", ytd: "较年初" }[period];
  const balances = metrics.filter(metric => metric.value_basis === "当日数");
  const differences = metrics.filter(metric => metric.value_basis === basis);
  if (!balances.length || balances.length !== differences.length || metrics.length !== balances.length * 2) return false;
  const family = (metric: AnalysisCandidate) => metric.source_metric_code && metric.base_name
    ? JSON.stringify([metric.source_metric_code, metric.base_name]) : undefined;
  const baseFamilies = new Set(balances.map(family));
  const differenceFamilies = new Set(differences.map(family));
  return !baseFamilies.has(undefined) && baseFamilies.size === balances.length &&
    differenceFamilies.size === baseFamilies.size && [...baseFamilies].every(key => differenceFamilies.has(key));
}
const availabilityParameters = Type.Object(
  {
    target_change: queryParameters.properties.target_change,
    target_ref: queryParameters.properties.target_ref,
    independent: queryParameters.properties.independent,
    dimension: Type.Optional(Type.Union([Type.Literal("dates"),Type.Literal("metrics")])),
    coverage: Type.Optional(coverageKind),
    metric_refs: Type.Optional({...queryParameters.properties.metric_refs, minItems: 1}),
    scope: queryParameters.properties.scope,
    org_names: queryParameters.properties.org_names,
    start: Type.Optional(
      Type.String({
        pattern: "^\\d{4}-\\d{2}-\\d{2}$",
        description: "限定日期覆盖区间时与end成对填写；都省略时查看所选指标和机构的全部已有日期。",
      }),
    ),
    end: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
    page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
  },
  { additionalProperties: false },
);
const readParameters = Type.Object(
  {
    run_ref: Type.String({ minLength: 1, maxLength: 128 }),
    summary_only: inquirySummaryOnlySchema,
    focus: Type.Optional(Type.Object({
      org_code: Type.String({ minLength: 1, maxLength: 200 }),
      metric_codes: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 4, uniqueItems: true }),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false, description: "指定一家机构和至多4个指标，回读原榜排名行及统计，或读取本轮主题省略明细。offset仅用于主题分页。" })),
  },
  { additionalProperties: false },
);
export interface InquiryEvidence extends AnalysisEvidence {
  conversation_id: string;
  query_key?: string;
  resolved_query_key?: string;
  batch_metric_keys?: Record<string, string>;
  inquiry_date?: QueryDate;
  inquiry_scope?: ResolvedOrganizations;
  unavailable_target_metrics?: string[];
  unavailable_target_metric_codes?: string[];
  catalog_service_notice?: string;
  catalog_service_metric_codes?: string[];
  complete?: boolean;
  unresolved_org_notice?: string;
  actual_dates?: string[];
  time_variants?: TimeAlternative[];
  inquiry_target?: {
    target_ref: string;
    source: InquiryAcceptedTarget["source"];
    metric_codes: string[];
    metric_refs: string[];
    organizations: ResolvedOrganizations;
    target_organizations?: ResolvedOrganizations;
    comparison_organizations?: ResolvedOrganizations;
    time?: QueryDate;
  };
}
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const records = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(record) : [];
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && !!item)
    : [];

function error(
  code: string,
  message: string,
  resolution?: unknown,
  correctionFields?: readonly (keyof QueryInput | "start" | "end")[],
  validation?: { validation_stage?: string; target_ref?: string },
) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ code, message, ...(resolution ? { resolution } : {}) }),
      },
    ],
    details: {
      kind: "inquiry_query_error",
      status: "error",
      code,
      ...(resolution ? { resolution } : {}),
      ...(record(resolution).status ? { resolution_status: record(resolution).status } : {}),
      ...(correctionFields ? { correction_fields: correctionFields } : {}),
      ...validation,
    },
  };
}

function comparisonReferences(items: readonly ComparisonConclusion[]) {
  return items.map(({ ref, metric_name, org_name, date, period, direction }) =>
    ({ ref, metric_name, org_name, date, period, direction }));
}

function dateResolutionMessage(resolution: FieldResolution): string {
  switch (resolution.metadata?.reason) {
    case "unsupported_expression":
    case "invalid_conversion":
      return calendarCorrection;
    case "missing_anchor":
      return "没有可以平移的唯一历史期间。请保留原目标，按上下文补齐原期间或确认基期。";
    case "invalid_calendar":
      return "日期在日历上不成立。若原话就是这个期间，请用clarification请用户确认期间；若摘录有误则按原话修正，不得改查latest或替代日期。";
    case "incomplete_range":
      return "日期区间缺少边界，请从已有上下文补齐原期间，仍不明确时澄清缺失边界；不能用单个日期或latest代替原区间。";
    default:
      return "取数日期未确定，请按返回原因修正期间原表达或日历换算，不能改成默认最新。";
  }
}
function successful(value: unknown): value is InquiryEvidence {
  return (
    !!value &&
    typeof value === "object" &&
    (value as AnalysisEvidence).kind === "analysis_evidence" &&
    (value as AnalysisEvidence).status === "succeeded"
  );
}
async function laneEvidence(
  request: AskMetricRequestContext,
  messages?: AgentMessage[],
): Promise<InquiryEvidence[]> {
  const receipts = (messages ?? (await request.turnMessages?.()) ?? []).flatMap((message) =>
    message.role === "toolResult" && !message.isError
      ? [message.details as unknown, ...businessEvidences(message.details)]
      : [],
  );
  // k 引用只从当前分支真实工具回执恢复，不接受模型提交的历史或绑定表。
  restoreAnalysisDiscovery(request, receipts);
  return receipts
    .filter(successful)
    .filter((item, index, all) => all.findIndex((other) => other === item) === index);
}
function bindingSnapshot(request: AskMetricRequestContext) {
  return { binding_map: catalogBindingState(request), candidate_map: analysisCandidates(request) };
}

/** 失败仍保留正式目录身份，便于核对部分纠正；不把它转为成功取数证据。 */
function queryReceipt(
  result: AgentToolResult<unknown>,
  request: AskMetricRequestContext,
  summaryOnly?: boolean,
) {
  const failed = "isError" in result && result.isError === true;
  if (summaryOnly === true) request.inquirySummaryOnly = true;
  if (!failed && !request.inquirySummaryOnly) return result;
  // 本轮展示偏好随回执投影，参数修正也不能将它写入下一轮继承的业务目标。
  return { ...result, details: {
    ...record(result.details),
    ...(failed ? bindingSnapshot(request) : {}),
    ...(request.inquirySummaryOnly ? { inquiry_summary_only: true } : {}),
  } };
}

interface CatalogSearchPage {
  keyword: string;
  page: number;
  page_size: number;
  total: number;
  has_more: boolean;
  exact_refs: string[];
  pagination_reuse_safe: boolean;
}

/** 词法总量不覆盖语义推荐；故障恢复和可能截断的建议不能按零命中跨页复用。 */
function catalogPaginationReusable(value: unknown): boolean {
  const data = record(value);
  if (typeof data.pagination_reuse_safe === "boolean") return data.pagination_reuse_safe;
  return (data.semantic_retrieval === undefined || record(data.semantic_retrieval).status === "disabled") &&
    !(Array.isArray(data.semantic_suggestions) && data.semantic_suggestions.length) &&
    !records(data.items).some(item => item.match_type === "semantic");
}

function catalogSearchPage(value: unknown): CatalogSearchPage | undefined {
  const data = record(value);
  const { keyword, page, page_size: pageSize, total, has_more: hasMore } = data;
  if (
    typeof keyword !== "string" ||
    typeof hasMore !== "boolean" ||
    typeof page !== "number" ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    typeof pageSize !== "number" ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0
  )
    return undefined;
  return {
    keyword,
    page,
    page_size: pageSize,
    total,
    has_more: hasMore,
    exact_refs: strings(data.exact_refs),
    pagination_reuse_safe: catalogPaginationReusable(data),
  };
}

/** 只采用本轮实际检索回执；旧轮次或缺少分页元数据不能成为停止依据。 */
function catalogSearchPages(messages: AgentMessage[]): CatalogSearchPage[] {
  return currentTurnMessages(messages).flatMap((message) => {
    if (message.role !== "toolResult" || message.toolName !== "metric_search" || message.isError)
      return [];
    const details = record(message.details);
    if (
      details.kind !== "analysis_catalog" ||
      details.status !== "succeeded" ||
      !Array.isArray(details.search_pages)
    )
      return [];
    const originalResults = records(toolView(message)?.results);
    return details.search_pages.flatMap((value: unknown) => {
      const page = catalogSearchPage(value);
      const original = page && originalResults.find(result => result.keyword === page.keyword &&
        result.page === page.page && result.page_size === page.page_size);
      if (page && original) page.pagination_reuse_safe = catalogPaginationReusable(original);
      return page ? [page] : [];
    });
  });
}

function exhaustedCatalogPage(pages: CatalogSearchPage[], keyword: string, page: number, pageSize: number) {
  const previous = pages.filter(item => item.keyword === keyword), latest = previous.at(-1);
  return latest?.pagination_reuse_safe && previous.some(item => !item.has_more && item.total === latest.total && item.pagination_reuse_safe) &&
    (page > 1 || latest.total === 0) && (page - 1) * pageSize >= latest.total ? latest : undefined;
}

function toolView(message: AgentMessage): Record<string, unknown> | undefined {
  if (message.role !== "toolResult" || message.content.length !== 1 || message.content[0]?.type !== "text") return;
  try {
    return record(JSON.parse(message.content[0].text));
  } catch {
    return;
  }
}

const catalogMatchStrength = new Map([["lexical", 1], ["contains", 2], ["exact", 3]]);

function catalogLeadKeys(page: Record<string, unknown>): string[] {
  return ["related_metrics", "relations", "topic_hints", "semantic_suggestions"].flatMap(
    field => records(page[field]).map(item => businessKey([field, item])),
  );
}

/** 只比较本轮实际展示过的正式匹配和目录线索，累计快照不能证明某个候选已经展示。 */
function shownCatalogEvidence(messages: AgentMessage[], operationId: string) {
  const matches = new Map<string, number>(), leads = new Set<string>();
  for (const receipt of currentTurnMessages(messages)) {
    if (receipt.role !== "toolResult" || receipt.toolName !== "metric_search" || receipt.isError) continue;
    const details = record(receipt.details);
    if (details.kind !== "analysis_catalog" || details.status !== "succeeded" || details.execution_turn_id !== operationId) continue;
    const bindings = record(details.binding_map);
    for (const page of records(toolView(receipt)?.results)) {
      for (const key of catalogLeadKeys(page)) leads.add(key);
      for (const match of records(page.matches ?? page.items)) {
        const binding = bindings[String(match.binding_ref)];
        const strength = catalogMatchStrength.get(String(match.match_type));
        if (typeof binding === "string" && strength) matches.set(binding, Math.max(strength, matches.get(binding) ?? 0));
      }
    }
  }
  return {matches, leads};
}

function verifiedCandidatePage(result: Record<string, unknown>): CatalogSearchPage | undefined {
  const page = catalogSearchPage(result);
  const status = record(result.semantic_retrieval).status;
  if (!page || result.has_more_relations || result.error_code ||
      (status !== undefined && status !== "succeeded" && status !== "disabled")) return;
  const remaining = page.total - (page.page - 1) * page.page_size;
  if (remaining > 0 && page.has_more === (remaining > page.page_size) &&
      records(result.items).length === Math.min(remaining, page.page_size)) return page;
}

function earlierCandidatePagesSeen(page: CatalogSearchPage, previousPages: CatalogSearchPage[]): boolean {
  const seen = new Set(previousPages.filter(prior => prior.keyword === page.keyword &&
    prior.page_size === page.page_size && prior.total === page.total).map(prior => prior.page));
  for (let prior = 1; prior < page.page; prior++) if (!seen.has(prior)) return false;
  return true;
}

type CatalogReceipt = Extract<AgentMessage, {role: "toolResult"}>;

export function completedEmptyPages(receipt: CatalogReceipt | undefined, operationId: string): CatalogSearchPage[] {
  if (!receipt || receipt.toolName !== "metric_search" || receipt.isError) return [];
  const details = record(receipt.details);
  if (details.kind !== "analysis_catalog" || details.status !== "succeeded" || details.execution_turn_id !== operationId)
    return [];
  const pages: CatalogSearchPage[] = [];
  for (const result of records(toolView(receipt)?.results)) {
    const page = catalogSearchPage(result);
    if (!page || !page.pagination_reuse_safe || page.has_more ||
        (page.total !== 0 && result.pagination_status !== "exhausted") ||
        records(result.related_metrics).length || records(result.matches).length || records(result.items).length)
      return [];
    pages.push(page);
  }
  return pages;
}

/** 完整空页已提醒复用，或两批补查均为空，再核对下一批动作是否已查尽。 */
export function catalogSearchStalled(
  calls: readonly {name: string; arguments: unknown}[],
  request: AskMetricRequestContext,
  messages: AgentMessage[],
): boolean {
  if (!calls.length || request.inquiryAdmission?.targets.length) return false;
  const planned = [];
  for (const call of calls) {
    if (call.name !== "metric_search" || !Check(searchParameters, call.arguments)) return false;
    planned.push(call.arguments);
  }
  const current = currentTurnMessages(messages);
  const batches = current.filter(message => message.role === "assistant").slice(-2);
  if (!batches.length) return false;
  const history = current.filter(message => message.role === "toolResult");
  // 不能把未解决的服务失败解释为正常的目录缺口。
  if (history.some(message => message.isError || ["error", "failed"].includes(String(record(message.details).status)))) return false;
  const receipts = new Map(history.map(message => [message.toolCallId, message]));
  const pages: CatalogSearchPage[] = [];
  let reuseNotified = false;
  for (const batch of batches.reverse()) {
    const actions = batch.content.filter(block => block.type === "toolCall");
    if (!actions.length) return false;
    let batchReused = true;
    for (const action of actions) {
      if (action.name !== "metric_search") return false;
      const receipt = receipts.get(action.id);
      const empty = completedEmptyPages(receipt, request.operationId);
      if (!empty.length) return false;
      pages.push(...empty);
      if (record(receipt?.details).no_new_evidence === true) reuseNotified = true;
      else batchReused = false;
    }
    // 整批空页均已提示复用，之前确实有过原始检索，无需上一批也恰好搜索空页。
    if (batchReused) break;
    if (batches.length < 2) return false;
  }
  // 有正式候选时先保留一次复用提示，让模型用候选取数或说明口径。
  if (!reuseNotified && (analysisCandidates(request).length || history.some(message =>
    records(record(message.details).candidate_map).length > 0))) return false;
  pages.unshift(...catalogSearchPages(messages));
  // 只关闭已经拿到完整空页的动作；同义表达、尚未检索的其他指标仍按原预算执行。
  return planned.every(input => input.keywords.every(keyword =>
    !!exhaustedCatalogPage(pages, keyword.trim(), input.page ?? 1, input.page_size ?? 12)));
}

/** 复用已完成的原页，不用累计候选冒充该页，也不重新注册已签发的短引用。 */
function reusableCatalogPage(
  request: AskMetricRequestContext, messages: AgentMessage[], keyword: string, page: number, pageSize: number,
): Record<string, unknown> | undefined {
  const bindings = catalogBindingState(request);
  for (const message of currentTurnMessages(messages).reverse()) {
    if (message.role !== "toolResult" || message.toolName !== "metric_search" || message.isError) continue;
    const details = record(message.details);
    if (details.kind !== "analysis_catalog" || details.status !== "succeeded" ||
      details.execution_turn_id !== request.operationId) continue;
    const view = toolView(message);
    const original = records(view?.results).find(result => result.keyword === keyword && catalogSearchPage(result) &&
      (result.total === 0 && result.has_more === false && catalogPaginationReusable(result) || result.page === page && result.page_size === pageSize));
    if (!original || original.pagination_status === "exhausted" && original.total !== 0) continue;
    if (record(original.semantic_retrieval).status === "unavailable") return;
    const descriptors = records(view?.items);
    const items = Array.isArray(original.items) ? records(original.items) : records(original.matches).map(match => {
      const descriptor = descriptors.find(item => item.binding_ref === match.binding_ref);
      return descriptor ? { ...descriptor, ...match } : undefined;
    });
    if (items.some(item => !item)) return;
    const savedBindings = record(details.binding_map);
    if ([...items, ...records(original.related_metrics)].some(item => item && typeof item.binding_ref === "string" &&
      (savedBindings[item.binding_ref] !== savedBindings[`code:${String(item.code)}`] ||
        savedBindings[item.binding_ref] !== bindings[item.binding_ref] ||
        savedBindings[`code:${String(item.code)}`] !== bindings[`code:${String(item.code)}`]))) return;
    // 仅完整词法结果可跨页复用；语义建议保持原页信息，不用空壳替代原回执。
    return { ...original, page, page_size: pageSize, items, reused: true, no_new_evidence: true,
      ...(original.total === 0 && catalogPaginationReusable(original) ? { pagination_status: page > 1 ? "exhausted" : undefined } : {}),
      reuse_notice: "本次复用已返回的原候选、建议和分页信息，没有新增检索结果。已有适用候选可直接取数，缺失定义不会通过重读补齐。" };
  }
  return;
}
async function conversationId(request: AskMetricRequestContext, signal?: AbortSignal) {
  let conversation = await request.commands.getConversationId();
  if (!conversation) {
    conversation = (await request.backend.createAgentQueryContext(request.sessionId, { signal }))
      .conversation_id;
    await request.commands.setConversationId(conversation);
  }
  return conversation;
}
const STEP_METRIC_LIMIT = 12;
const PLAN_REQUIREMENT_LIMIT = 8;
function chunks<T>(values: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );
}
function reusableMetadataBlockers(
  sources: EvidenceReference[], request: AskMetricRequestContext, refs: string[],
  orgs: ResolvedOrganizations, date: QueryDate, input: QueryInput,
): {sources: EvidenceReference[]; refs: string[]; blockers: Map<string, InquiryMetadataBlocker[]>} {
  const reusedSources: EvidenceReference[] = [], reusedRefs = new Set<string>();
  const blockers = new Map<string, InquiryMetadataBlocker[]>();
  // 联合筛选与共同日期均依赖完整指标集合。
  if (input.method === "filter" || input.rank_by || date.date_selection === "latest_common") return {sources: [], refs: [], blockers};
  for (const source of sources) {
    const evidence = source.evidence as InquiryEvidence, steps = evidence.plan?.steps;
    const first = steps?.[0];
    if (evidence.execution_turn_id !== request.operationId || !first || first.method === "filter") continue;
    // 只放宽方法身份；用户、轮次、目标、正式绑定版本及授权后机构期间仍须与原请求一致。
    const originalInput: QueryInput = {purpose: input.purpose, metric_refs: input.metric_refs, method: first.method,
      ...(input.target_ref ? {target_ref: input.target_ref} : {}),
      ...(first.comparisons ? {comparisons: first.comparisons} : {}),
      ...(first.position ? {position: first.position} : {}),
      ...(first.top_n !== undefined ? {top_n: first.top_n} : {}),
      ...(first.relation_id ? {relation_id: first.relation_id} : {})};
    if (steps.some(step => step.method !== first.method || JSON.stringify(step.comparisons) !== JSON.stringify(first.comparisons)
      || step.position !== first.position || step.top_n !== first.top_n || step.relation_id !== first.relation_id)) continue;
    const sourceRefs = [...new Set(steps.flatMap(step => step.metric_refs))];
    const key = queryIdentity(request, sourceRefs, orgs, date, originalInput);
    if (key !== evidence.query_key && key !== evidence.resolved_query_key) continue;
    const unavailable = inquiryMetadataBlockers({...evidence});
    const covered = refs.filter(ref => !reusedRefs.has(ref) && sourceRefs.includes(ref)
      && evidence.metric_descriptors.some(metric => metric.binding_ref === ref && unavailable.some(item => item.metric_code === metric.code)));
    if (!covered.length) continue;
    const codes = new Set(evidence.metric_descriptors.filter(metric => covered.includes(metric.binding_ref)).map(metric => metric.code));
    reusedSources.push(source);
    covered.forEach(ref => reusedRefs.add(ref));
    blockers.set(source.ref, unavailable.filter(item => codes.has(item.metric_code)));
  }
  return {sources: reusedSources, refs: [...reusedRefs], blockers};
}

function reusableObserveSubset(
  sources: EvidenceReference[],
  request: AskMetricRequestContext,
  refs: string[],
  orgs: ResolvedOrganizations,
  date: QueryDate,
  input: QueryInput,
): EvidenceReference | undefined {
  if (input.method !== "observe") return undefined;
  return sources.find(({ evidence: source }) => {
    const evidence = source as InquiryEvidence;
    const steps = evidence.plan?.steps;
    if (
      evidence.execution_turn_id !== request.operationId ||
      (record(evidence).complete !== true && queryResultStatus(evidence).status !== "completed") ||
      !Array.isArray(steps) ||
      !steps.length ||
      steps.some((step) => record(step).method !== "observe")
    )
      return false;
    const sourceRefs = [...new Set(steps.flatMap((step) => strings(record(step).metric_refs)))];
    if (sourceRefs.length <= refs.length || refs.some((ref) => !sourceRefs.includes(ref)))
      return false;
    // 仅放宽指标集合，仍用原身份核对当前用户、轮次、目标、机构范围与期间。
    const sourceKey = queryIdentity(request, sourceRefs, orgs, date, input);
    return sourceKey === evidence.query_key || sourceKey === evidence.resolved_query_key;
  });
}

/** 主题已执行的普通观测（包括正常缺数）可覆盖后续局部补查；只收敛新主题路径。 */
function reusableTopicObservations(
  sources: EvidenceReference[], request: AskMetricRequestContext, refs: string[],
  orgs: ResolvedOrganizations, date: QueryDate, input: QueryInput,
): { sources: EvidenceReference[]; refs: string[] } | undefined {
  if (input.method !== "observe" || input.comparisons?.length || input.relation_id) return;
  const candidates = analysisCandidates(request);
  const bindings = catalogBindingState(request);
  const reusedSources: EvidenceReference[] = [], reusedRefs = new Set<string>();
  for (const source of sources) {
    const evidence = source.evidence as InquiryEvidence;
    const topic = record(record(evidence).topic_execution);
    if (evidence.execution_turn_id !== request.operationId || topic.completed !== true ||
      !orgs.codes.every(code => evidence.inquiry_scope?.codes.includes(code))) continue;
    // 两个方案都请求 latest 时，一个已按共同日落到固定日期，不能据此证明另一个指标的最新日。
    if (!isDeepStrictEqual(evidence.inquiry_date, date)) continue;
    const completed = new Set(strings(topic.completed_metric_codes));
    const sourceRefs = new Set((evidence.plan?.steps ?? []).flatMap(step => strings(record(step).metric_refs)));
    const covered = refs.filter(ref => !reusedRefs.has(ref) && sourceRefs.has(ref) && candidates.some(item => bindings[item.binding_ref] === ref && completed.has(item.code)));
    if (covered.length) { reusedSources.push(source); covered.forEach(ref => reusedRefs.add(ref)); }
  }
  return reusedSources.length ? { sources: reusedSources, refs: [...reusedRefs] } : undefined;
}

function dateValue(value: unknown): QueryDate | undefined {
  if (!value || typeof value !== "object") return undefined;
  const time = value as {
    preset?: string;
    date_selection?: string;
    record_selection?: string;
    start?: string;
    end?: string;
    dates?: string[];
  };
  if (time.preset === "latest" || time.date_selection === "latest_snapshot")
    return { date_selection: "latest_snapshot", anchor_date: businessDate() };
  if (!time.start || !time.end) return undefined;
  return {
    date_selection:
      time.record_selection ??
      time.date_selection ??
      (time.start === time.end || time.dates ? "exact" : "available_in_range"),
    start: time.start,
    end: time.end,
    ...(time.dates ? { dates: time.dates } : {}),
  };
}
function resolvedTimeAlternative(
  resolution: FieldResolution,
  date: QueryDate | undefined,
): TimeAlternative | undefined {
  const alternative = resolution.alternative;
  // 备选只属于同次解析实际采用的期间，不能从查询结果或旧目标反推。
  if (
    resolution.status !== "resolved" ||
    !date ||
    JSON.stringify(date) !== JSON.stringify(dateValue(resolution.value)) ||
    !alternative ||
    typeof alternative.label !== "string" ||
    !alternative.label.trim() ||
    typeof alternative.start !== "string" ||
    typeof alternative.end !== "string" ||
    !isCalendarDate(alternative.start) ||
    !isCalendarDate(alternative.end) ||
    alternative.start > alternative.end
  )
    return undefined;
  return { label: alternative.label, start: alternative.start, end: alternative.end };
}
/** 按用户回合保留最近业务条件；旧查询缺少条件也是边界，不能穿透到更早分析。 */
function queryContexts(messages: AgentMessage[]) {
  let current: QuerySourceContext[] = [],
    previous: QuerySourceContext[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (current.length) previous = current;
      current = [];
      continue;
    }
    if (message.role !== "toolResult") continue;
    const entries = businessEvidences(message.details);
    const contexts = (entries.length ? entries : [message.details])
      .map((source) => sourceConditions(source, message))
      .filter((value): value is NonNullable<typeof value> => value !== undefined);
    current.push(...contexts);
  }
  return { current, previous };
}

function inheritedDates(
  contexts: ReturnType<typeof queryContexts>,
  metrics: Array<{ code: string; ref: string }>,
  orgCodes: string[],
  override?: { start: string; end: string },
) {
  const { current, previous } = contexts;
  const groups = new Map<string, { metric_refs: string[]; org_codes: string[]; date: QueryDate }>();
  const missing: Array<{ metric_ref: string; org_codes: string[] }> = [];
  for (const metric of metrics) {
    const byOrganization = new Map<string, QueryDate | undefined>();
    for (const source of [...previous, ...current])
      for (const [org, date] of source.metric_dates.get(metric.code) ?? [])
        byOrganization.set(
          org,
          override
            ? {
                ...override,
                date_selection:
                  override.start === override.end
                    ? "exact"
                    : (source.range_selection ?? "available_in_range"),
              }
            : date,
        );
    // 换到未查过的机构，只能沿用该指标唯一已确认的期间；不从其他指标或最后一笔查询猜日期。
    const uniqueDates = [
      ...new Map([...byOrganization.values()].map((date) => [JSON.stringify(date), date])).values(),
    ];
    const fallback =
      uniqueDates.length === 1
        ? uniqueDates[0]
        : override && !byOrganization.size
          ? dateValue(override)
          : undefined;
    const metricGroups = new Map<string, { org_codes: string[]; date: QueryDate }>();
    const unresolved: string[] = [];
    for (const org of orgCodes) {
      const date = byOrganization.has(org) ? byOrganization.get(org) : fallback;
      if (!date) {
        unresolved.push(org);
        continue;
      }
      const key = JSON.stringify(date),
        group = metricGroups.get(key) ?? { org_codes: [], date };
      group.org_codes.push(org);
      metricGroups.set(key, group);
    }
    if (unresolved.length) missing.push({ metric_ref: metric.ref, org_codes: unresolved });
    for (const value of metricGroups.values()) {
      value.org_codes.sort();
      const key = JSON.stringify(value),
        group = groups.get(key) ?? { metric_refs: [], ...value };
      group.metric_refs.push(metric.ref);
      groups.set(key, group);
    }
  }
  return { groups: [...groups.values()], missing };
}

function sameOrganizationCodes(left: string[] = [], right: string[] = []) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

function sameDynamicScope(accepted: ResolvedOrganizations, value: ResolvedOrganizations) {
  const scope = accepted.scope;
  if (
    !value.scope_fingerprint ||
    value.codes.length !== value.names?.length ||
    new Set(value.codes).size !== value.codes.length ||
    !scope ||
    !value.scope
  )
    return false;
  // 未固化的动态定义取当前成员；已固化的快照允许刷新签名，不允许静默增减成员。
  if (
    accepted.scope_fingerprint &&
    (!sameOrganizationCodes(value.codes, accepted.codes) ||
      !sameOrganizationCodes(value.scope_gap_org_codes, accepted.scope_gap_org_codes))
  )
    return false;
  if (scope.kind === "children_of")
    return value.scope.kind === scope.kind && scope.parent_code === value.scope.parent_code;
  return (
    value.scope.kind === scope.kind &&
    value.scope.cohort === scope.cohort &&
    sameOrganizationCodes(scope.exclude_codes, value.scope.exclude_codes) &&
    !scope.exclude_codes?.some((code) => value.codes.includes(code))
  );
}

async function queryOrganizations(
  input: Pick<QueryInput, "org_names"> & {scope?: QueryInput["scope"] | "exclude"; excludeCodes?: string[]},
  request: AskMetricRequestContext,
  signal?: AbortSignal,
  accepted?: ResolvedOrganizations,
  prior?: ResolvedOrganizations,
  messages?: AgentMessage[],
  change?: "add" | "remove" | "resolve_pending",
): Promise<ResolvedOrganizations | ReturnType<typeof error>> {
  const history = messages ?? await request.turnMessages?.() ?? [];
  const facts = preparedDiscovery(history,request.operationId);
  const verified = facts?.scope ? facts : partialOrganizations(history, request.operationId);
  const partial = verified?.pending.length ? verified : undefined;
  if (verified && (accepted || input.scope !== "named"))
    return error("ANALYSIS_SCOPE_UNRESOLVED", "点名机构尚未全部确认，不能切换到其他范围。");
  if (accepted) {
    const scope = accepted.scope;
    const resolved = scope
      ? await request.backend.resolveOrganizationScope(
          scope.kind === "authorized_cohort"
            ? { ...scope, sourceText: request.originalMessage }
            : {
                kind: "children_of",
                parentName: scope.parent_code,
                sourceText: request.originalMessage,
              },
          { signal },
        )
      : await request.backend.resolveBusinessField("organization", accepted.codes, { signal });
    const value = resolved.value as ResolvedOrganizations | undefined;
    if (resolved.status !== "resolved" || !value?.codes?.length)
      return error(
        "ANALYSIS_SCOPE_UNRESOLVED",
        "已确认的机构暂时无法核验，请按返回结果补齐条件，不能改用账号机构。",
        resolved,
      );
    if (scope ? !sameDynamicScope(accepted, value) : !verifiedOrganizationCodes(resolved, accepted.codes))
      return error(
        "INQUIRY_TARGET_SCOPE_CHANGED",
        "机构解析结果与已确认目标不同，请重新确认机构，不能静默替换。",
      );
    return value;
  }
  // 模型负责结合问题和可信上下文选对象；执行层只解析显式选择，不从查询顺序猜业务焦点。
  const named = input.scope === "named" || input.scope === "exclude";
  if (
    (!named && input.scope !== "all_banks") ||
    (named && !input.org_names?.length) ||
    (input.scope === "all_banks" && input.org_names?.length)
  )
    return error(
      "ANALYSIS_SCOPE_INVALID",
      "请用named和org_names明确提交本次机构名称或编码，或用all_banks查询有权农商行集合。账号和历史机构已在参考资料中提供，请结合本轮问题选择，无需用户重复说明已有条件。",
    );
  if (named && input.org_names) {
    // 排除项必须有本轮依据，不能借用主体的我行默认值或历史目标。
    // 补项只认本轮依据。剔除可以指向原成员，但不能忽略本轮明确点名的另一个对象。
    const explicit = input.scope === "exclude" || change === "resolve_pending" || change === "add";
    const result = await resolveNamedOrganizations(request, input.org_names, signal, explicit ? {requireSource: true} : {
      trustedCodes: prior?.codes, priorPending: prior?.unresolved_names, accountCode: request.actor.org_code,
    });
    if (result.kind === "invalid")
      return error("ORG_SCOPE_UNAVAILABLE", "机构范围核验暂不可用，不能改用其他机构。");
    if (result.kind === "mismatch" || (change && result.unaccounted.length))
      return error("INQUIRY_TARGET_SCOPE_CHANGED", "请按原问提供机构称呼，不能替换为未核实的对象。");
    const members = queryMembers(result);
    if (members && verified && members.codes.some(code => !verified.history_sources.organizationScopes.flat().includes(code)))
      return error("INQUIRY_TARGET_SCOPE_CHANGED","机构超出本轮已核实的点名范围，请核对取数对象。");
    if (members && partial) {
      const confirmed = partial.history_sources.organizationScopes.flat();
      const pending = partial.pending.flatMap(item => item.excerpt ? [item.excerpt] : []);
      if (pending.length !== partial.pending.length ||
          (!prior && confirmed.some(code => !members.codes.includes(code))))
        return error("INQUIRY_TARGET_SCOPE_CHANGED", "本轮只能按已核实的点名范围取数，不能更改原目标。");
      return {...members, unresolved_names: [...new Set([...pending, ...(members.unresolved_names ?? [])])]};
    }
    if (members) return members;
    return error("ANALYSIS_SCOPE_UNRESOLVED", "机构范围尚未唯一确定，请向用户确认未核实的称呼。",
      result.legacyFailure ?? {status: result.status, pending: result.pending});
  }
  const resolved = await request.backend.resolveOrganizationScope({
    kind: "authorized_cohort",
    cohort: "rural_commercial_banks",
    ...(input.excludeCodes?.length ? {exclude_codes: input.excludeCodes} : {}),
    sourceText: request.originalMessage,
  }, {signal});
  const value = resolved.value as ResolvedOrganizations | undefined;
  return resolved.status === "resolved" && value?.codes?.length && sameDynamicScope({
    codes: [], names: [], scope:{kind:"authorized_cohort", cohort:"rural_commercial_banks",
      ...(input.excludeCodes?.length ? {exclude_codes:input.excludeCodes}:{})},
  }, value)
    ? value
    : error(
        "ANALYSIS_SCOPE_UNRESOLVED",
        "机构范围尚未唯一确定，请按返回候选修正或向用户确认。",
        resolved,
      );
}
function acceptedQueryTarget(
  request: AskMetricRequestContext,
  input: Pick<QueryInput, "target_ref" | "independent">,
  receipts: InquiryEvidence[],
  purpose: "query" | "availability" = "query",
): InquiryAcceptedTarget | ReturnType<typeof error> | undefined {
  const targets = request.inquiryAdmission?.targets ?? [];
  if (input.independent && input.target_ref)
    return error("INQUIRY_TARGET_INVALID", "独立补查不能同时指定已接纳目标。");
  if (input.independent) {
    const incomplete = targets.filter(
      (target) =>
        !target.metrics?.codes.length ||
        target.metrics.codes.some(
          (code) =>
            !receipts.some(
              (receipt) =>
                receipt.execution_turn_id === request.operationId &&
                receipt.inquiry_target?.target_ref === target.targetRef &&
                receipt.inquiry_target.metric_codes.includes(code),
            ),
        ),
    );
    return incomplete.length
      ? error("INQUIRY_TARGET_INCOMPLETE", "请先完成本轮已确认目标的取数，再开始独立补查。", {
          target_refs: incomplete.map((target) => target.targetRef),
        })
      : undefined;
  }
  if (!targets.length)
    return input.target_ref
      ? error("INQUIRY_TARGET_INVALID", "目标引用不属于本轮已接纳条件。")
      : undefined;
  const target = input.target_ref
    ? targets.find((item) => item.targetRef === input.target_ref)
    : targets.length === 1
      ? targets[0]
      : undefined;
  if (!target)
    return error(
      input.target_ref ? "INQUIRY_TARGET_INVALID" : "INQUIRY_TARGET_REQUIRED",
      "请从本轮已接纳目标中明确选择target_ref，不能自动合并不同目标。",
      { target_refs: targets.map((item) => item.targetRef) },
    );
  const needsTime = purpose === "query" && !request.timeOverride;
  const pending = target.pending.filter((item) => item.field !== "time" || needsTime);
  if (
    pending.length ||
    !target.metrics?.codes.length ||
    !target.organizations?.codes.length ||
    (needsTime && !dateValue(target.time))
  )
    return error(
      "INQUIRY_TARGET_UNRESOLVED",
      "已接纳目标仍有未确认或已拒绝的条件，请继续澄清，不能用模型猜测值或默认值取数。",
      { target_ref: target.targetRef, pending },
    );
  return target;
}

async function currentCatalogMetric(request: AskMetricRequestContext, code: string, signal?: AbortSignal) {
  const catalog = await request.backend.analysisCatalog(code, 1, 30, {signal});
  const items = records(catalog.items).filter((item): item is Record<string, unknown> & {binding_ref: string} =>
    item.code === code && item.match_type !== "semantic" && typeof item.binding_ref === "string" && !!item.binding_ref.trim());
  return items.length === 1 ? items[0] : undefined;
}

async function acceptedMetricRefs(
  request: AskMetricRequestContext,
  target: InquiryAcceptedTarget,
  signal?: AbortSignal,
) {
  const codes = [...target.metrics!.codes].sort();
  if (codes.length > MAX_QUERY_METRICS)
    return error(
      "INQUIRY_TARGET_METRIC_LIMIT",
      `同一目标最多查询${MAX_QUERY_METRICS}个指标，请明确拆分查询目标。`,
      {
        target_ref: target.targetRef,
      },
      ["target_ref"],
      { target_ref: target.targetRef },
    );
  const matches: Array<Record<string, unknown> | undefined> = [];
  const serviceErrors = new Map<string, BackendApiError>();
  // 旧目标可以包含100项，目录重绑定保持有限并发，不能一次发出全部请求。
  for (const group of chunks(codes, 8))
    matches.push(
      ...(await Promise.all(
        group.map(async (code) => {
          try {
            return await currentCatalogMetric(request, code, signal);
          } catch (cause) {
            if (signal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500)
              throw cause;
            serviceErrors.set(code, cause);
            return undefined;
          }
        }),
      )),
    );
  const missingCodes = codes.filter((_, index) => !matches[index]);
  const serviceError = serviceErrors.values().next().value;
  if (missingCodes.length === codes.length && serviceError) throw serviceError;
  if (missingCodes.length === codes.length)
    return error(
      "INQUIRY_TARGET_METRIC_UNAVAILABLE",
      "已确认指标未取得当前正式目录引用，请核对目录状态，不能换用相似指标或旧绑定。",
      { target_ref: target.targetRef },
      ["target_ref"],
      { target_ref: target.targetRef },
    );
  catalogBindingView(request, { items: matches.filter((item) => item !== undefined) });
  return {
    refs: codes.filter((_, index) => matches[index]).map(
      (code) => analysisCandidates(request).find((item) => item.code === code)!.binding_ref,
    ),
    missingCodes,
    missingLabels: missingCodes.map(code => {
      const name = target.metrics!.names[target.metrics!.codes.indexOf(code)];
      return name && name !== code ? `${name}（${code}）` : code;
    }),
    serviceErrors,
    serviceError,
  };
}
function reused(source: EvidenceReference, {primary, requestedMetricCodes, metadataBlockers, focus}: {
  primary?: boolean;
  requestedMetricCodes?: string[] | undefined;
  metadataBlockers?: InquiryMetadataBlocker[] | undefined;
  focus?: Static<typeof readParameters>["focus"];
} = {}) {
  const topicCompleted = record(record(source.evidence).topic_execution).completed === true;
  const pendingScope = (source.evidence as InquiryEvidence).unresolved_org_notice;
  const sourceMetricCodes = (source.evidence as AnalysisEvidence).metric_descriptors.map(
    (metric) => metric.code,
  );
  const reuse = {
    kind: "inquiry_query_reuse",
    status: "succeeded",
    reused: true,
    no_new_evidence: true,
    evidence_ref: source.ref,
    run_ref: (source.evidence as AnalysisEvidence).run_ref,
    ...(topicCompleted ? { topic_execution: record(record(source.evidence).topic_execution) } : {}),
    requested_metric_codes: requestedMetricCodes ?? sourceMetricCodes,
    source_metric_codes: sourceMetricCodes,
    ...(pendingScope ? {complete: false, result_completeness: "partial", unresolved_org_notice: pendingScope} : {}),
    ...(metadataBlockers?.length ? {metadata_blockers: metadataBlockers} : {}),
  };
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          topicCompleted
            ? {
                ...reuse,
                notice:
                  "所需指标已包含在本轮已有来源中，本次未重新取数或返回新表体；使用前面的profiles及事实引用交付。仅省略的明细使用analysis_read的focus分页读取，重复无focus读取不会得到更多事实。",
              }
            : {
                ...inquiryEvidenceView({ ...source.evidence }, source.ref, focus),
                ...reuse,
              },
        ),
      },
    ],
    details: {
      ...reuse,
      ...(primary
        ? { inquiry_primary_run_refs: [(source.evidence as AnalysisEvidence).run_ref] }
        : {}),
    },
  };
}

function verifiedRangeEnd(
  request: AskMetricRequestContext, messages: AgentMessage[], refs: string[], target: InquiryTargetSnapshot, anchor?: string,
) {
  const {time, organizations} = target;
  const end = time.end;
  if (!anchor || !time.start || !end || time.start >= end ||
      !["available_in_range", "all_in_range"].includes(time.date_selection)) return false;
  const bindings = catalogBindingState(request);
  const signatures = refs.flatMap(ref => bindings[ref] ?? bindings[`code:${ref}`] ?? []);
  if (!refs.length || signatures.length !== refs.length) return false;
  const scopeKey = availabilityScopeKey(request, signatures, organizations);
  const day = {date_selection: "exact", start: end, end};
  return messages.some(message => {
    if (message.role !== "toolResult" || message.isError) return false;
    const data = record(message.details);
    if (message.toolName === "metric_query") {
      // 趋势只有一个点时无法形成走势，但成功查到的实值仍可证明区间终点。
      if (!successful(data) || data.execution_turn_id !== request.operationId || data.inquiry_scope_role ||
          queryResultStatus(data).status !== "completed") return false;
      const method = data.plan?.steps[0]?.method;
      if (method !== "trend" && !(method === "observe" && data.complete === true)) return false;
      if (data.resolved_query_key !== queryIdentity(request, signatures, organizations, day, {method})) return false;
      const metrics = data.metric_descriptors;
      return metrics.length === signatures.length && metrics.every(metric => signatures.includes(metric.binding_ref)) &&
        hasExactDayFacts(data, end, organizations.codes, metrics.map(metric => metric.code));
    }
    if (message.toolName !== "metric_availability") return false;
    const metrics = strings(record(data.request).metric_codes);
    return data.availability_scope_key === scopeKey &&
      isLatestRecordedDate(data, end, anchor, organizations.codes, metrics);
  });
}

export function filterScopeHint(request: Pick<AskMetricRequestContext, "operationId">, base: InquiryTargetSnapshot) {
  const selection = previousFilterSelection(request, base.ref);
  if (!selection) return;
  const scope = `上轮原查询范围${base.organizations.codes.length}家，命中${selection.count}家。用户未指定范围且仅替换筛选条件（包括同一指标改查相反方向）时在原范围重筛，用 update 和新 topic，省略 organizations。`;
  const group = selection.groupRef
    ? `追问其中某一家时只选该行，update 的 organizations 填 {mode:'replace',scope:'named',names:[该行正式名称]}。仅指整组时才用 group_ref:'${selection.groupRef}' 替代 names，这会查询全部 ${selection.count} 家。`
    : "追问空组时用 analysis_read 回读并说明没有可分析的对象。";
  return scope + group + "指向不明请澄清。" +
    (isLatestSelection(base.time.date_selection) ? "update 必填 time，同期用 {expression:原统计日}，重新取最新用 latest。" : "");
}

// 模型只能选择平移方向和数量。主目标、专题和独立补查都从已鉴权的历史取基期。
function bindCalendar(calendar: DateModelValue | undefined, request: AskMetricRequestContext) {
  if (!calendar || !("shift" in calendar)) return {calendar};
  const prior = request.inquiryTargetContext?.baseline?.time;
  if (!prior?.start || !prior.end || isLatestSelection(prior.date_selection)) return undefined;
  const base = {start: prior.start, end: prior.end, ...(prior.dates ? {dates: prior.dates} : {})};
  return {
    calendar: {unit: calendar.unit, shift: calendar.shift, base},
    selection: rangeSelection(prior.date_selection),
  };
}

function shiftedDate(date: QueryDate | undefined, selection?: string) {
  return date && selection && date.start !== date.end && !date.dates
    ? {...date, date_selection: selection} : date;
}

const missingAnchor = {status: "invalid", metadata: {reason: "missing_anchor"}} as const;

/** 声明与结果同回执提交；失败和缺数不撤回用户本轮已经改变的查询条件。 */
async function executeWithInquiryTarget(
  input: Pick<
    QueryInput,
    "target_change" | "independent" | "date" | "date_calendar" | "scope" | "org_names" | "metric_refs"
  > & { method?: QueryInput["method"] },
  request: AskMetricRequestContext,
  signal: AbortSignal | undefined,
  execute: (
    conditions?: Pick<InquiryTargetSnapshot, "organizations" | "time" | "parentRef" | "topic"> & {
      targetOrganizations: ResolvedOrganizations;
    },
    timeAlternative?: TimeAlternative,
  ) => Promise<AgentToolResult<unknown>>,
): Promise<AgentToolResult<unknown>> {
  if (input.date_calendar && !input.date && !request.timeOverride && !request.inquiryAdmission)
    return error(
      "ANALYSIS_DATE_UNRESOLVED",
      "日期换算须附带date原表达，不能独立改变取数期间。",
      undefined,
      ["date", "date_calendar"],
      { validation_stage: "query_date" },
    );
  if (!request.inquiryTargetContext || request.inquiryAdmission) return execute();
  const messages = (await request.turnMessages?.()) ?? [];
  const current = currentInquiryTarget(messages, request.operationId);
  const accepted = currentTurnMessages(messages).filter(message => message.role === "toolResult")
    .filter(message => !message.isError && record(message.details).status !== "failed");
  // 日期探查只能确认授权对象。正式取数（包括正常查空）才确定本轮要交付的期间。
  const queries = accepted.filter(message => message.toolName !== "metric_availability");
  const established = current && currentInquiryTarget(queries, request.operationId);
  // 探查后已修正的期间即使暂时执行失败，也应作为下一次重试的条件。
  const declared = established ?? (currentInquiryTarget(accepted, request.operationId) && current);
  if (input.independent) {
    if (input.target_change)
      return error("INQUIRY_TARGET_INVALID", "独立补查不能改变当前业务目标。");
    if (!current)
      return error("INQUIRY_TARGET_REQUIRED", "请先声明并查询本轮业务目标，再进行独立补查。");
    if (!inquiryTargetCoverage(messages, current, request).complete)
      return error(
        "INQUIRY_TARGET_INCOMPLETE",
        "本轮目标尚未完成取数；日期覆盖查询不能代替核心查询，正常缺数回执也须先取得。",
      );
    return execute();
  }
  let target: InquiryTargetSnapshot;
  let snapshot: InquiryTargetSnapshot | undefined;
  let timeAlternative: TimeAlternative | undefined;
  let targetDateResolution: (FieldResolution & {expression: string}) | undefined;
  const resolveTime = async (
    value: string,
    calendar?: DateModelValue,
    verifyNewTargetExpression = false,
  ): Promise<QueryDate> => {
    if (request.timeOverride && calendar) return dateValue(request.timeOverride)!;
    const bound = bindCalendar(calendar, request);
    if (!bound)
      throw new InquiryTargetError("ANALYSIS_DATE_UNRESOLVED", dateResolutionMessage(missingAnchor),
        undefined, {...missingAnchor, expression: value});
    const resolution = await request.backend.resolveBusinessField(
      "date",
      [value],
      { signal, includeSourceCalendar: false },
      undefined,
      {
        business_date: businessDate(),
        source_question: request.originalMessage || value,
      },
      ...(bound.calendar ? [bound.calendar] : []),
    );
    const date = resolution.status === "resolved" ? dateValue(resolution.value) : undefined;
    // 探查有数日不能消除原问的月序冲突，正式取数前仍须确认期间。
    const invalid = resolution.metadata?.invalid_month_ordinal;
    if (!discovery && !request.timeOverride && date &&
        typeof invalid === "string" && hasInputEvidence(request.originalMessage, invalid)) {
      const rejected = {status: "invalid", metadata: {reason: "invalid_calendar", invalid_month_ordinal: invalid}} as const;
      throw new InquiryTargetError("ANALYSIS_DATE_UNRESOLVED", dateResolutionMessage(rejected),
        undefined, {...rejected, expression: invalid});
    }
    if (!date)
      throw new InquiryTargetError(
        "ANALYSIS_DATE_UNRESOLVED",
        dateResolutionMessage(resolution),
        undefined,
        { ...resolution, expression: value },
      );
    targetDateResolution = {...resolution, expression: value};
    // 多个离散日若依赖模型换算，先核对它引用的期间原文，避免改写两个时点的关系。
    if (verifyNewTargetExpression && resolution.metadata?.resolution_source === "model" &&
        (date.dates?.length ?? 0) > 1 && !hasInputEvidence(request.originalMessage, value)) {
      throw new InquiryTargetError(
        "ANALYSIS_DATE_UNRESOLVED",
        "多时点换算的期间表述与用户原文不一致。请保留连接这些时点的原话；仅在用户明确并列查询时提交多个日期，若同一时点有不同解释，先请用户确认期间。",
        undefined,
        { status: "needs_confirmation", expression: value, metadata: { reason: "period_expression_not_grounded" } },
      );
    }
    timeAlternative = resolvedTimeAlternative(resolution, date);
    return shiftedDate(date, bound.selection)!;
  };
  const periodConflict = () => new InquiryTargetError(
    "INQUIRY_TARGET_CHANGED",
    input.method
      ? "主目标期间已确定，指定日缺数可直接说明。确需补查其他期间时省略 target_change，用本次取数的 date 指定期间。"
      : "主目标期间已确定，指定日缺数可直接说明。确需查看覆盖时省略 target_change，局部区间填 start 和 end，全部日期则不填。",
    "target_date",
  );
  const change = input.target_change ?? (current ? { mode: "continue" as const, base_ref: current.ref } : undefined);
  // 日期探查本身只按 start/end 查覆盖。边界依赖数据时先核验机构与指标，不能让临时策略成为正式期间。
  const base = change?.base_ref === current?.ref ? current : request.inquiryTargetContext.baseline;
  const crossTurnLatest = !current && !request.timeOverride && request.inquiryTargetContext.time_contract === 3 &&
    change && change.mode !== "new" && base && change.base_ref === base.ref && isLatestSelection(base.time.date_selection);
  const discovery = !input.method && !current && !request.timeOverride && request.inquiryTargetContext.time_contract === 3 &&
    change && (change.mode === "new" || crossTurnLatest) && !change.date && !change.date_calendar &&
    (!change.time || ("expression" in change.time && !change.time.calendar)) &&
    ((!change.time && !change.selection) || currentTurnMessages(messages).some(message => {
      if (message.role !== "toolResult" || !message.isError) return false;
      const failure = record(message.details), resolution = record(failure.resolution);
      return failure.validation_stage === "target_date" && failure.code === "ANALYSIS_DATE_UNRESOLVED" &&
        change.time && "expression" in change.time && resolution.expression === change.time.expression &&
        record(resolution.metadata).reason === "unsupported_expression";
    }));
  try {
    if (!change)
      throw new InquiryTargetError(
        "INQUIRY_TARGET_REQUIRED",
        "本轮首次查询请通过target_change声明新目标、仅改变的字段或沿用目标；不要把历史来源清单当作当前目标。",
      );
    // 跨轮沿用可能已自动补上日期。期间明确仍不能消除命中名单与原范围的歧义。
    // 重新筛选按本轮条件执行，仅缺少沿用条件时再提示选组。
    if (!current && base && change.base_ref === base.ref && change.mode !== "new" &&
        input.method && input.method !== "filter" && !change.organizations && !change.topic &&
        input.scope === undefined && !input.org_names?.length) {
      const hint = filterScopeHint(request, base);
      if (hint) return error("INQUIRY_TARGET_INVALID", hint, undefined, ["target_change"]);
    }
    // 同轮补查不能通过 continue 修改期间。仅补上引用仍会失败，直接指出局部参数。
    if (established && !request.timeOverride && change.mode === "continue" && !change.organizations && !change.topic &&
        (change.base_ref === undefined || change.base_ref === current?.ref) &&
        (change.time !== undefined || change.date || change.selection))
      throw periodConflict();
    // 跨轮的“最新”是取数策略，不包含上次观测日。由本轮语义选择固定日或重新取最新。
    if (crossTurnLatest && !discovery && change.time === undefined && !change.date && !change.selection && !change.organization_alignment) {
      throw new InquiryTargetError("INQUIRY_TARGET_INVALID",
        "上轮按最新策略查询。请用target_change.mode=update，机构变更一并写入target_change.organizations。同一期用time.expression填写所问对象的实际统计日，指向不明先澄清；重新取最新用time=latest，要求全部有数的最近共同日用time=latest_common。",
        "target_followup_time");
    }
    const common = change.selection === "latest_common" ||
      (crossTurnLatest && base.time.date_selection === "latest_common" && !change.selection && !change.organization_alignment);
    target = await resolveInquiryTarget(discovery && change.mode !== "continue"
      ? {...change, time: null, selection: common ? "latest_common" : "latest"}
      : change, {
      ...(base ? { baseline: base } : {}),
      previousGroups: previousOrganizationGroups(request),
      operationId: request.operationId,
      sourceQuestion: request.originalMessage || current?.sourceQuestion || "",
      ...(request.inquiryTargetContext.time_contract ? { timeContract: request.inquiryTargetContext.time_contract } : {}),
      resolveOrganizations: async (scope, names, excludeCodes, delta) => {
        const resolved = await queryOrganizations(
          { scope, ...(names ? { org_names: names } : {}), ...(excludeCodes ? {excludeCodes} : {}) },
          request,
          signal,
          undefined,
          // 分组来自已重新鉴权的历史，不要求用户逐个重述编码。解析后仍逐项核对目标。
          change.organizations?.group_ref && names
            ? {codes: names, names}
            : change.mode === "new" ? undefined : base?.organizations,
          messages,
          delta,
        );
        if ("isError" in resolved)
          throw new InquiryTargetError(
            resolved.details.code,
            resolved.details.code === "INQUIRY_TARGET_SCOPE_CHANGED" && change.mode === "new" &&
              !current && scope === "named" && request.inquiryTargetContext?.baseline
              ? "独立目标未能核实本轮点名。若确实沿用上轮范围，请用 update、base_ref=previous_target.ref，省略 organizations，按需更新主题和期间。另选对象须有本轮依据，指向不清先澄清。"
              : "目标机构未能唯一解析或当前不可访问，请核对目录候选。",
            undefined,
            resolved.details.resolution,
          );
        return resolved;
      },
      resolveTime: (value, calendar) => resolveTime(
        value, calendar, change.mode === "new" && !request.timeOverride,
      ),
    });
    if (request.timeOverride)
      target.time = dateValue({
        ...request.timeOverride,
        ...(request.timeOverride.start !== request.timeOverride.end &&
        rangeSelection(target.time.date_selection)
          ? { record_selection: target.time.date_selection }
          : {}),
      })!;
    if (declared) {
      const scope = (value: InquiryTargetSnapshot) =>
        JSON.stringify([[...value.organizations.codes].sort(), value.organizations.scope,
          value.organizations.unresolved_names, value.organizations.require_complete, value.organizations.scope_gap_org_codes]);
      if (scope(declared) !== scope(target))
        throw new InquiryTargetError("INQUIRY_TARGET_CHANGED", "本轮机构范围已确定，其他机构请独立补查。");
      const previous = declared.time;
      const anchored = change.attribution_refs?.length && isLatestSelection(previous.date_selection);
      if (!anchored && !coversTargetPeriod(previous, target.time, false)) {
        const protectedPeriod = request.timeOverride || request.inquiryTargetContext.time_contract !== 3 ||
          previous.date_selection === "latest_common" || previous.organization_alignment ||
          declared.organizations.unresolved_names?.length || target.organizations.unresolved_names?.length;
        // 展开最新一期的历史范围必须仍以该期为终点。其他已取数期间只能局部补查。
        const expandsLatest = previous.date_selection === "latest_snapshot" && target.time.start !== target.time.end;
        if (!input.method || input.date || protectedPeriod || change.mode === "continue" ||
            (expandsLatest ? !verifiedRangeEnd(request, established ? queries : accepted, input.metric_refs, target, previous.anchor_date) : established))
          throw periodConflict();
      } else snapshot = declared;
    }
  } catch (cause) {
    if (cause instanceof InquiryTargetError) {
      const selectionConflict = cause.validationStage === "target_time_selection";
      const resolved = selectionConflict ? targetDateResolution : undefined;
      return error(
        cause.code,
        resolved && cause.resolvedTimeHint ? cause.resolvedTimeHint + cause.message : cause.message,
        cause.resolution ?? resolved,
        cause.code === "ANALYSIS_DATE_UNRESOLVED" || selectionConflict || cause.validationStage === "target_followup_time"
          ? ["target_change"]
          : cause.validationStage ? [] : undefined,
        cause.code === "ANALYSIS_DATE_UNRESOLVED"
          ? { validation_stage: "target_date" }
          : cause.validationStage ? { validation_stage: cause.validationStage } : undefined,
      );
    }
    throw cause;
  }
  let result: AgentToolResult<unknown>;
  try {
    // 主目标用于连续追问；本次取数可以聚焦其中的机构或另一个期间，不反写主目标。
    const defaultRankingCohort = input.method === "ranking" && input.scope === undefined &&
      input.org_names === undefined && target.organizations.codes.length === 1 &&
      !target.organizations.scope && !target.organizations.unresolved_names?.length;
    const sameCohort = input.scope === "all_banks" && !input.org_names?.length
      && target.organizations.scope?.kind === "authorized_cohort";
    const organizations =
      !sameCohort && (input.scope !== undefined || input.org_names !== undefined)
        ? await queryOrganizations({
            ...input,
            ...(input.scope === undefined && input.org_names?.length ? {scope: "named"} : {}),
          }, request, signal, undefined, target.organizations, messages)
        : defaultRankingCohort
          ? await queryOrganizations({scope: "all_banks"}, request, signal, undefined, undefined, messages)
        : target.organizations;
    if ("isError" in organizations) {
      result = organizations;
    } else {
      // 排名的比较集合与所问机构职责不同；集合仍由后端授权解析，且须包含所问对象。
      const rankingCohort = input.method === "ranking" && (input.scope === "all_banks" || defaultRankingCohort) &&
        organizations.scope?.kind === "authorized_cohort" &&
        target.organizations.codes.every(code => organizations.codes.includes(code));
      if (!rankingCohort && organizations.codes.some((code) => !target.organizations.codes.includes(code)))
        throw new InquiryTargetError(
          "INQUIRY_TARGET_SCOPE_CHANGED",
          "本次机构超出主目标范围。用户改变对象时通过target_change替换或追加；仅作目标之外参考的取数使用independent。",
        );
      const queryTime = input.date !== undefined && !request.timeOverride &&
        !(input.date === "latest" && !input.date_calendar && isLatestSelection(target.time.date_selection))
        ? await resolveTime(input.date, input.date_calendar)
        : target.time;
      // 首次执行不能把不同的统计期写成同一主目标；先纠正声明，后续可按其他日期补查。
      if (crossTurnLatest && isLatestSelection(target.time.date_selection) !== isLatestSelection(queryTime.date_selection))
        return error("INQUIRY_TARGET_INVALID",
          "本轮声明的主目标期间与首次查询期间不一致。请在target_change.time中填写用户要求的主统计期，并省略顶层date先查主目标；确需比较的其他期间可随后单独查询。",
          {target_time: target.time, query_time: queryTime}, ["target_change", "date"], {validation_stage: "target_followup_time"});
      // 目标声明决定全局最新的取数策略，重复填写“最新”不应把共同日改成各自最新。
      const time = target.time.date_selection === "latest_common" && queryTime.date_selection === "latest_snapshot"
        ? target.time : queryTime;
      if (time.trend_months && input.method && input.method !== "trend")
        return error("INQUIRY_TARGET_INVALID", "按月回看请用趋势查询。", undefined, ["method"]);
      result = await execute(
        { organizations, time, topic: target.topic, ...(target.parentRef ? {parentRef: target.parentRef} : {}),
          targetOrganizations: target.organizations },
        request.timeOverride ? undefined : timeAlternative,
      );
    }
  } catch (cause) {
    if (cause instanceof InquiryTargetError) {
      result = error(
        cause.code,
        cause.message,
        cause.resolution,
        cause.code === "ANALYSIS_DATE_UNRESOLVED" ? ["date", "date_calendar"] : undefined,
        cause.code === "ANALYSIS_DATE_UNRESOLVED" ? { validation_stage: "query_date" } : undefined,
      );
    } else {
      if (
        !(cause instanceof BackendApiError) ||
        [401, 403].includes(cause.status) ||
        signal?.aborted
      )
        throw cause;
      if (cause.status === 422 && cause.code === "ANALYSIS_SCOPE_TOO_LARGE") {
        // 共同日组合上限在执行前由后端判定。只传计数和可选策略，不能代用户改变期间或范围。
        const counts = Object.fromEntries(Object.entries(record(cause.details)).filter(([key, n]) =>
          ["organization_count", "metric_count", "max_combinations"].includes(key) &&
          typeof n === "number" && Number.isSafeInteger(n) && n > 0));
        const editable = !declared && !request.timeOverride && target.time.date_selection === "latest_common";
        const guidance = editable
          ? "如果共同日是自选口径，用户只需近期比较，可保留机构和所需指标，改用各自最新有数期，分析时核对同日可比样本。"
          : "";
        result = error(cause.code,
          "全员全指标均有值的最近共同日查询超过机构数×指标数上限，未执行取数。不要原样重试。" +
          guidance + "用户指定的共同日和范围必须保留，不能用分批得到的不同日期充当共同日。", {
            retryable: false, http_status: cause.status, ...counts,
            ...(editable ? { optional_target_change: {
              mode: "update", base_ref: target.ref,
              ...(request.inquiryTargetContext.time_contract === 3
                ? { time: "latest" } : { time: null, selection: "latest" }),
            } } : {}),
          });
      } else {
        result = error(cause.code ?? "INQUIRY_QUERY_FAILED", "查询暂未完成；已保留本轮查询条件。", {
          retryable: cause.status >= 500,
          http_status: cause.status,
        });
      }
    }
  }
  // 与历史结论矛盾的机构或日期尚未成为本轮有效目标，允许模型纠正选择。
  if (discovery || record(result.details).code === "INQUIRY_ATTRIBUTION_SCOPE") return result;
  const declaration = input.target_change?.attribution_request;
  const attribution = inquiryAttributionSource(declaration, request.originalMessage);
  const ungroundedLegacyRequest = typeof declaration === "string" && !attribution;
  const failed = ("isError" in result && result.isError) || record(result.details).status === "failed";
  return {
    ...result,
    ...(ungroundedLegacyRequest && record(result.details).status === "succeeded" ? {content: [...result.content, {
      type: "text" as const,
      text: "本次取数已保留。旧式归因摘录未对应本轮原话；若用户确实追问变化原因，请在后续查询的target_change中声明attribution_request=true。只问数值时直接回答。",
    }]} : {}),
    details: {
      ...record(result.details), inquiry_target_snapshot: snapshot ?? (failed && established ? established : target),
      ...(attribution ? { inquiry_attribution_request: attribution } : {}),
      ...(input.target_change?.chart_preference ? { inquiry_chart_preference: input.target_change.chart_preference } : {}),
    },
  };
}

/** 只预览已有证据能证明的重复调查；未知条件继续交给正式工具解析和校验。 */
export function inquiryRepeatedInvestigation(
  tool: string,
  args: unknown,
  request: AskMetricRequestContext,
  messages: AgentMessage[],
): boolean {
  if (!request.inquiryTargetContext || request.inquiryAdmission || request.timeOverride) return false;
  const input = tool === "metric_query" && Check(queryParameters, args)
    ? args : tool === "metric_availability" && Check(availabilityParameters, args) ? args : undefined;
  if (!input || input.target_ref || !input.metric_refs || ("dimension" in input && input.dimension==="metrics")) return false;
  const current = currentTurnMessages(messages);
  const target = currentInquiryTarget(current, request.operationId);
  if (!target) return false;
  const change = input.target_change;
  if (change && (change.mode !== "continue" || change.base_ref !== target.ref || input.independent ||
    Object.keys(change).some(key => key !== "mode" && key !== "base_ref"))) return false;
  if (input.independent && !inquiryTargetCoverage(current, target, request).complete) return false;

  const orgs = target.organizations;
  if (input.scope !== undefined || input.org_names !== undefined) {
    // 精确目录名与编码可对应已有目标；未知别名、子集和集合范围仍须重新解析。
    if (input.scope !== "named" || !input.org_names || orgs.scope) return false;
    const selected = input.org_names.map(name => orgs.codes.find((code, index) => name === code || name === orgs.names[index]));
    if (selected.some(code => !code) || new Set(selected).size !== orgs.codes.length || selected.length !== orgs.codes.length) return false;
  } else if (input.independent) return false;

  const bindings = catalogBindingState(request), candidates = analysisCandidates(request);
  const selected = input.metric_refs.map(ref => {
    const binding = bindings[ref] ?? bindings[`code:${ref}`];
    const metric = candidates.find(candidate => bindings[candidate.binding_ref] === binding);
    return binding && metric ? {binding, code: metric.code} : undefined;
  });
  if (selected.some(item => !item) || new Set(selected.map(item => item?.binding)).size !== selected.length) return false;
  const refs = selected.map(item => item!.binding);
  const metricCodes = selected.map(item => item!.code);
  const receipts = current.filter(message => message.role === "toolResult").filter(message => !message.isError);

  if (tool === "metric_availability") {
    const availability = input as Static<typeof availabilityParameters>;
    const {start, end} = availability;
    if ((start !== undefined || end !== undefined) &&
      (!start || !end || !isCalendarDate(start) || !isCalendarDate(end) || start > end)) return false;
    const spec = {dimension: "dates" as const, org_codes: [...orgs.codes].sort(), metric_codes: metricCodes.sort(),
      ...(start && end ? {start, end} : {}), match: target.time.date_selection === "latest_common" ? "all" as const : "any" as const, page: availability.page ?? 1, page_size: availability.page_size ?? 12};
    const scopeKey = availabilityScopeKey(request, refs, orgs);
    const previous = reusableAvailability(current, scopeKey, spec);
    if (!previous) return false;
    return receipts.some(message => {
      const details = record(message.details);
      return message.toolName === "metric_availability" && details.kind === "data_availability" &&
        details.status === "succeeded" && details.no_new_evidence === true &&
        details.availability_scope_key === scopeKey && details.availability_source_key === previous.sourceKey;
    });
  }

  const query = input as QueryInput;
  // 日期换算和方法前置条件的纠正不属于旧证据已覆盖的输入。
  if (query.date_calendar || query.method === "compare" && !query.comparisons?.length ||
    query.method === "structure" && (!query.relation_id || refs.length > STEP_METRIC_LIMIT)) return false;
  let date: QueryDate;
  if (!query.date) {
    if (input.independent) return false;
    date = target.time;
  } else if (isCalendarDate(query.date)) {
    date = {date_selection: "exact", start: query.date, end: query.date};
  } else return false;
  const sources = currentTurnEvidence(current.filter(message => message.role !== "toolResult" || !message.isError))
    .filter(source => successful(source.evidence));
  if (query.method === "observe" && query.date && target.time.date_selection !== "latest_common" && Object.keys(query).every(key =>
    ["purpose", "method", "metric_refs", "date", "scope", "org_names", "target_change"].includes(key))) {
    const coverage = reusableAvailability(current, availabilityScopeKey(request, refs, orgs), {
      dimension: "dates", match: "any", start: query.date, end: query.date,
      org_codes: orgs.codes, metric_codes: metricCodes,
    })?.result;
    // 完整日期并集可排除无记录的单日。已记录的日期仍要查值，交集缺日也不能排除单项记录。
    if (coverage?.mode === "overview" && coverage.org_count === orgs.codes.length &&
        coverage.metric_count === metricCodes.length && coverage.groups.length === 1 &&
        record(coverage.groups[0]).scope === "any" && coverage.groups[0]?.date_count === 0) {
      const currentSources = sources.map(source => source.evidence).filter(successful)
        .filter(source => source.execution_turn_id === request.operationId);
      const matching = currentSources.filter(source => !source.inquiry_scope_role &&
        orgs.codes.every(code => source.org_codes?.includes(code)) &&
        refs.every(ref => source.metric_descriptors?.some(metric => metric.binding_ref === ref)));
      const conflictingFact = currentSources.some(source => source.evidence_items?.some(atom => atom.type === "fact" &&
        atom.date === query.date && orgs.codes.includes(atom.org_code ?? "") && metricCodes.includes(atom.metric_code ?? "")));
      // 补查已正式查空时，继续查询明确无记录的日子不能补齐主目标。主目标日仍可取数。
      return !conflictingFact && matching.length > 0 && (inquiryTargetCoverage(current, target, request).complete ||
        matching.some(source => {
          const result = queryResultStatus(source);
          return result.status === "completed" && ["no_values", "no_records"].includes(result.data_status);
        }));
    }
  }
  const reusable = reusableMetadataBlockers(sources, request, refs, orgs, date, query);
  if (reusable.refs.length !== refs.length) return false;
  return reusable.sources.every(source => {
    const blockers = reusable.blockers.get(source.ref) ?? [];
    return blockers.length > 0 && receipts.some(message => {
      if (message.toolName !== "metric_query") return false;
      const details = record(message.details);
      const results = details.kind === "semantic_results" ? records(details.results) : [details];
      return results.some(result => result.kind === "inquiry_query_reuse" && result.status === "succeeded" &&
        result.no_new_evidence === true && result.run_ref === record(source.evidence).run_ref &&
        blockers.every(blocker => strings(result.requested_metric_codes).includes(blocker.metric_code) &&
          records(result.metadata_blockers).some(previous => previous.metric_code === blocker.metric_code && previous.reason === blocker.reason)));
    });
  });
}

export function createInquiryQueryTools(): AgentHarnessTool<AskMetricRequestContext>[] {
  const search: AgentHarnessTool<AskMetricRequestContext, typeof searchParameters> = {
    name: "metric_search",
    label: "检索业务指标",
    parameters: searchParameters,
    description:
      "按业务目标检索正式指标，返回名称、定义、原值口径、可用方法与k引用。已有符合业务目标与口径的正式候选即可metric_query，无需翻完目录；exact仅表示名称、编码或别名匹配，不代表口径适用。同一对象存在不同业务口径且用户条件不足以区分时，使用已有候选澄清，不必穷尽目录；重复检索不会补全候选中缺失的定义。仅候选不足且has_more=true时继续分页，has_more=false时该关键词没有下一页；缺少其他目标指标时可另行检索。没有新增候选或可核验目录线索时，简短说明本次未找到可回答的指标，不穷举换词或扩大页大小；不能据此断言整个目录不存在该指标。semantic_suggestions只有推荐含义，须再按名称或编码检索取得正式引用；semantic_retrieval.status=disabled表示未启用推荐，不是需要重试的故障。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      context.abortSignal?.throwIfAborted();
      const messages = (await request.turnMessages?.()) ?? [];
      await laneEvidence(request, messages);
      const previousPages = catalogSearchPages(messages);
      const page = input.page ?? 1,
        pageSize = input.page_size ?? 12;
      const existingRefs = new Set<string>();
      const fetchPage = async (keyword: string) => {
        try {
          const result = {
            keyword,
            ...(await request.backend.analysisCatalog(keyword, page, pageSize, {signal: context.abortSignal})),
          };
          const returned = catalogSearchPage(result);
          return {...result, ...(returned ? {next_page: returned.has_more ? returned.page + 1 : null} : {})};
        } catch (cause) {
          if (context.abortSignal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500)
            throw cause;
          return {keyword, error_code: "ANALYSIS_CATALOG_UNAVAILABLE", items: [],
            notice: "正式指标检索服务暂时不可用，尚未取得该关键词的目录结果。"};
        }
      };
      const searchKeyword = async (keyword: string) => {
        const previous = previousPages.filter((item) => item.keyword === keyword);
        previous.forEach((item) => item.exact_refs.forEach((ref) => existingRefs.add(ref)));
        const reused = reusableCatalogPage(request, messages, keyword, page, pageSize);
        if (reused) return reused;
        // 总量与请求偏移量比较，允许换页大小后仍有数据的页；新回合重新检索。
        const end = exhaustedCatalogPage(previousPages, keyword, page, pageSize);
        if (page > 1 && end) {
          return {
            keyword,
            page,
            page_size: pageSize,
            total: end.total,
            has_more: false,
            next_page: null,
            pagination_status: "exhausted",
            no_new_evidence: true,
            items: [],
            notice:
              "该关键词已无后续页，本次未重复访问目录。已有适用候选可直接取数；没有新的候选或可核验目录线索时，说明本次未找到可回答的指标，不再反复翻页或换词。其他尚未检索的目标仍可查询。",
          };
        }
        return fetchPage(keyword);
      };
      const results: Record<string, unknown>[] = [];
      // 业务批次可以包含多个所需指标，后端目录请求仍保持有限并发。
      const keywords = [...new Set(input.keywords.map((value) => value.trim()))];
      for (const group of chunks(keywords, SEARCH_CONCURRENCY)) {
        context.abortSignal?.throwIfAborted();
        results.push(...(await Promise.all(group.map(searchKeyword))));
      }
      context.abortSignal?.throwIfAborted();
      const boundResults = results.map(result => record(result).reused === true ? record(result) : record(catalogBindingView(request, result)));
      // 同批新关键词可能带来新版口径；登记完新结果后再核对复用页，避免并存新旧引用。
      for (const [index, result] of boundResults.entries()) {
        if (result.reused === true && typeof result.keyword === "string" &&
          !reusableCatalogPage(request, messages, result.keyword, page, pageSize))
          boundResults[index] = record(catalogBindingView(request, await fetchPage(result.keyword)));
      }
      context.abortSignal?.throwIfAborted();
      if (boundResults.length && boundResults.every(result => result.error_code === "ANALYSIS_CATALOG_UNAVAILABLE"))
        return error("ANALYSIS_CATALOG_UNAVAILABLE", "指标检索服务暂时不可用，本次未能核实所问指标。");
      let shown: ReturnType<typeof shownCatalogEvidence> | undefined;
      let repeatedFirstPages = 0;
      const bindings = catalogBindingState(request);
      for (const result of boundResults) {
        const candidatePage = verifiedCandidatePage(result);
        if (candidatePage) {
          const {matches, leads} = shown ??= shownCatalogEvidence(messages, request.operationId);
          const knownMatches = records(result.items).every(item => {
            const strength = catalogMatchStrength.get(String(item.match_type));
            const binding = bindings[String(item.binding_ref)];
            return binding && strength !== undefined && (matches.get(binding) ?? 0) >= strength;
          });
          if (knownMatches && catalogLeadKeys(result).every(key => leads.has(key))) {
            if (candidatePage.page === 1) repeatedFirstPages++;
            if (!candidatePage.has_more && earlierCandidatePagesSeen(candidatePage, previousPages)) {
              result.no_new_evidence = true;
              result.search_notice = "本页只返回本轮已展示的正式候选，匹配程度没有提高。已有口径适用时可直接取数；口径待确认时可列出实际候选请用户澄清。";
            }
          }
        }
        const semantic = record(result.semantic_retrieval);
        if (semantic.status === "disabled") result.semantic_retrieval = { ...semantic,
          notice: "名称和别名检索已完成；语义推荐未启用，不是需要重试的故障。按已有候选和目录线索决定取数或交付，不能据此断言整个目录不存在相关指标。" };
        if (result.total === 0 && result.has_more === false && catalogPaginationReusable(result)) result.search_notice =
          `该关键词未找到正式匹配，不能据此判断机构是否存在。${searchKeywordGuide}原问的机构称呼无法确认时，用clarification、missing=["organization"]和org_names提交原称核实。确无适用指标或线索时用catalog_gap，不重复检索。`;
      }
      const reused = boundResults.every(result => result.reused === true);
      const repeatedCandidatePage = repeatedFirstPages > 0 && repeatedFirstPages === boundResults.length;
      const noNewEvidence = boundResults.every(result => result.no_new_evidence === true);
      const candidateCodes = new Set(boundResults.flatMap(result => records(result.items)
        .filter(item => item.match_type !== "semantic" && typeof item.binding_ref === "string" && typeof item.code === "string")
        .map(item => item.code)));
      const searchSummary = { candidate_count: candidateCodes.size,
        has_more: boundResults.some(result => result.has_more === true), reused,
        exhausted: boundResults.every(result => result.pagination_status === "exhausted") };
      const view: Record<string, unknown> = {
        ...(repeatedCandidatePage ? {
          search_notice: "本次首页没有新增正式指标、更强匹配或新线索。已有合适指标时，用相应引用调用 metric_query 取得数据再分析；不同口径会改变结论且确需用户选择时，在澄清的 metric_choices 中列出适用的候选引用。其他缺少的指标和未读页仍可检索。",
        } : {}),
        results: boundResults,
        ...(reused ? { reused: true } : {}),
        ...(noNewEvidence ? { no_new_evidence: true } : {}),
      };
      const searchPages = (Array.isArray(view.results) ? view.results : []).flatMap(
        (value: unknown) => {
          const result = record(value),
            page = catalogSearchPage(result);
          if (!page || result.pagination_status === "exhausted") return [];
          return [
            {
              ...page,
              exact_refs: (Array.isArray(result.items) ? result.items : []).flatMap(
                (value: unknown) => {
                  const item = record(value);
                  return item.match_type === "exact" && typeof item.binding_ref === "string"
                    ? [item.binding_ref]
                    : [];
                },
              ),
            },
          ];
        },
      );
      // 已注册的短引用直接复用，不能再次当作后端签名注册，也不自动替用户选定指标。
      const returnedRefs = new Set(
        (Array.isArray(view.results) ? view.results : []).flatMap((value: unknown) => {
          const result = record(value);
          return (Array.isArray(result.items) ? result.items : []).map(
            (item: unknown) => record(item).binding_ref,
          );
        }),
      );
      const existingCandidates = analysisCandidates(request).filter(
        (item) => existingRefs.has(item.binding_ref) && !returnedRefs.has(item.binding_ref),
      );
      if (existingCandidates.length) view.existing_candidates = existingCandidates;
      return {
        content: [{ type: "text", text: JSON.stringify(inquiryCatalogView(view)) }],
        details: {
          kind: "analysis_catalog",
          status: "succeeded",
          execution_turn_id: request.operationId,
          ...(repeatedCandidatePage ? {repeated_candidate_page: true} : {}),
          ...(reused ? { reused: true } : {}),
          ...(noNewEvidence ? { no_new_evidence: true } : {}),
          search_summary: searchSummary,
          search_pages: searchPages,
          ...bindingSnapshot(request),
        },
      };
    },
  };
  const query: AgentHarnessTool<AskMetricRequestContext, typeof queryParameters> = {
    name: "metric_query",
    label: "查询指标数据",
    parameters: queryParameters,
    description:
      "指定一项或多项数值用本工具一次observe查询。优先使用current_question_metrics、linked_catalog或metric_search的正式引用。普通observe取值无引用时，metric_refs可填正式全名、目录别名或已知编码，唯一匹配才执行。口径不清或其他方法缺少引用时先检索，不猜编码。每批回执提供实际证据和可补查候选，按尚缺证据决定后续行动。已接纳目标由target_ref绑定；其他主目标之外的参考机构用independent=true且不携带target_change。旧协议返回date_groups时按对应分组执行。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      const change = input.target_change;
      const attribution = inquiryAttributionSource(change?.attribution_request, request.originalMessage);
      const refs = change?.attribution_refs;
      const prior = getPriorComparisonConclusions(request);
      const selected = selectAttributionConclusions(prior, refs ?? [], change?.attribution_selection);
      if (refs !== undefined && (!attribution || request.inquiryAdmission || !request.inquiryTargetContext || input.independent))
        return error("INQUIRY_ATTRIBUTION_SCOPE", "只有本轮主目标的归因查询可以引用历史比较结论。", undefined, ["target_change"]);
      if (!selected)
        return error("INQUIRY_ATTRIBUTION_REFS_REQUIRED", "历史比较引用无效，请核对上轮结论或直接选择本次正式指标。", {
          comparison_conclusions: comparisonReferences(prior),
        }, ["target_change"]);
      const first = selected[0];
      if (first && selected.some(item => item.org_code !== first.org_code || item.date !== first.date))
        return error("INQUIRY_ATTRIBUTION_SCOPE", "所选结论属于不同机构或统计日，请按相同机构和实际日期分批查取。", undefined, ["target_change"]);
      if (first) {
        if (input.method !== "observe" || request.timeOverride &&
            (request.timeOverride.start !== first.date || request.timeOverride.end !== first.date))
          return error("INQUIRY_ATTRIBUTION_SCOPE", "归因引用对应既有观测日的正式差额，请核对所选日期并用observe取数。", undefined, ["target_change", "method"]);
        const baseline = request.inquiryTargetContext?.baseline;
        const actualTime = {expression:first.date};
        const declaredTime = change?.time;
        input = {...input, target_change: {
          ...(baseline ? {mode:"update" as const, base_ref:baseline.ref} : {mode:"new" as const}),
          topic: [...new Set(selected.map(item => item.base_name))].join("、"),
          organizations: change?.organizations ?? {mode:"replace", scope:"named", names:[first.org_code]},
          time: declaredTime && !["latest","latest_common"].includes(change?.selection ?? "") &&
            (!("expression" in declaredTime) || declaredTime.expression !== "latest") ? declaredTime : actualTime,
          attribution_request:true, attribution_refs:selected.map(item => item.ref),
          ...(change?.chart_preference ? {chart_preference: change.chart_preference} : {}),
        }};
      } else if (!input.metric_refs.length) {
        return error("ANALYSIS_BINDING_INVALID", "请选择正式指标，或用attribution_refs引用要解释的上轮比较结论。", undefined, ["metric_refs"]);
      }
      const messages = (await request.turnMessages?.()) ?? [];
      const result = await executeWithInquiryTarget(
        input,
        request,
        context.abortSignal,
        async (queryConditions, selectedTimeAlternative) => {
          const receipts = await laneEvidence(request, messages);
          if (input.method === "observe" && !request.inquiryAdmission) {
            if (!input.independent && !input.target_ref) {
              const observation = await resolveObservationTerms(input, request, context.abortSignal);
              if ("isError" in observation) return observation;
              input = observation;
            }
            if (input.comparisons) {
              const comparisonQuery = selectReportedComparisons(input, request);
              if ("isError" in comparisonQuery) return comparisonQuery;
              input = comparisonQuery;
            }
          }
          if (first) {
            if (queryConditions?.organizations.codes.length !== 1 || queryConditions.organizations.codes[0] !== first.org_code ||
                queryConditions.time.start !== first.date || queryConditions.time.end !== first.date)
              return error("INQUIRY_ATTRIBUTION_SCOPE", "查询机构或实际日期与所选历史结论不一致，请核对本轮目标。", undefined, ["target_change", "scope", "date"]);
            const metrics = await attributionMetricCodes(request, selected, input.metric_refs, context.abortSignal);
            if ("error" in metrics) {
              if (metrics.error === "limit")
                return error("INQUIRY_TARGET_METRIC_LIMIT", "该范围的直接分项过多，请在metric_refs选择要查看的分项。", undefined, ["metric_refs"]);
              return error("ANALYSIS_BINDING_INVALID", "指标未能绑定到正式目录，请核对名称或引用。", undefined, ["metric_refs"]);
            }
            input = {...input, metric_refs:metrics.codes};
          }
          const target = acceptedQueryTarget(request, input, receipts);
          if (target && "isError" in target) return target;
          let missingTargetCodes: string[] = [];
          let missingTargetLabels: string[] = [];
          let catalogServiceNotice: string | undefined;
          let catalogServiceCodes: string[] = [];
          if (target) {
            const metricRefs = await acceptedMetricRefs(request, target, context.abortSignal);
            if ("isError" in metricRefs) return metricRefs;
            if ((input.method === "filter" || input.method === "structure") && metricRefs.serviceError)
              throw metricRefs.serviceError;
            if (metricRefs.missingCodes.length && input.method === "filter")
              return error(
                "INQUIRY_TARGET_METRIC_UNAVAILABLE",
                "筛选须同时核对全部条件；部分已确认指标当前没有正式目录引用，无法判断命中机构。",
                { target_ref: target.targetRef, missing_metric_codes: metricRefs.missingCodes },
                ["target_ref"], { target_ref: target.targetRef },
              );
            missingTargetCodes = metricRefs.missingCodes;
            const metricLabel = (code: string) => {
              const name = target.metrics!.names[target.metrics!.codes.indexOf(code)];
              return name && name !== code ? `${name}（${code}）` : code;
            };
            missingTargetLabels = missingTargetCodes.filter(code => !metricRefs.serviceErrors.has(code)).map(metricLabel);
            if (metricRefs.serviceErrors.size) {
              catalogServiceCodes = missingTargetCodes.filter(code => metricRefs.serviceErrors.has(code));
              const failed = catalogServiceCodes.map(metricLabel);
              catalogServiceNotice = `指标目录服务暂时不可用，本轮未能核验${failed.join("、")}的绑定，相关数值尚未查询。`;
            }
            input = { ...input, target_ref: target.targetRef, metric_refs: metricRefs.refs };
            if (target.operation) {
              if (input.method === "filter")
                return error("INQUIRY_TARGET_METHOD_REQUIRED", "已确认目标限定了取值或排名操作，不能将其替换为阈值筛选。", {target_ref: target.targetRef});
              delete input.comparisons;
              delete input.relation_id;
              delete input.top_n;
              delete input.position;
              input = {
                ...input,
                method: target.operation.kind === "value" ? "observe" : "ranking",
                ...(target.operation.kind === "ranking"
                  ? { position: target.operation.position, top_n: target.operation.top_n }
                  : {}),
              };
              if (target.operation.kind === "rank_position" && !target.comparisonOrganizations)
                return error(
                  "INQUIRY_TARGET_UNRESOLVED",
                  "已确认排名目标缺少比较范围，不能改用默认机构集合。",
                );
            }
            if (target.comparisonOrganizations && input.method !== "ranking")
              return error(
                "INQUIRY_TARGET_METHOD_REQUIRED",
                "该目标保存了机构排名比较范围，请使用ranking核对主目标在该范围内的位置，不能只查询主目标后标记完成。",
                { target_ref: target.targetRef, method: "ranking" },
              );
          }
          const baseline = request.inquiryTargetContext?.baseline;
          const prior = input.method === "filter" && baseline && queryConditions?.parentRef === baseline.ref
            ? [...receipts].reverse().find(source => {
                const origin = inquirySourceContext(source);
                return origin.inquiry_target_snapshot?.ref === baseline.ref && !origin.inquiry_scope_role
                  && JSON.stringify(origin.inquiry_date) === JSON.stringify(baseline.time)
                  && JSON.stringify([...(origin.inquiry_scope?.codes ?? [])].sort()) === JSON.stringify([...baseline.organizations.codes].sort())
                  && source.plan.steps.some(step => step.method === "filter");
              })
            : undefined;
          const preserve = !!baseline && queryConditions?.topic === baseline.topic;
          const filterSteps = prior?.plan.steps.filter(step => step.method === "filter") ?? [];
          let previous = filterSteps.flatMap(step => step.criteria?.length ? [step.criteria] : []);
          const rankScopes = new Set(filterSteps.map(step => step.ranking_scope_step));
          if (preserve && prior && filterSteps.some(step => step.ranking_scope_step)) {
            const ranking = prior.plan.steps.find(step => step.method === "ranking" && rankScopes.has(step.id));
            const metric = prior.metric_descriptors.find(item => item.binding_ref === ranking?.metric_refs[0]);
            if (rankScopes.size !== 1 || ranking?.metric_refs.length !== 1 || !metric || !ranking.top_n || !ranking.position)
              return error("ANALYSIS_FILTER_SOURCE_REQUIRED", "上次各筛选的排名范围未能唯一确认，请按子问明确排名指标、方向及名额后更新目标。", undefined, ["target_change"]);
            const code = metric.code, aliases = catalogBindingState(request);
            const isRankingMetric = (ref: string) => ref === code || aliases[ref] === metric.binding_ref
              || (!!aliases[`code:${code}`] && aliases[ref] === aliases[`code:${code}`]);
            if ((input.rank_by && !isRankingMetric(input.rank_by)) || (input.top_n && input.top_n !== ranking.top_n)
                || (input.position && input.position !== ranking.position))
              return error("ANALYSIS_FILTER_SOURCE_REQUIRED", "继承的排名范围与本次参数不同。若用户修改了榜单，请用target_change.update更新主题。", {rank_by: code, position: ranking.position, top_n: ranking.top_n}, ["target_change", "rank_by", "position", "top_n"]);
            const currentMetric = await currentCatalogMetric(request, code, context.abortSignal);
            if (!currentMetric)
              return error("ANALYSIS_BINDING_INVALID", "当前目录无法核实原榜单的排名指标，请重新检索该正式指标后继续。", {metric_code: code}, ["rank_by", "metric_refs"]);
            catalogBindingView(request, currentMetric);
            previous = previous.map(group => group.map(c => c.metric_ref === metric.binding_ref
              ? {...c, metric_ref: currentMetric.binding_ref} : c));
            const metricRefs = input.metric_refs.map(ref => isRankingMetric(ref) ? code : ref);
            if (!metricRefs.includes(code)) metricRefs.push(code);
            input = {...input, metric_refs: metricRefs, rank_by: code, position: ranking.position, top_n: ranking.top_n,
              ...(input.criteria ? {criteria: input.criteria.map(c =>
                isRankingMetric(c.metric_ref) ? {...c, metric_ref: code} : c)} : {})};
          }
          const bindings = catalogBindingState(request);
          const resolvedRefs = input.metric_refs.map(
            (ref) => Object.hasOwn(bindings, ref) ? bindings[ref] : bindings[`code:${ref}`],
          );
          const refs = resolvedRefs.filter((ref): ref is string => !!ref);
          if (refs.length !== resolvedRefs.length)
            return error(
              "ANALYSIS_BINDING_INVALID",
              "指标引用不属于当前目录回执，请先用metric_search检索。不能编造引用或直接传入签名。",
              undefined,
              ["metric_refs"],
              { validation_stage: "binding_resolution" },
            );
          if (new Set(refs).size !== refs.length)
            return error(
              "ANALYSIS_BINDING_INVALID",
              "同一批查询不要重复选择同一正式指标。",
              undefined,
              ["metric_refs"],
              { validation_stage: "binding_duplicates" },
            );
          if (input.rank_by !== undefined) {
            if (input.method !== "ranking" && (input.method !== "filter" || !input.top_n))
              return error("ANALYSIS_METHOD_INVALID", "单独排名用ranking。先筛选再比较命中组极值用filter，省略rank_by和top_n；仅先排榜再筛选时同时指定两者。", undefined, ["method", "rank_by", "top_n"]);
            const rankingMetric = bindings[input.rank_by] ?? bindings[`code:${input.rank_by}`];
            if (!rankingMetric || !refs.includes(rankingMetric))
              return error("ANALYSIS_BINDING_INVALID", "排名指标须属于本次查询选定的正式指标。", undefined, ["rank_by", "metric_refs"]);
            if (refs.length > PLAN_METRIC_LIMIT)
              return error("ANALYSIS_METHOD_BATCH_UNSUPPORTED", `同一榜单须一次核对，单批最多${PLAN_METRIC_LIMIT}项指标。`);
            input = {...input, rank_by: rankingMetric};
          }
          if (input.method === "filter") {
            if (refs.length > STEP_METRIC_LIMIT)
              return error("ANALYSIS_METHOD_BATCH_UNSUPPORTED", "所有筛选指标和条件须在同一步中执行，不能拆分求交集。");
            const criteria = [];
            for (const criterion of input.criteria ?? []) {
              const binding = bindings[criterion.metric_ref] ?? bindings[`code:${criterion.metric_ref}`];
              if (!binding || !refs.includes(binding))
                return error("ANALYSIS_BINDING_INVALID", "筛选条件必须引用本次查询所选的正式指标。", undefined, ["criteria", "metric_refs"]);
              criteria.push({metric_ref: binding, operator: criterion.operator, value: criterion.value, unit: canonicalFilterUnit(criterion.unit), ...(criterion.source ? {source: criterion.source} : {})});
            }
            const selected = new Set(criteria.map(item => item.metric_ref));
            if (input.rank_by) selected.add(input.rank_by);
            if (!criteria.length || selected.size !== refs.length)
              return error("ANALYSIS_METHOD_INVALID", "每个筛选指标都需有门槛。若另一个指标用于先排出候选名单，请用rank_by和top_n声明该榜单。", undefined, ["criteria", "metric_refs", "rank_by"]);
            // AND 的次序不影响语义；正式绑定、阈值、单位及开闭边界共同决定复用身份。
            input = {...input, criteria};
          } else if (input.criteria !== undefined || input.filter_groups !== undefined) {
            return error("ANALYSIS_METHOD_INVALID", "含阈值条件的查询必须使用filter。", undefined, ["method", "criteria"]);
          }
          if (input.method === "structure" && refs.length > STEP_METRIC_LIMIT)
            return error(
              "ANALYSIS_METHOD_BATCH_UNSUPPORTED",
              "结构分析需要完整审核关系，不能拆分关系中的指标执行。请明确可独立执行的查询目标。",
            );
          const catalogMetrics = analysisCandidates(request).filter(item => {
            const signed = bindings[item.binding_ref];
            return signed !== undefined && refs.includes(signed);
          });
          const metricCodes = new Set(catalogMetrics.map(item => item.code));
          const selectedMetrics = input.metric_refs.map((ref, index) => ({
            ref,
            code:
              analysisCandidates(request).find((item) => bindings[item.binding_ref] === refs[index])
                ?.code ?? "",
          }));
          if (input.method === "compare" && !input.comparisons?.length)
            return error(
              "ANALYSIS_METHOD_INVALID",
              "compare须提供comparisons：mom、yoy或ytd。直接读取正式比较指标时使用observe。",
              undefined,
              ["method", "comparisons"],
            );
          if (input.method === "structure" && !input.relation_id)
            return error(
              "ANALYSIS_METHOD_INVALID",
              "structure须使用目录返回的审核关系relation_id；没有关系时可先observe，不计算未经确认的占比。",
              undefined,
              ["method", "relation_id"],
            );
          const current = ((await request.answerEvidence?.()) ?? []).filter((item) =>
            successful(item.evidence),
          );
          const contexts = queryContexts(messages);
          const inherited = contexts.current[0] ?? contexts.previous.at(-1);
          const orgs =
            queryConditions?.organizations ??
            (await queryOrganizations(
              input,
              request,
              context.abortSignal,
              target?.comparisonOrganizations ?? target?.organizations,
              undefined,
              messages,
            ));
          if ("isError" in orgs) return orgs;
          const targetScope = queryConditions?.targetOrganizations ?? target?.comparisonOrganizations ?? target?.organizations;
          const unresolved = [...new Set([...(orgs.unresolved_names ?? []), ...(targetScope?.unresolved_names ?? [])])];
          const excluded = targetScope?.codes.flatMap((code, index) =>
            orgs.codes.includes(code) ? [] : [targetScope.names[index] ?? code]) ?? [];
          // 排名和筛选都依赖比较全集。已核实机构漏传可以直接补齐；身份未定才须澄清。
          const needsAll = targetScope?.require_complete || input.method === "filter" || input.method === "structure" ||
            (input.rank_by !== undefined && refs.length > 1);
          const cohortGap = orgs.scope_gap ?? targetScope?.scope_gap;
          if ((needsAll || input.method === "ranking") && excluded.length)
            return error(
              "INQUIRY_TARGET_SCOPE_CHANGED", "本次取数少于原问题的机构范围，请补齐已确认机构后比较。",
              {missing_org_names: excluded}, ["scope", "org_names"],
            );
          if (needsAll && (unresolved.length || cohortGap))
            return error(
              "ANALYSIS_SCOPE_UNRESOLVED", cohortGap ?? "部分机构尚未确认，暂无法确定所问范围的整体结果。",
              {status: "needs_confirmation", unresolved_names: unresolved}, ["scope", "org_names"],
            );
          const identityGap = unresolved.length
            ? `${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`
            : cohortGap;
          const incompleteRanking = Boolean(identityGap) && input.method === "ranking";
          const scopeGap = incompleteRanking ? `${identityGap}比较范围不完整，暂无法确认所请求的排名。` : identityGap;
          if (incompleteRanking) {
            input = { ...input, method: "observe" };
            delete input.rank_by;
            delete input.top_n;
            delete input.position;
          }
          if (
            target?.comparisonOrganizations &&
            target.organizations?.codes.some((code) => !orgs.codes.includes(code))
          )
            return error(
              "INQUIRY_TARGET_SCOPE_CHANGED",
              "已确认比较范围不包含主目标机构，不能改变范围后计算名次。",
              { target_ref: target.targetRef },
            );
          if (target?.comparisonOrganizations)
            input = { ...input, top_n: Math.min(orgs.codes.length, 100), position: "top" };
          const firstQuery = !current.some(
            (item) => item.evidence.execution_turn_id === request.operationId,
          );
          let date: QueryDate | undefined;
          let timeAlternative = selectedTimeAlternative;
          if (queryConditions) {
            date = queryConditions.time;
          } else if (target) {
            date = request.timeOverride
              ? dateValue({
                  ...request.timeOverride,
                  ...(request.timeOverride.start !== request.timeOverride.end &&
                  rangeSelection(target.time?.record_selection)
                    ? { record_selection: target.time?.record_selection }
                    : {}),
                })
              : dateValue(target.time);
          } else if (request.timeOverride) {
            // 点击区间由宿主绑定，整轮都优先于模型和原文日期；只从可信历史保留区间记录选择。
            const dates = inheritedDates(
              contexts,
              selectedMetrics,
              orgs.codes,
              request.timeOverride,
            );
            if (dates.missing.length || dates.groups.length > 1)
              return error(
                "ANALYSIS_DATE_GROUPS_REQUIRED",
                "这些机构与指标原有的区间记录选择不同，请按返回分组分别查询，不能把全部日期改成区间最新一期。",
                {
                  unresolved_targets: dates.missing,
                  date_groups: dates.groups.map((group) => ({
                    metric_refs: group.metric_refs,
                    org_codes: group.org_codes,
                    date: `${group.date.start}至${group.date.end}`,
                    date_selection: group.date.date_selection,
                  })),
                },
              );
            date = dates.groups[0]?.date ?? dateValue(request.timeOverride);
          } else {
            const bound = bindCalendar(input.date_calendar, request);
            if (!bound)
              return error("ANALYSIS_DATE_UNRESOLVED", dateResolutionMessage(missingAnchor),
                {...missingAnchor, expression: input.date}, ["date", "date_calendar"], {validation_stage: "query_date"});
            const resolved = await request.backend.resolveBusinessField(
              "date",
              [input.date ?? "latest"],
              { signal: context.abortSignal },
              undefined,
              { business_date: businessDate(), source_question: request.originalMessage },
              ...(bound.calendar ? [bound.calendar] : []),
            );
            const calendar = record(resolved.metadata?.source_calendar);
            const ranges = Array.isArray(calendar.ranges)
              ? [
                  ...new Map(
                    calendar.ranges.map((range) => [JSON.stringify(dateValue(range)), range]),
                  ).values(),
                ]
              : [];
            const useOriginalPeriod = firstQuery || !input.date;
            if (
              useOriginalPeriod &&
              (strings(calendar.unresolved).length || (!input.date && ranges.length > 1))
            )
              return error(
                "ANALYSIS_DATE_UNRESOLVED",
                "原问题的日期尚未唯一确定，请按原文期间分批查询或补齐未决条件，不能改查最新日期。",
                resolved,
              );
            // 后续分批省略日期仍遵守原文明示期间；显式补查日期在目标执行后可单独选择。
            if (useOriginalPeriod && ranges.length === 1) date = dateValue(ranges[0]);
            else if (input.date)
              date = resolved.status === "resolved" ? dateValue(resolved.value) : undefined;
            if (!date && (input.date || (useOriginalPeriod && ranges.length)))
              return error(
                "ANALYSIS_DATE_UNRESOLVED",
                dateResolutionMessage(resolved),
                { ...resolved, expression: input.date },
                ["date", "date_calendar"],
                { validation_stage: "query_date" },
              );
            date = shiftedDate(date, bound.selection);
            timeAlternative = resolvedTimeAlternative(resolved, date);
          }
          if (!date) {
            if (!inherited)
              date = { date_selection: "latest_snapshot", anchor_date: businessDate() };
            else {
              const dates = inheritedDates(contexts, selectedMetrics, orgs.codes);
              const dateGroups = dates.groups.map((group) => ({
                metric_refs: group.metric_refs,
                org_codes: group.org_codes,
                date:
                  group.date.start === group.date.end
                    ? group.date.start
                    : `${group.date.start}至${group.date.end}`,
              }));
              if (dates.missing.length)
                return error(
                  "ANALYSIS_CONTEXT_UNAVAILABLE",
                  "这些机构与指标没有唯一可继承的期间。请结合本轮问题和已有参考资料明确填写date（新问题可选latest），无需让用户重复已说明的条件。",
                  { unresolved_targets: dates.missing, date_groups: dateGroups },
                );
              if (dates.groups.length > 1)
                return error(
                  "ANALYSIS_DATE_GROUPS_REQUIRED",
                  "这些机构与指标的实际期间不同。可按date_groups的机构、指标和日期分批查询；需要同期间对比时，请结合问题明确选择共同date，不要静默合并。",
                  { date_groups: dateGroups },
                );
              date = dates.groups[0]?.date;
            }
          }
          if (!date)
            return error("ANALYSIS_DATE_AMBIGUOUS", "当前统计期间未确定，不能改为默认最新日期。");
          if (input.method === "compare" && input.comparisons?.length === 1 && !input.comparison_basis && !input.independent) {
            const declaration = input.target_change?.attribution_request;
            const attribution = declaration === undefined ? currentInquiryAttributionRequest(messages, request.operationId)
              : inquiryAttributionSource(declaration, request.originalMessage);
            const snapshot = date.date_selection === "latest_snapshot" || date.date_selection === "latest_common" ||
              date.date_selection === "exact" && date.start === date.end && (date.dates?.length ?? 0) <= 1;
            if (attribution && snapshot && catalogMetrics.length === refs.length &&
                hasPairedCatalogDifferences(catalogMetrics, input.comparisons[0]!)) {
              return error("ANALYSIS_COMPARISON_BASIS_REQUIRED",
                "所选指标同时包含当日值和同期间的正式差额。解释正式变动时用observe并省略comparisons；若用户还要求比较两项指标各自的两期观测值，保留compare和comparisons，补充comparison_basis=period_values。",
                undefined, ["method", "comparisons", "comparison_basis", "metric_refs"]);
            }
          }
          // 共同日属于整个参与集合；少一项或分批取最新，都可能改变统计日。
          const commonDate = date.date_selection === "latest_common";
          const {organization_alignment: alignment, ...originalDate} = date;
          date = originalDate;
          if (input.method === "observe" && orgs.codes.length > 1 && !target && queryConditions && !input.independent) {
            if (commonDate) date = {...date, organization_alignment: "strict_reference"};
            else if (!date.dates?.length && (date.date_selection === "latest_snapshot" || date.date_selection === "latest_in_range"))
              date = {...date, organization_alignment: alignment ?? "per_metric"};
          }
          if (commonDate) {
            if (excluded.length || identityGap || missingTargetCodes.length)
              return error("INQUIRY_TARGET_UNRESOLVED", "尚未确认全部机构或指标，无法确定共同统计日。");
            if (refs.length > PLAN_METRIC_LIMIT)
              return error("ANALYSIS_METHOD_BATCH_UNSUPPORTED", `最近共同日须一次核对全部指标，单批最多${PLAN_METRIC_LIMIT}项。`);
          }
          // 主榜只排一次。附带指标和榜内筛选共用后端核实的名单及实际统计日。
          const rankBy = input.rank_by;
          const rankStep: AnalysisPlan["steps"][number] | undefined = rankBy ? {
            id: "rank", method: "ranking", metric_refs: [rankBy], position: input.position ?? "top",
            top_n: rankingLimit(input, orgs), answers: ["q1"], rationale: "按指定指标确定榜单及统计日。",
          } : undefined;
          let independentFilters: Pick<AnalysisPlan, "requirements" | "steps"> | undefined;
          if (input.method === "filter" && input.criteria) {
            const candidates = analysisCandidates(request);
            const names = new Map(candidates.map(candidate =>
              [bindings[candidate.binding_ref] ?? candidate.binding_ref,
                [candidate.name, candidate.base_name ?? "", ...(candidate.aliases ?? [])]] as const));
            const comparisonMetrics = new Set(candidates
              .filter(metric => {
                const role = metric.analysis_hint?.comparison_role;
                if (role === "rate") {
                  const raw = metric.value_policy === "source_raw_v1";
                  const encoding = raw ? metric.source_value_encoding : metric.value_encoding;
                  return (encoding === "ratio" || encoding === "percent") && (raw || metric.unit === "%");
                }
                return role === "difference" || ["较同期", "较上月", "较年初"].includes(metric.value_basis ?? "");
              })
              .map(metric => bindings[metric.binding_ref]).filter((ref): ref is string => !!ref));
            const source = target?.sourceQuestion.trim();
            const question = source && request.originalMessage.includes(source) ? source : request.originalMessage;
            const ranked = catalogMetrics.find(metric => bindings[metric.binding_ref] === rankBy);
            let correction: string | undefined;
            const filterGroups = planFilterCriteria(input.criteria, question, previous, preserve, names, input.filter_groups,
              comparisonMetrics, rankBy && input.top_n && ranked?.unit
                ? {metricRef: rankBy, topN: input.top_n, baseName: ranked.base_name || ranked.name, unit: ranked.unit}
                : rankBy ? undefined : {organizationCount: orgs.codes.length, units: new Map(candidates.map(metric =>
                    [bindings[metric.binding_ref] ?? metric.binding_ref, metric.unit]))},
              (reason, missingPrevious) => {
                const scope = missingPrevious && baseline && !input.target_change?.organizations
                  ? filterScopeHint(request, baseline) : undefined;
                correction = scope ? "沿用筛选时缺少上轮条件。" + scope : reason;
              });
            if (!filterGroups)
              return error("ANALYSIS_FILTER_SOURCE_REQUIRED", correction ??
                "按原问题核对完整条件。明确数值用quantity；仅表述增减时用positive_change或negative_change、边界0，source.excerpt逐字引用本轮原文。沿用条件核对上次已查询的范围。",
                undefined, preserve && previous.length ? ["target_change", "criteria", "filter_groups"] : ["criteria", "filter_groups"]);
            // 分组序号按原参数顺序解释。执行请求与复用键只保存核验后的正式条件。
            input = {...input, criteria: filterGroups.flat().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))};
            if (filterGroups.length > 1 || input.rank_by) {
              if (input.rank_by && filterGroups.length > 11)
                return error("ANALYSIS_METHOD_BATCH_UNSUPPORTED", "一个计划最多12步，请按独立结果分批提交排名及后续筛选。");
              const symbols = {gt: ">", gte: "≥", lt: "<", lte: "≤"} as const;
              const subquestions = filterGroups.map((group, index) => ({
                id: `q${index + 1}`,
                question: group.map(c => `${names.get(c.metric_ref)?.[0] ?? c.metric_ref}${symbols[c.operator]}${c.value}${c.unit}`).join("且") + "的机构名单及家数",
              }));
              const individualRequirements = subquestions.length <= PLAN_REQUIREMENT_LIMIT;
              const requirements = individualRequirements && subquestions.length > 1 ? subquestions : [{id: "q1", question: question.slice(0, 8000)}];
              independentFilters = {requirements, steps: filterGroups.map((group, index) => ({
                id: `s${index + 1}`, method: "filter", metric_refs: [...new Set(group.map(c => c.metric_ref))].sort(),
                criteria: group, answers: [individualRequirements ? subquestions[index]!.id : "q1"],
                rationale: subquestions[index]!.question.slice(0, 500),
                ...(input.rank_by ? {depends_on: ["rank"], ranking_scope_step: "rank"} : {}),
              }))};
              if (rankStep)
                independentFilters.steps.unshift({...rankStep, answers: requirements.map(item => item.id)});
            }
          }
          const matchingScope = current.filter(item => (item.evidence as InquiryEvidence).unresolved_org_notice === scopeGap);
          const allowSubsetReuse = !commonDate && !missingTargetCodes.length && !scopeGap;
          const topicReuse = !allowSubsetReuse
            ? undefined : reusableTopicObservations(current, request, refs, orgs, date, input);
          const metadataReuse = reusableMetadataBlockers(
            allowSubsetReuse ? current : [],
            request, refs.filter(ref => !topicReuse?.refs.includes(ref)), orgs, date, input,
          );
          const initialSources = [...new Set([...(topicReuse?.sources ?? []), ...metadataReuse.sources])];
          const batches = chunks(refs.filter(ref => !topicReuse?.refs.includes(ref) && !metadataReuse.refs.includes(ref)), PLAN_METRIC_LIMIT);
          if (!batches.length && initialSources.length === 1)
            return reused(initialSources[0]!, {primary: !input.independent,
              requestedMetricCodes: [...metricCodes], metadataBlockers: metadataReuse.blockers.get(initialSources[0]!.ref)});
          const received: EvidenceReference[] = [...initialSources];
          const results: InquiryEvidence[] = [];
          let reusedSubset = false;
          const failures: Record<string, unknown>[] = [];
          const evidenceOffset = ((await request.answerEvidence?.()) ?? []).length;
          const ordinaryQuestion = target
            ? undefined
            : request.originalMessage || currentInquiryTarget(messages, request.operationId)?.sourceQuestion;
          const question = request.originalMessage || target?.sourceQuestion || ordinaryQuestion || input.purpose;
          // 同轮各批次回应同一个问题；局部取数目的只解释步骤，不重建业务要求。
          const requirementQuestion = target
            ? target.sourceQuestion || "查询已确认指标"
            : ordinaryQuestion || input.purpose;
          const purpose = requirementQuestion.slice(0, 500);
          for (const batch of batches) {
            const batchCodes = new Set(
              selectedMetrics
                .filter((_, index) => batch.includes(refs[index]!))
                .map((item) => item.code),
            );
            const baseKey = queryIdentity(request, batch, orgs, date, input, independentFilters?.steps);
            // 独立指标沿用原查询身份，允许拆批恢复。交集和结构计算仍须整批核验。
            const metricKeys = !input.rank_by && !commonDate && !missingTargetCodes.length && input.method !== "filter" && input.method !== "structure"
              ? Object.fromEntries(selectedMetrics.flatMap(({code}, index) =>
                code && batch.includes(refs[index]!)
                  ? [[code, queryIdentity(request, [refs[index]!], orgs, date, input)]] : []))
              : undefined;
            const queryKey = missingTargetCodes.length || scopeGap
              ? createHash("sha256").update(JSON.stringify([baseKey, missingTargetCodes, catalogServiceNotice, scopeGap])).digest("hex")
              : baseKey;
            const existing = matchingScope.find((item) => {
              const evidence = item.evidence as InquiryEvidence;
              return evidence.query_key === queryKey || evidence.resolved_query_key === queryKey;
            });
            if (existing) {
              received.push(existing);
              continue;
            }
            const subset =
              batches.length === 1 && allowSubsetReuse
                ? reusableObserveSubset(current, request, batch, orgs, date, input)
                : undefined;
            if (subset) {
              received.push(subset);
              reusedSubset = true;
              continue;
            }
            const plan: AnalysisPlan = {
              objective: purpose,
              scope_notice: "本次解析的机构和期间，实际覆盖见取数回执。",
              requirements: independentFilters?.requirements ?? [{ id: "q1", question: requirementQuestion.slice(0, 8000) }],
              steps: independentFilters?.steps ?? chunks(batch.filter(ref => ref !== rankBy), STEP_METRIC_LIMIT).map((step, index) => ({
                id: `s${index + 1}`,
                method: rankBy ? "observe" : input.method,
                ...(rankBy ? {depends_on: ["rank"], ranking_scope_step: "rank"} : {}),
                metric_refs: [...step].sort(),
                answers: ["q1"],
                rationale: input.purpose,
                ...(input.method === "filter" ? { criteria: input.criteria } : {}),
                ...(input.comparisons ? { comparisons: [...input.comparisons].sort() } : {}),
                ...(input.method === "ranking" && !rankBy
                  ? { position: input.position ?? "top", top_n: rankingLimit(input, orgs) }
                  : {}),
                ...(input.relation_id ? { relation_id: input.relation_id } : {}),
              })),
            };
            if (rankStep && !independentFilters) plan.steps.unshift(rankStep);
            const executionKey = createHash("sha256")
              .update(JSON.stringify({ queryKey, purpose }))
              .digest("hex");
            try {
              const result = await request.backend.analysisExecute(
                {
                  plan,
                  execution_mode: "inquiry",
                  conversation_id: await conversationId(request, context.abortSignal),
                  ...date,
                  ...(orgs.scope
                    ? {
                        organization_scope: orgs.scope,
                        scope_fingerprint: orgs.scope_fingerprint,
                        org_codes: [],
                      }
                    : { org_codes: [...orgs.codes].sort() }),
                  calculation_context: {
                    scope_id: request.operationId,
                    user_question: question,
                  },
                },
                executionKey,
                { signal: context.abortSignal },
              );
              if (!successful(result) || !Array.isArray(result.evidence_items) ||
                  !evidenceMatchesOrganizations(result, orgs.codes))
                throw new BackendApiError(
                  502,
                  "查询未返回完整证据回执。",
                  "ANALYSIS_EVIDENCE_INVALID",
                );
              // 后端返回的正式后续指标复用目录绑定，避免紧凑视图丢失可查询入口。
              catalogBindingView(request, result.followup_metrics);
              const details: InquiryEvidence = {
                ...result,
                execution_turn_id: request.operationId,
                query_key: queryKey,
                ...(metricKeys ? {batch_metric_keys: metricKeys} : {}),
                inquiry_date: date,
                inquiry_scope: orgs,
                ...(scopeGap || missingTargetCodes.length ? {
                  unavailable_target_metrics: missingTargetLabels,
                  ...(missingTargetLabels.length ? {unavailable_target_metric_codes: missingTargetCodes.filter(code => !catalogServiceCodes.includes(code))} : {}),
                  ...(scopeGap ? { unresolved_org_notice: scopeGap, result_completeness: "partial" } : {}),
                  ...(catalogServiceNotice ? {catalog_service_notice: catalogServiceNotice, catalog_service_metric_codes: catalogServiceCodes} : {}),
                  gaps: [
                    ...strings(result.gaps),
                    ...missingTargetLabels.map(label => `指标${label}的正式目录引用不可用，本轮未查该项。`),
                    ...(scopeGap ? [scopeGap] : []),
                    ...(catalogServiceNotice ? [catalogServiceNotice] : []),
                  ],
                  complete: false,
                } : {}),
                ...(input.independent ? { inquiry_scope_role: "reference" } : {}),
                ...bindingSnapshot(request),
              };
              delete details.inquiry_target;
              if (target)
                details.inquiry_target = {
                  target_ref: target.targetRef,
                  source: structuredClone(target.source),
                  metric_codes: [...batchCodes],
                  metric_refs: [...batch],
                  organizations: orgs,
                  time: date,
                  ...(target.comparisonOrganizations
                    ? {
                        target_organizations: structuredClone(target.organizations!),
                        comparison_organizations: orgs,
                      }
                    : {}),
                };
              delete details.time_variants;
              if (timeAlternative) details.time_variants = [timeAlternative];
              const actualDate = uniformQueryDate(sourceConditions(details), batchCodes);
              if (
                !target &&
                date.date_selection === "latest_snapshot" &&
                actualDate?.date_selection === "exact"
              )
                // latest 请求身份保持稳定；旧协议沿用实际日时可命中同一运行的已解析身份。
                details.resolved_query_key = queryIdentity(request, batch, orgs, actualDate, input, independentFilters?.steps);
              received.push({ ref: `e${evidenceOffset + results.length + 1}`, evidence: details });
              results.push(details);
            } catch (cause) {
              if (
                batches.length === 1 && !initialSources.length ||
                context.abortSignal?.aborted ||
                (cause instanceof BackendApiError && [401, 403].includes(cause.status))
              )
                throw cause;
              if (!(cause instanceof BackendApiError))
                console.error(
                  JSON.stringify({
                    event: "inquiry_batch_failed",
                    request_id: request.requestId,
                    operation_id: request.operationId,
                    query_key: queryKey,
                    error: cause instanceof Error ? cause.name : "UnknownError",
                    ...(cause instanceof Error && cause.stack
                      ? { stack: cause.stack.split("\n").slice(1).join("\n") }
                      : {}),
                  }),
                );
              // 已完成批次必须随失败一起落入工具回执；后续调用只恢复剩余批次。
              failures.push({
                kind: "analysis_evidence",
                status: "failed",
                execution_turn_id: request.operationId,
                error_code:
                  cause instanceof BackendApiError
                    ? (cause.code ?? "ANALYSIS_BATCH_FAILED")
                    : "ANALYSIS_BATCH_FAILED",
                retryable: cause instanceof BackendApiError && cause.status >= 500,
                ...(cause instanceof BackendApiError ? { http_status: cause.status } : {}),
                query_key: queryKey,
                ...(metricKeys ? {batch_metric_keys: metricKeys} : {}),
                requested_metric_codes: [...batchCodes],
                requested_metric_names: [...batchCodes].map(code =>
                  analysisCandidates(request).find(item => item.code === code)?.name || code),
                notice:
                  "本批查询未完成，已取得的其他批次证据保留。重试会复用已完成批次，不能将当前结果视为目标全部完成。",
              });
              // 目录口径和服务暂不可用只影响这个独立批次；未知错误仍保留断点。
              if (!(cause instanceof BackendApiError) ||
                  (cause.status < 500 && ![
                    "ANALYSIS_METADATA_CHANGED", "ANALYSIS_BINDING_INVALID",
                  ].includes(cause.code ?? ""))) break;
            }
          }
          if (batches.length === 1 && !initialSources.length) {
            if (!results.length)
              return reused(received[0]!, {primary: !input.independent,
                requestedMetricCodes: reusedSubset ? [...metricCodes] : undefined});
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(inquiryEvidenceView({ ...results[0]! }, received[0]!.ref)),
                },
              ],
              details: results[0]!,
            };
          }
          const completedCodes = new Set(
            received.flatMap((item) =>
              ((item.evidence as InquiryEvidence).metric_descriptors ?? [])
                .map((metric) => metric.code)
                .filter((code) => metricCodes.has(code)),
            ),
          );
          const progress = {
            target_ref: target?.targetRef,
            requested_metric_codes: [...metricCodes, ...missingTargetCodes],
            completed_metric_codes: [...completedCodes],
            pending_metric_codes: [...metricCodes, ...missingTargetCodes]
              .filter((code) => !completedCodes.has(code)),
          };
          const status = failures.length || missingTargetCodes.length || scopeGap
            ? (received.length ? "partial" : "failed") : "succeeded";
          const reuse =
            !results.length && !failures.length
              ? {
                  reused: true,
                  no_new_evidence: true,
                  evidence_refs: received.map((item) => item.ref),
                }
              : {};
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  kind: "semantic_results",
                  status,
                  ...reuse,
                  query_progress: progress,
                  results: [
                    ...received.map((item) => metadataReuse.blockers.has(item.ref)
                      ? {...inquiryEvidenceView({...item.evidence}, item.ref), kind: "inquiry_query_reuse", status: "succeeded",
                          no_new_evidence: true, metadata_blockers: metadataReuse.blockers.get(item.ref)}
                      : topicReuse?.sources.includes(item)
                      ? { kind: "inquiry_query_reuse", status: "succeeded", no_new_evidence: true, evidence_ref: item.ref,
                          run_ref: (item.evidence as AnalysisEvidence).run_ref, notice: "已完成部分沿用原引用，本次只查询剩余指标。" }
                      : inquiryEvidenceView({ ...item.evidence }, item.ref)),
                    ...failures,
                  ],
                }),
              },
            ],
            details: {
              kind: "semantic_results",
              status,
              ...reuse,
              ...(!input.independent
                ? {
                    inquiry_primary_run_refs: received.map(
                      (item) => (item.evidence as AnalysisEvidence).run_ref,
                    ),
                  }
                : {}),
              query_progress: progress,
              results: [...results, ...failures],
            },
          };
        },
      );
      if (first && ["succeeded", "partial"].includes(String(record(result.details).status))) {
        result.details = {...record(result.details), inquiry_attribution_anchors:
          selected.map(({metric_code, org_code, date}) => ({metric_code, org_code, date}))};
      }
      return queryReceipt(result, request, change?.summary_only);
    },
  };
  const availability: AgentHarnessTool<AskMetricRequestContext, typeof availabilityParameters> = {
    name: "metric_availability",
    label: "查看指标或日期覆盖",
    parameters: availabilityParameters,
    description:
      "默认dates查询指标记录日期，需metric_refs，首次声明target_change。各家最新有效值和日期用metric_query的independent对齐。指定日查值后缺数不另探日期。实际有过哪些指标用dimension=metrics、scope=named、org_names，不传metric_refs和target_change。coverage指定union至少一家、each逐家、common区间内每家有过，不保证同日。起止日start/end成对，省略查全部期间。记录不保证有效值。",
    execute: async (_id, raw, _update, request, _invocation, context) => {
      context.abortSignal?.throwIfAborted();
      if(raw.dimension==="metrics"){
        if(request.inquiryAdmission||raw.target_change||raw.target_ref||raw.independent||raw.metric_refs||
          raw.scope==="all_banks"||raw.scope==="named"&&!raw.org_names?.length)
          return error("ANALYSIS_SCOPE_INVALID","按本轮已核实范围或用named和org_names点名查询指标覆盖，不混用其他目标参数。");
        return prepareDiscovery(request,raw.org_names?{org_names:raw.org_names,org_scope:"named"}:{},
          {mode:raw.coverage??"union",...(raw.start!==undefined?{start:raw.start}:{}),
            ...(raw.end!==undefined?{end:raw.end}:{}),...(raw.page?{page:raw.page}:{}),
            ...(raw.page_size?{page_size:raw.page_size}:{})},context.abortSignal);
      }
      if(!raw.metric_refs?.length||raw.coverage)
        return error("ANALYSIS_BINDING_INVALID","查看日期须提交正式指标引用，逐家、并集和共同指标仅用于metrics。");
      let input={...raw,metric_refs:raw.metric_refs};
      const result = await executeWithInquiryTarget(
        input,
        request,
        context.abortSignal,
        async (queryConditions) => {
          const receipts = await laneEvidence(request);
          const target = acceptedQueryTarget(request, input, receipts, "availability");
          if (target && "isError" in target) return target;
          let missingLabels: string[] = [];
          if (target) {
            const metricRefs = await acceptedMetricRefs(request, target, context.abortSignal);
            if ("isError" in metricRefs) return metricRefs;
            missingLabels = metricRefs.missingLabels;
            if (metricRefs.serviceError) throw metricRefs.serviceError;
            input = { ...input, target_ref: target.targetRef, metric_refs: metricRefs.refs };
          }
          const bindings = catalogBindingState(request),
            candidates = analysisCandidates(request);
          const selected = input.metric_refs.map((ref) => ({
            ref,
            signature: bindings[ref] ?? bindings[`code:${ref}`],
          }));
          const metrics = selected.map((item) => ({
            ref: item.ref,
            code: item.signature
              ? candidates.find((candidate) => bindings[candidate.binding_ref] === item.signature)
                  ?.code
              : undefined,
          }));
          if (
            metrics.some((item) => !item.code) ||
            new Set(metrics.map((item) => item.code)).size !== metrics.length
          )
            return error(
              "ANALYSIS_BINDING_INVALID",
              "请使用metric_search返回的非重复正式指标引用，不能编造编码或签名。",
              undefined,
              ["metric_refs"],
              {
                validation_stage: metrics.some((item) => !item.code)
                  ? "binding_resolution"
                  : "binding_duplicates",
              },
            );
          const orgs =
            queryConditions?.organizations ??
            (await queryOrganizations(
              input,
              request,
              context.abortSignal,
              target?.comparisonOrganizations ?? target?.organizations,
            ));
          if ("isError" in orgs) return orgs;
          const pending = orgs.unresolved_names ?? queryConditions?.targetOrganizations?.unresolved_names;
          if (pending?.length || orgs.scope_gap || queryConditions?.targetOrganizations?.scope_gap)
            return error("ANALYSIS_SCOPE_UNRESOLVED", "尚未核实全部机构，无法说明所问范围的日期覆盖。",
              {status: "needs_confirmation", unresolved_names: pending}, ["scope", "org_names"]);
          const { start, end } = input;
          if (
            (start !== undefined || end !== undefined) &&
            (!start || !end || !isCalendarDate(start) || !isCalendarDate(end) || start > end)
          )
            return error(
              "AVAILABILITY_DATE_REQUIRED",
              "限定覆盖区间时请成对填写有效start/end；查看该指标和机构的全部已有日期时都省略，不必猜测日期范围。",
              undefined,
              ["start", "end"],
            );
          const spec = {
            dimension: "dates" as const,
            org_codes: [...orgs.codes].sort(),
            metric_codes: metrics.map((item) => item.code!).sort(),
            ...(start && end ? { start, end } : {}),
            match: queryConditions?.time.date_selection === "latest_common" ? "all" as const : "any" as const,
            page: input.page ?? 1,
            page_size: input.page_size ?? 12,
          };
          const targetGap = missingLabels.length ? {
            complete: false,
            unavailable_target_metrics: missingLabels,
            gaps: [`指标${missingLabels.join("、")}的正式目录引用不可用，本次日期覆盖仅适用于已查询指标。`],
          } : {};
          const availabilityKey = createHash("sha256").update(JSON.stringify({
            actor: request.actor.id, session: request.sessionId, operation: request.operationId,
            target: input.target_ref ?? null, spec,
            bindings: selected.map(item => item.signature).sort(),
            scope: orgs.scope ?? null, fingerprint: orgs.scope_fingerprint ?? null,
          })).digest("hex");
          const scopeKey = availabilityScopeKey(request, selected.map(item => item.signature!), orgs, input.target_ref);
          const messages = (await request.turnMessages?.()) ?? [];
          // 机构与正式指标仍先核验；旧回执只走精确条件复用，完整新回执才可推导子区间。
          const previous = currentTurnMessages(messages).reverse().find(message =>
            message.role === "toolResult" && message.toolName === "metric_availability" && !message.isError &&
            record(message.details).kind === "data_availability" && record(message.details).status === "succeeded" &&
            record(message.details).availability_key === availabilityKey);
          const previousView = previous && toolView(previous);
          context.abortSignal?.throwIfAborted();
          if (previous?.role === "toolResult" && previousView) {
            const reuse = { reused: true, no_new_evidence: true };
            return {
              content: [{ type: "text", text: JSON.stringify({ ...previousView, ...reuse, ...targetGap,
                reuse_notice: "该机构、指标、日期范围和页码已在本轮查询，本次复用原日期证据，没有新增记录；有日期记录仍不代表指标数值有效。" }) }],
              details: { ...record(previous.details), ...reuse, ...targetGap, availability_scope_key: scopeKey,
                availability_source_key: record(previous.details).availability_source_key ?? availabilityKey,
                execution_turn_id: request.operationId, request: spec },
            };
          }
          const reused = reusableAvailability(messages, scopeKey, spec);
          const result = reused?.result ?? await request.backend.dataAvailability(spec, {
            signal: context.abortSignal,
          });
          if (result.status !== "succeeded")
            throw new BackendApiError(
              502,
              "日期覆盖未返回完整回执。",
              "AVAILABILITY_EVIDENCE_INVALID",
            );
          // 模型只需日期覆盖；完整机构条件仍保留在回执中，供权限核验和历史审计。
          const view = {
            status: result.status,
            ...targetGap,
            metric_names: result.metric_names,
            org_count: result.org_count,
            request: { start: start ?? null, end: end ?? null, match: spec.match },
            groups: result.groups.map((group) => ({
              date_count: group.date_count,
              earliest: group.earliest,
              latest: group.latest,
              dates: group.dates,
              has_more: group.has_more,
            })),
            page: result.page,
            page_size: result.page_size,
            notice: result.notice,
            ...(reused ? {reused: true, no_new_evidence: true,
              reuse_notice: "本次日期范围已包含在本轮完整覆盖证据中，按本次范围和页码筛选已有日期，没有新增记录；有日期记录仍不代表指标数值有效。"} : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(view) }],
            details: {
              kind: "data_availability",
              ...result,
              ...targetGap,
              availability_key: availabilityKey,
              availability_scope_key: scopeKey,
              ...(reused ? {reused: true, no_new_evidence: true, availability_source_key: reused.sourceKey} : {}),
              execution_turn_id: request.operationId,
              request: spec,
              ...(target
                ? {
                    inquiry_target: {
                      target_ref: target.targetRef,
                      source: structuredClone(target.source),
                      metric_codes: metrics.map((item) => item.code!),
                      organizations: orgs,
                      time: request.timeOverride ?? structuredClone(target.time),
                    },
                  }
                : {}),
            },
          };
        },
      );
      return queryReceipt(result, request, input.target_change?.summary_only);
    },
  };
  const read: AgentHarnessTool<AskMetricRequestContext, typeof readParameters> = {
    name: "analysis_read",
    label: "读取已有查询结果",
    parameters: readParameters,
    description:
      "按当前会话分支的run_ref重新核验权限，返回本轮e引用。跨轮引用数值时分别回读所用查询，不用相近指标代替。本轮已有引用直接复用。原榜排名、严格高低家数和统计用focus指定机构和指标回读，本轮主题省略明细可用focus分页读取。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      const runRef = String(input.run_ref);
      const messages = (await request.turnMessages?.()) ?? [];
      const source =
        (await laneEvidence(request, messages)).find((item) => item.run_ref === runRef) ??
        (await request.history.analysisSource?.(runRef));
      const conversation = await request.commands.getConversationId();
      if (!source || !conversation)
        return error(
          "ANALYSIS_RUN_NOT_FOUND",
          "当前会话分支没有该查询回执，不能读取其他会话结果。",
        );
      const result = await request.backend.analysisEvidence(runRef, conversation, {
        signal: context.abortSignal,
      });
      if (
        !successful(result) ||
        result.run_ref !== runRef ||
        result.conversation_id !== conversation
      )
        throw new BackendApiError(502, "历史查询回执身份不一致。", "ANALYSIS_EVIDENCE_INVALID");
      const current = (await request.answerEvidence?.()) ?? [];
      const existing = current.find(
        (item) => successful(item.evidence) && item.evidence.run_ref === runRef,
      );
      if (existing && input.focus) {
        if (records(record(existing.evidence).evidence_items).some(atom => atom.judgment_kind === "ranking")
            && !record(existing.evidence).topic_execution)
          return reused(existing, {focus: input.focus});
        if (record(record(existing.evidence).topic_execution).completed !== true)
          return error("TOPIC_READ_SOURCE_REQUIRED", "focus用于已有排名或已完成主题的省略明细；其他来源按原方式读取。");
        const focus = input.focus;
        const key = JSON.stringify([runRef, focus.org_code, [...focus.metric_codes].sort(), focus.offset ?? 0]);
        const messages = (await request.turnMessages?.()) ?? [];
        if (messages.some(message => message.role === "toolResult" && record(message.details).topic_slice_key === key))
          return reused(existing);
        const view = record(inquiryEvidenceView(record(existing.evidence), existing.ref));
        // 只补尚未展示的引用，focus不能变成重复注入完整主题的旁路。
        const shown = new Set<string>();
        const visit = (value: unknown) => {
          if (typeof value === "string") shown.add(value);
          else if (Array.isArray(value)) value.forEach(visit);
          else if (value && typeof value === "object") Object.values(value).forEach(visit);
        };
        for (const message of messages) if (message.role === "toolResult") for (const block of message.content) {
          if (block.type !== "text") continue;
          try { visit(JSON.parse(block.text)); } catch { /* 非JSON回执不提供主题事实。 */ }
        }
        const tables = records(view.tables).filter(table => focus.metric_codes.includes(String(table.metric_code)));
        const selected = tables.flatMap(table => (Array.isArray(table.rows) ? table.rows : [])
          .filter((row: unknown): row is string[] => Array.isArray(row) && row[1] === focus.org_code)
          .map(row => ({table, row})));
        const offset = focus.offset ?? 0;
        const page = selected.slice(offset, offset + 50).filter(item => !shown.has(String(item.row[0])));
        if (!page.length) return reused(existing);
        const body = {
          kind: "topic_evidence_slice", status: "succeeded", run_ref: runRef, evidence_ref: existing.ref,
          organizations: { [focus.org_code]: record(view.organizations)[focus.org_code] },
          tables: tables.flatMap(table => {
            const rows = page.filter(item => item.table === table).map(item => item.row);
            return rows.length ? [{...table, rows}] : [];
          }),
          unavailable_metrics: records(view.unavailable_metrics).filter(metric => focus.metric_codes.includes(String(metric.metric_code))),
          next_offset: offset + 50 < selected.length ? offset + 50 : null,
          notice: "来自同一已授权主题的省略明细；引用身份不变，无新增取数。",
        };
        if (Buffer.byteLength(JSON.stringify(body)) > 64000)
          return error("TOPIC_READ_BUDGET", "本页超过展示预算，请减少本次指标数；无需重新查询。");
        return { content: [{ type: "text", text: JSON.stringify(body) }], details: {
          kind: "inquiry_query_reuse", status: "succeeded", run_ref: runRef,
          no_new_evidence: true, topic_slice_key: key,
        } };
      }
      if (existing) return reused(existing);
      catalogBindingView(request, result.metric_descriptors);
      catalogBindingView(request, result.followup_metrics);
      const original = messages.find(message => message.role === "toolResult" &&
        businessEvidences(message.details).some(evidence => evidence === source));
      const provenance = inquirySourceContext(source, original?.role === "toolResult" ? original.details : undefined);
      const origin = provenance.inquiry_target_snapshot;
      const target = currentInquiryTarget(messages, request.operationId) ?? request.inquiryTargetContext?.baseline;
      const snapshots = messages.flatMap(message => {
        if (message.role !== "toolResult") return [];
        const snapshot = readInquiryTargetSnapshot(record(message.details).inquiry_target_snapshot);
        return snapshot ? [snapshot] : [];
      });
      const continues = origin && target && provenance.inquiry_scope_role !== "reference" &&
        origin.topic === target.topic &&
        (inquiryTargetHasAncestor(target, origin.ref, snapshots) ||
          await request.history.inquiryTargetAncestor?.(target, origin.ref));
      const details: InquiryEvidence = {
        ...result,
        execution_turn_id: source.execution_turn_id ?? source.scope_id,
        result_reused: true,
        ...bindingSnapshot(request),
      };
      // 后端只提供事实，目标关联只由宿主原回执及本轮父链证明；旧回读证明不跨轮继承。
      for (const key of ["inquiry_target_snapshot", "inquiry_reuse_target_ref", "inquiry_scope_role", "inquiry_date", "inquiry_scope"])
        delete (details as unknown as Record<string, unknown>)[key];
      Object.assign(details, provenance, continues ? {inquiry_reuse_target_ref: target.ref} : {});
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(inquiryEvidenceView({ ...details }, `e${current.length + 1}`, input.focus)),
          },
        ],
        details,
      };
    },
  };
  // 分页、同轮复用和首次回读走同一展示契约，不改变历史来源的内容。
  const scopedRead: typeof read = {
    ...read,
    execute: async (...args) => queryReceipt(await read.execute(...args), args[3], args[1].summary_only),
  };
  return [search, query, availability, scopedRead];
}
