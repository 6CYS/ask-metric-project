import { createHash } from "node:crypto";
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
  receiptBindings,
  catalogBindingState,
  catalogBindingView,
  type AnalysisCandidate,
} from "../analysis/bindings.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import { canonicalFilterUnit, filterSourceIssues, planFilterCriteria } from "./filterCriteria.js";
import type { AnalysisPlan } from "../analysis/contracts.js";
import type {
  FieldResolution,
  DateModelValue,
  ResolvedOrganizations,
  TimeAlternative,
} from "../business-context/types.js";
import { businessDate } from "../business-context/resolvers.js";
import { businessKey } from "../business-context/service.js";
import { inquiryCatalogView, inquiryEvidenceView, inquiryMetadataBlockers, type InquiryMetadataBlocker } from "./view.js";
import { getPriorComparisonConclusions, previousFilter, previousObservation, type ComparisonConclusion } from "./comparisonConclusions.js";
import { formalComparison, formalDifferencePeriod, publishedBasis } from "./comparisonIdentity.js";
import {comparisonBatch, isChangeMetric, observationBatch, publishedChoices} from "./comparisonPlan.js";
import {
  attributionMetricCodes, drillLinks, drillQuerySuggestion, expandableDrillParents, followupLinks, selectAttributionConclusions, verifiedDrillChanges,
  type AttributionMetricScope,
} from "./attributionQuery.js";
import { MAX_QUERY_METRICS, PLAN_METRIC_LIMIT } from "./limits.js";
import { isCalendarDate } from "../tools/shared.js";
import { hasInputEvidence, normalizeInputEvidence } from "../business-context/inputEvidence.js";
import { currentTurnMessages, restoreTurnDiscovery } from "../tools/turnContract.js";
import {queryExecutionProgress, queryResultStatus} from "../queryResultStatus.js";
import type { InquiryAcceptedTarget } from "./admission.js";
import { availabilityGuidance, availabilityScopeKey, reusableAvailability, sameDateRequest } from "./availabilityReuse.js";
import {
  admittedDate,
  dateValue,
  admittedInquirySnapshot,
  inquiryAttributionSource,
  inquiryTargetChangeSchema,
  inquiryDateCalendarSchema,
  currentInquiryTarget,
  inquiryTargetFromMessage,
  currentInquiryAnswerIntent,
  currentInquiryAttributionRequest,
  inquiryTargetCoverage,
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
const searchParameters = Type.Object(
  {
    keywords: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
      minItems: 1,
      maxItems: PLAN_METRIC_LIMIT,
      description:
        "每项独立检索一个完整指标表达，将业务主体与所需口径放在同一项；多项用于不同指标或同一指标的完整替代表达，不是分词后的AND条件。",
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
          "本轮已接纳目标的 targetRef。多个目标时必填，单个可省略。宿主锁定已确认指标、机构、期间和操作。补充比较要求用 target_change 的 mode=update、base_ref=该引用和 required_metrics。只列数值时可省略变更。",
      }),
    ),
    independent: Type.Optional(
      Type.Boolean({
        description:
          "本轮主目标取数完成后可独立补查，仅作参考。单机构单日追因时省略的范围沿用该机构和日期，其他范围请明确提供机构和日期，不能同时指定target_ref或target_change。",
      }),
    ),
    purpose: Type.String({ minLength: 1, maxLength: 500, description: "本批要解决的业务问题；成组选择所需指标，补查时说明现有证据尚待解决的事项。" }),
    metric_refs: Type.Array(Type.String({ minLength: 1 }), {
      maxItems: MAX_QUERY_METRICS,
      uniqueItems: true,
      description:
        "使用 attribution_refs 时只重验所选结论，其他观测明确选择，空数组不查分项。其他查询传本轮k引用、正式编码或完整名称，歧义项按候选澄清。同范围、同期间、同方法所需的指标合并提交，包括正式值、变化额和增幅。执行器按现有单步、单批容量拆分，同条件已完成来源可复用。",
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
          "只选本批取数的机构，省略即按主目标取数。named 填名称、别名或编码，all_banks 省略名单。",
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
          "observe读取所选正式指标（含变化额、增幅）。compare按已声明的比较目标取数，基础指标优先使用正式变化；明确按两期观测比较才选period_values，不能把变化额当作上期值。trend查询多个统计期的变化，structure按正式指标关系计算结构；ranking按所选指标排序，增速排名选对应期间的正式增幅（growth_rates），变动额排名选正式增量。comparisons不改变排序指标。在指定日有数者中排名用exact，latest_common要求全员均有值。榜单可回读严格高低和相等家数，同日金额榜单另提供均值及本机构减均值差额；filter按同一统计日逐机构核验阈值。",
      },
    ),
    trend_window: Type.Optional(Type.Union(
      [
        Type.Literal("year_to_date", {description: "从最新有效日所在年1月起，月数由服务端确定。"}),
        Type.Integer({minimum: 1, maximum: 36,
          description: "仅明确回看固定时长时折算为月数，含截至月，可跨年。"}),
      ],
      {description: "仅限trend、time:null、selection:latest。年初至最新一期用year_to_date，不能用整年总月数。服务端逐月取最后有效日。指定日历区间或严格月末改用time。"},
    )),
    filter_output: Type.Optional(Type.Union([Type.Literal("count"),Type.Literal("members")], {
      description:"仅 filter 使用。只问家数或明确不展示名单时选 count，所问包含成员或明细时选 members。只改变本轮正文，不改变筛选条件。",
    })),
    criteria: Type.Optional(Type.Array(Type.Object({
      metric_ref: Type.String({minLength: 1}),
      operator: Type.Union([Type.Literal("gt"), Type.Literal("gte"), Type.Literal("lt"), Type.Literal("lte")]),
      value: Type.String({pattern: "^-?[0-9]{1,30}(\\.[0-9]{1,20})?$", maxLength: 52}),
      unit: Type.String({minLength: 1, maxLength: 12}),
      source: Type.Optional(Type.Object({
        kind: Type.Union([Type.Literal("include"), Type.Literal("exclude"), Type.Literal("positive_change"), Type.Literal("negative_change"), Type.Literal("inherit")]),
        excerpt: Type.String({minLength: 1, maxLength: 500, description: "逐字摘录唯一连续的完整条件，含排除范围、开闭端点或整个区间。多指标共用门槛时，每项照抄同一段含全部指标和门槛的原文，不要拆写为各自的句子。"}),
        metric_name: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: "同量纲多指标的数量条件每项必填。共用门槛时 excerpt 相同，metric_name 分别选摘录中的正式全名或唯一目录别名。"})),
      }, {additionalProperties: false, description: "新增或修改数量条件必填。operator 表达原条件，含等号用 gte/lte。include 保留命中集合，exclude 排除单个条件命中集合，勿预先取补。排除整个区间或复合条件不可拆成逐项取反，应澄清。完全沿用已执行条件可省略 source 或用 inherit 摘录本轮沿用原文。正式比较指标只问方向时用 positive_change 或 negative_change，边界为0。"})),
    }, {additionalProperties: false}), {
      minItems: 1, maxItems: 12,
      description: "只需家数时在工具顶层选择 filter_output=count。filter 的全部条件，同组同时满足。筛选增减直接选正式变化指标，metric_refs 和 criteria 同指该指标。仅筛选时由 criteria 声明目标，无须另填 required_metrics、comparison_role、comparisons 或 comparison_basis。只问变化方向用 source.kind=positive_change 或 negative_change，不当作明示的数量门槛。阈值使用十进制字符串和用户原单位，不自行缩放。例如低于1.8%为lt、1.8、%。",
    })),
    filter_context: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 500}), {
      maxItems: 12, description: "仅当原文有不作阈值的数量时，逐字摘录其上下文，如展示家数、背景或被替换的旧值。不能用来忽略筛选条件。",
    })),
    filter_groups: Type.Optional(Type.Array(
      Type.Array(Type.Integer({minimum: 1, maximum: 12}), {minItems: 1, maxItems: 12, uniqueItems: true}),
      {minItems: 1, maxItems: 12, description: "一次回答多个筛选子问时，每组列出属于该子问的criteria序号（从1开始）。每个条件恰好列一次；每组独立计算一份名单和家数。单一交集可省略，沿用父目标时默认保持已执行分组。"},
    )),
    rank_by: Type.Optional(Type.String({minLength: 1, description:
      "仅用于先排名再筛选。引用metric_refs中的排名指标，配合top_n和position限定候选名单；criteria只填写名单内需要核验的条件。筛选保留原排名，不补位。"})),
    comparisons: Type.Optional(
      Type.Array(Type.Union([Type.Literal("mom"), Type.Literal("yoy"), Type.Literal("ytd")]), {
        minItems: 1,
        maxItems: 3,
        uniqueItems: true,
        description: "已在required_metrics声明期间时省略，本次只取其中一部分时再选。按两期观测计算时mom取上月同日、yoy取上年同日、ytd取上年末。上季末或其他指定基期用observe分别查询两个实际日期，不能用mom代替。用observe读取已发布的正式比较指标时，此字段选择本轮用户要求的期间，其基期按指标定义。",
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
type QueryInput = Static<typeof queryParameters>;

/** 同轮补查从成功回执恢复主项及已选择的直接分项，旧回执只支持原有的同层查询。 */
function currentDrillScope(
  messages: readonly AgentMessage[], operationId: string,
  selected: readonly ComparisonConclusion[], targetRef?: string,
) {
  const turn = currentTurnMessages(messages);
  for (const [index, message] of turn.entries()) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "metric_query") continue;
    const receipt = record(message.details);
    const target = readInquiryTargetSnapshot(receipt.inquiry_target_snapshot);
    if (target?.operationId !== operationId || targetRef && target.ref !== targetRef) continue;
    const anchors = records(receipt.inquiry_attribution_anchors);
    // 补查允许重申原结论，新增、删减或更换比较期间均须重新核定直接下级。
    if (selected.length && (selected.length !== anchors.length || !selected.every(item => anchors.some(anchor =>
      anchor.metric_code === item.metric_code && anchor.date === item.date && anchor.org_code === item.org_code)))) continue;
    const anchor = anchors[0];
    const scope = record(receipt.inquiry_attribution_metric_scope);
    if (anchor && typeof anchor.date === "string" && typeof anchor.org_code === "string" &&
        Array.isArray(scope.bases) && Array.isArray(scope.differences)) {
      const branches = records(scope.branches);
      const differences = strings(scope.differences);
      // 先看主项再选直属分项时，后续同目标的实际取值也能开启该分支。
      // 可达范围仍以首次签发的直属集合为界，不能将下一级重新当作根。
      if (Array.isArray(scope.branches)) for (const later of turn.slice(index + 1)) {
        if (later.role !== "toolResult" || later.isError || later.toolName !== "metric_query") continue;
        const batch = record(later.details);
        const next = readInquiryTargetSnapshot(batch.inquiry_target_snapshot);
        if (next?.ref !== target.ref || next.operationId !== operationId || batch.inquiry_scope_role) continue;
        const repeated = records(batch.inquiry_attribution_anchors);
        if (repeated.length && (repeated.length !== anchors.length || !anchors.every(item => repeated.some(other =>
          item.metric_code === other.metric_code && item.date === other.date && item.org_code === other.org_code)))) continue;
        for (const source of businessEvidences(later.details)) {
          if (!successful(source) || source.execution_turn_id !== operationId ||
              source.inquiry_scope_role || source.result_reused || !Array.isArray(source.metric_descriptors)) continue;
          for (const metric of source.metric_descriptors) {
            if (!differences.includes(metric.code) || anchors.some(item => item.metric_code === metric.code)) continue;
            const link = formalComparison(metric);
            if (link?.role !== "difference" || branches.some(b => b.base === link.base && b.period === link.period)) continue;
            if (source.evidence_items?.some(f => f.type === "fact" && f.metric_code === metric.code &&
                f.date === anchor.date && f.org_code === anchor.org_code && f.value !== null && f.value !== undefined))
              branches.push({base:link.base, period:link.period});
          }
        }
      }
      return {org:anchor.org_code, date:anchor.date, bases:strings(scope.bases), differences, branches};
    }
  }
  return undefined;
}

/** 仅用于预算调度。实际重查了全部所选变化、每个基期均已取得分项时，才可
 * 为一般追因预留首答；没有声称分项能解释成因，分项选择和判断仍由模型负责。 */
export function hasAttributionObservations(messages: readonly AgentMessage[], operationId: string): boolean {
  const target = currentInquiryTarget(messages, operationId);
  if (!target?.required_metrics?.length || target.organizations.codes.length !== 1 ||
      target.required_metrics.some(goal => Object.keys(goal).some(key => key !== "metric_code")) ||
      currentInquiryAnswerIntent(messages, operationId).attributionGoal !== "cause" ||
      !inquiryTargetCoverage(messages, target).complete) return false;
  const scope = currentDrillScope(messages, operationId, [], target.ref);
  if (!scope?.branches.length || target.organizations.codes[0] !== scope.org ||
      target.time.date_selection !== "exact" || target.time.start !== scope.date || target.time.end !== scope.date ||
      target.time.dates?.length) return false;
  const main = new Set<string>();
  const observed = new Map<string, NonNullable<ReturnType<typeof formalComparison>>>();
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || message.toolName !== "metric_query" || message.isError) continue;
    const receipt = record(message.details);
    if (readInquiryTargetSnapshot(receipt.inquiry_target_snapshot)?.ref !== target.ref || receipt.inquiry_scope_role) continue;
    for (const anchor of records(receipt.inquiry_attribution_anchors))
      if (anchor.org_code === scope.org && anchor.date === scope.date && typeof anchor.metric_code === "string")
        main.add(anchor.metric_code);
    for (const source of businessEvidences(receipt)) {
      if (!successful(source) || source.execution_turn_id !== operationId || source.inquiry_scope_role ||
          source.result_reused || record(source).complete !== true || record(source).has_fact_conflicts ||
          !source.org_codes?.includes(scope.org) || !Array.isArray(source.metric_descriptors)) continue;
      const blocked = new Set(inquiryMetadataBlockers({...source}).map(item => item.metric_code));
      for (const metric of source.metric_descriptors) {
        const link = formalComparison(metric);
        if (link && !blocked.has(metric.code) && source.evidence_items?.some(item =>
            item.type === "fact" && item.role !== "base" && item.metric_code === metric.code &&
            item.org_code === scope.org && item.date === scope.date && item.value !== null && item.value !== undefined))
          observed.set(metric.code, link);
      }
    }
  }
  if (!main.size || target.required_metrics.some(item => !main.has(item.metric_code))) return false;
  // 可达集合按本轮合并，不能证明同基期中某一分项分别属于多个主项。
  // 分属不同主项时仍由模型决定何时停止，不以共享候选提前结束调查。
  if (new Set([...main].map(code => observed.get(code)?.base)).size !== 1) return false;
  return [...main].every(code => {
    const parent = observed.get(code);
    return parent && [...observed].some(([child, link]) =>
      !main.has(child) && scope.differences.includes(child) && link.role === "difference" &&
      link.base !== parent.base && link.period === parent.period &&
      scope.branches.some(branch => branch.base === link.base && branch.period === link.period));
  });
}

function currentDrillCatalogs(messages: readonly AgentMessage[], operationId: string) {
  return currentTurnMessages(messages).flatMap(message => {
    if (message.role !== "toolResult" || message.toolName !== "metric_search" || message.isError) return [];
    const receipt = record(message.details);
    return receipt.kind === "analysis_catalog" && receipt.status === "succeeded" &&
      receipt.execution_turn_id === operationId ? [receipt] : [];
  });
}

/** 名称和编码都由当前授权目录签发。已知短引用直接复用，未知短引用不能被解释为另一个指标。 */
async function resolveQueryTerms(request: AskMetricRequestContext, refs: string[], signal?: AbortSignal) {
  const bindings = catalogBindingState(request);
  const terms = [...new Set(refs.filter(ref => !Object.hasOwn(bindings, ref) && !Object.hasOwn(bindings, "code:" + ref)))];
  const resolved = new Map<string, string>();
  const unresolved: {term: string; candidates: Record<string, unknown>[]}[] = [];
  if (!terms.length || request.inquiryAdmission || !request.backend.analysisBindMetrics ||
      terms.some(term => /^k\d+$/.test(term) || term.length > 200 || !term.trim())) return {refs, unresolved, resolved};
  for (const group of chunks(terms, PLAN_METRIC_LIMIT)) {
    let batch;
    try {
      batch = await request.backend.analysisBindMetrics(group, {signal, resolveTerms: true});
    } catch (cause) {
      if (signal?.aborted || cause instanceof BackendApiError && [401, 403].includes(cause.status)) throw cause;
      return error("ANALYSIS_CATALOG_UNAVAILABLE", "目录解析未完成，未核实的指标没有执行。", {
        retryable: cause instanceof BackendApiError && cause.status >= 500,
      });
    }
    const matches = records(batch.term_matches);
    const items = records(batch.items).filter(item => item.match_type !== "semantic" &&
      typeof item.binding_ref === "string" && item.binding_ref.trim() && typeof item.name === "string");
    for (const term of group) {
      const options = matches.filter(row => row.term === term);
      const option = options.length === 1 ? options[0] : undefined;
      const code = option?.code;
      const exact = items.filter(item => item.code === code);
      if (typeof code === "string" && code && exact.length === 1 && !option?.candidates) {
        catalogBindingView(request, exact, undefined, "code");
        resolved.set(term, code);
      } else {
        const candidates = records(option?.candidates).slice(0, 5).map(({code, name, unit, value_basis}) =>
          ({code, name, unit, value_basis}));
        unresolved.push({term, candidates});
      }
    }
  }
  return {refs: refs.filter(ref => !terms.includes(ref) || resolved.has(ref)).map(ref => resolved.get(ref) ?? ref), unresolved, resolved};
}

function requireAllTerms(unresolved: {term: string}[]) {
  return error("ANALYSIS_BINDING_INVALID", "本次查询需要完整的指标集合，请按目录候选核对未绑定项。",
    {unresolved_metrics: unresolved}, ["metric_refs"], {validation_stage:"binding_resolution"});
}

/** 在接纳目标时补齐正式目录。仅从已经鉴权和解析过的声明取得必答范围。 */
async function prepareComparisonCatalog(
  target: InquiryTargetSnapshot, request: AskMetricRequestContext, signal?: AbortSignal,
) {
  const goals = target.required_metrics?.filter(goal => goal.comparisons?.length);
  if (!goals?.length) return;
  const codes = [...new Set(goals.map(goal => goal.metric_code))];
  const catalog = analysisCandidates(request);
  const needsCatalog = goals.some(goal => {
    const metric = catalog.find(item => item.code === goal.metric_code);
    if (!metric || metric.value_basis !== "当日数" && !formalComparison(metric)) return true;
    if (goal.comparison_basis === "period_values") return false;
    return goal.comparisons?.some(period => {
      const choices = publishedChoices(catalog, goal.metric_code, period, goal.comparison_role);
      return choices.length < (goal.comparison_role ? 1 : 2);
    });
  });
  if (needsCatalog && typeof request.backend.analysisBindMetrics === "function") {
    for (const group of chunks(codes, PLAN_METRIC_LIMIT)) {
      try {
        const bound = await request.backend.analysisBindMetrics(group, {includeComparisons:true, includeGrowthRates:true, signal});
        catalogBindingView(request, [bound.items, bound.comparison_items, bound.growth_rate_items], undefined, "code");
        const available = new Set(records(bound.items).map(item => item.code));
        const missing = group.filter(code => !available.has(code) ||
          Array.isArray(bound.missing_codes) && bound.missing_codes.includes(code));
        if (missing.length) return error("ANALYSIS_TARGET_METRIC_UNBOUND", "必答指标未能绑定，请核对正式编码后修正目标。",
          {metric_codes:missing}, ["target_change"]);
      } catch (cause) {
        if (signal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500) throw cause;
        return error("ANALYSIS_CATALOG_UNAVAILABLE", "正式口径服务暂不可用，未能核实所需的比较指标。");
      }
    }
  }
  for (const goal of goals) {
    const metric = analysisCandidates(request).find(item => item.code === goal.metric_code);
    if (isChangeMetric(metric) && goal.comparison_basis !== "period_values") {
      const link = metric && formalComparison(metric);
      return error("ANALYSIS_COMPARISON_BASIS_REQUIRED",
        "已选对象本身是正式变化指标。一次变化请声明基础编码和比较期；比较增量本身时明确 comparison_basis=period_values。",
        {metric_code:goal.metric_code, base_metric_code:link?.base, period:link?.period, comparison_role:link?.role},
        ["target_change","method","comparison_basis"]);
    }
  }
}

/** 正式比较指标本身就是两期比较结果，按本轮的期间选择取数，无须再次计算差额。 */
function selectReportedComparisons(input: QueryInput, request: AskMetricRequestContext, messages: AgentMessage[]) {
  const catalog = analysisCandidates(request);
  const entries = input.metric_refs.map(ref => {
    const metric = catalog.find(item => item.binding_ref === ref || item.code === ref);
    const period = publishedBasis(metric?.value_basis)?.period;
    return {ref, metric, period};
  });
  const available = new Set(entries.flatMap(({period}) => period ? [period] : []));
  if (!available.size) return input;
  if (!input.comparisons) {
    const families = new Set(entries.map(({metric}) => metric?.source_metric_code && metric.base_name
      ? JSON.stringify([metric.source_metric_code, metric.base_name]) : undefined));
    if (available.size > 1 && families.size === 1 && !families.has(undefined)) {
      // 已逐项声明所取的正式变化时，期间已包含在指标身份中。不得诱导对变化值再次比较。
      const required = input.target_change?.required_metrics;
      if (required?.length && entries.every(({metric, period}) =>
          metric && period && required.some(goal => goal.metric_code === metric.code && !goal.comparisons?.length)))
        return input;
      // 同轮同一主项的比较任务已指明全部期间。只复用本次签发的正式指标，不从上轮猜选。
      if (!input.target_change && !input.independent && currentTurnMessages(messages).some(message => {
        if (message.role !== "toolResult" || message.toolName !== "metric_query" || message.isError) return false;
        const receipt = record(message.details);
        if (readInquiryTargetSnapshot(receipt.inquiry_target_snapshot)?.operationId !== request.operationId ||
            !receipt.inquiry_attribution_request) return false;
        const codes = new Set(records(receipt.inquiry_attribution_anchors).map(a => a.metric_code));
        return [...available].every(period => entries.some(e => e.period === period && codes.has(e.metric?.code)));
      })) return input;
      return error("INQUIRY_COMPARISON_PERIODS_REQUIRED", "请在comparisons中声明本轮要回答的比较期间。metric_refs可包含目录候选，系统只取选定期间。", undefined, ["comparisons"]);
    }
    return input;
  }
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
    record_dates_only: Type.Optional(Type.Boolean({
      description: "用户本轮仅问记录覆盖、有无记录或哪些日子有记录时，在首次日期查询中明确填 true，选齐本轮所问指标。只查历史覆盖用 time:null、selection:latest，区间在 start/end。用户还问数值、分析、排名或用日期辅助核对缺数时填 false。",
    })),
    target_change: queryParameters.properties.target_change,
    target_ref: queryParameters.properties.target_ref,
    independent: queryParameters.properties.independent,
    metric_refs: {...queryParameters.properties.metric_refs, minItems: 1},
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
    focus: Type.Optional(Type.Object({
      org_code: Type.String({ minLength: 1, maxLength: 200 }),
      metric_codes: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 4, uniqueItems: true }),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false, description: "仅用于本轮主题投影省略的事实，指定一家机构和至多4个指标，按50行分页回读已有来源，不重新查询。" })),
  },
  { additionalProperties: false },
);
export interface InquiryEvidence extends AnalysisEvidence {
  inquiry_filter_output?: "count";
  conversation_id: string;
  query_key?: string;
  inquiry_admission_snapshot?: InquiryTargetSnapshot;
  binding_scope?: string;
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
  return items.map(({ ref, metric_name, org_name, date, period, direction, comparison_role, investigation_refs }) =>
    ({ ref, metric_name, org_name, date, period, direction, comparison_role:comparison_role ?? "difference",
      ...(investigation_refs ? {investigation_refs} : {}) }));
}

/** 单个时点能确定换算，不代表模型有权改写原文中多个时点的关系。 */
function changedDateList(question: string, expression: string): boolean {
  // 沿用 parse_discrete_dates 的并列分隔符。只核对能逐项定位的原文，不限制等价的日历换算。
  const normalizeList = (value: string) => normalizeInputEvidence(value).replace(/[、,和及与]/gu, "、");
  const source = normalizeList(question);
  const list = normalizeList(expression);
  const parts = list.split("、");
  return parts.length > 1 && parts.every(part => part && source.includes(part)) && !source.includes(list);
}

function dateResolutionMessage(resolution: FieldResolution): string {
  switch (resolution.metadata?.reason) {
    case "unsupported_expression":
      return "本次日期表达未能解析。只摘录原问题中的时间条件，保留全部日期、范围及先后关系；比较方式、机构和筛选门槛分别放入业务参数。原文要求最近一期时，只摘录表示最近的时间表达。各自最新用latest，要求各项同日有值用latest_common；有界期间须保留上下界，必要时附日历换算，不能改查全局最新。时点互相矛盾或超出周期时停止尝试换算，用clarification、missing=[\"period\"]和period_choices或period_limit请用户确认，不传answer。";
    case "invalid_calendar":
      return "日期的日历值不合法，请核对并修正原日期；日期换算不能替代非法日历，不能改查latest。";
    case "incomplete_range":
      return "日期区间缺少边界，请从已有上下文补齐原期间，仍不明确时澄清缺失边界；不能用单个日期或latest代替原区间。";
    default:
      return "取数日期未确定，请按返回原因修正期间原表达或日历换算，不能改成默认最新。";
  }
}
/** 外部服务提供事实和日期。本轮目标及其来源关联只能由宿主绑定，回读时按原生回执恢复。 */
function withoutTargetContext<T extends object>(result: T) {
  const copy = {...result};
  for (const key of ["inquiry_target", "inquiry_target_snapshot", "inquiry_target_candidate",
    "inquiry_admission_snapshot", "inquiry_reuse_target_ref", "inquiry_scope_role", "inquiry_date",
    "inquiry_scope", "record_dates_only", "inquiry_filter_output", "inquiry_attribution_request", "inquiry_attribution_goal", "inquiry_chart_preference"])
    Reflect.deleteProperty(copy, key);
  return copy;
}

function successful(value: unknown): value is InquiryEvidence {
  return (
    !!value &&
    typeof value === "object" &&
    (value as AnalysisEvidence).kind === "analysis_evidence" &&
    (value as AnalysisEvidence).status === "succeeded"
  );
}
function laneEvidence(request: AskMetricRequestContext, messages: AgentMessage[]): InquiryEvidence[] {
  const receipts = messages.flatMap((message) =>
    message.role === "toolResult" && !message.isError
      ? [message.details as unknown, ...businessEvidences(message.details)]
      : [],
  );
  // k 引用只从当前分支真实工具回执恢复，不接受模型提交的历史或绑定表。
  restoreTurnDiscovery(request, messages);
  return receipts
    .filter(successful)
    .filter((item, index, all) => all.findIndex((other) => other === item) === index);
}
/** 续问只认父目标实际执行的指标，旧候选页和独立补查均不能为新一轮签发目录。 */
function bindInheritedMeasures(
  request: AskMetricRequestContext, receipts: InquiryEvidence[], input: QueryInput, parent: InquiryTargetSnapshot,
) {
  const bindings = catalogBindingState(request);
  const selected = new Set([...input.metric_refs, ...(input.rank_by ? [input.rank_by] : []),
    ...(input.criteria ?? []).map(item => item.metric_ref)]
    .filter(key => !bindings[key] && !bindings["code:" + key]));
  if (!selected.size) return input;
  const byKey = new Map<string, Map<string, AnalysisEvidence["metric_descriptors"][number]>>();
  for (const source of receipts) {
    const origin = inquirySourceContext(source);
    if (origin.inquiry_target_snapshot?.ref !== parent.ref || origin.inquiry_scope_role ||
        source.result_reused || source.execution_turn_id !== parent.operationId) continue;
    const previous = receiptBindings(source);
    const executed = new Set(source.plan?.steps?.flatMap(step => step.metric_refs));
    for (const key of selected) {
      const binding = previous.get(/^k\d+$/u.test(key) ? key : "code:" + key);
      if (!binding || !executed.has(binding.signed)) continue;
      const matches = source.metric_descriptors.filter(m =>
        m.binding_ref === binding.signed && m.code === binding.item.code);
      const metric = matches[0];
      if (!metric || matches.length !== 1) continue;
      const candidates = byKey.get(key) ?? new Map<string, typeof metric>();
      candidates.set(metric.binding_ref, metric);
      byKey.set(key, candidates);
    }
  }
  const resolved = new Map<string, string>();
  for (const [key, candidates] of byKey) {
    const metric = candidates.values().next().value;
    if (candidates.size !== 1 || !metric) continue;
    // 仅以正式编码交给当前执行器重新核验，不能为旧字段分配本轮 k。
    if (!bindings["code:" + metric.code]) catalogBindingView(request, metric, undefined, "code");
    resolved.set(key, metric.code);
  }
  const resolve = (key: string) => resolved.get(key) ?? key;
  return {...input, metric_refs:input.metric_refs.map(resolve),
    ...(input.rank_by ? {rank_by:resolve(input.rank_by)} : {}),
    ...(input.criteria ? {criteria:input.criteria.map(c => ({...c,metric_ref:resolve(c.metric_ref)}))} : {})};
}

function bindingSnapshot(request: AskMetricRequestContext) {
  return { binding_map: catalogBindingState(request), candidate_map: analysisCandidates(request) };
}

/** 失败仍保留正式目录身份，便于核对部分纠正；不把它转为成功取数证据。 */
function preserveFailureBindings(
  result: AgentToolResult<unknown>,
  request: AskMetricRequestContext,
) {
  return "isError" in result && result.isError === true
    ? { ...result, details: { ...record(result.details), ...bindingSnapshot(request) } }
    : result;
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

function completedEmptyPages(receipt: CatalogReceipt | undefined, operationId: string): CatalogSearchPage[] {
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

/** 只阻止重复提交已完整查空的同一页，不剥夺继续检索新对象的选择。 */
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
const rankingLimit = (input: QueryInput, orgs: ResolvedOrganizations) =>
  input.top_n ?? Math.min(orgs.codes.length, 100);
const STEP_METRIC_LIMIT = 12;
const PLAN_REQUIREMENT_LIMIT = 8;
function chunks<T>(values: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );
}
function queryIdentity(
  request: AskMetricRequestContext,
  refs: string[],
  orgs: ResolvedOrganizations,
  date: QueryDate,
  input: QueryInput,
  independentFilterSteps?: AnalysisPlan["steps"],
) {
  // 目的说明不改变查询；集合排序后生成稳定键，后端仍校验真实请求与幂等键的一致性。
  return createHash("sha256")
    .update(
      JSON.stringify({
        actor: request.actor.id,
        session: request.sessionId,
        operation: request.operationId,
        ...(input.target_ref ? { target: input.target_ref } : {}),
        metrics: [...refs].sort(),
        orgs: [...orgs.codes].sort(),
        ...(orgs.unresolved_names?.length ? { unresolved_orgs: [...orgs.unresolved_names].sort() } : {}),
        scope: orgs.scope ?? null,
        fingerprint: orgs.scope_fingerprint ?? null,
        date,
        method: input.method,
        trend_window: input.trend_window,
        comparisons: [...(input.comparisons ?? [])].sort(),
        ...(input.method === "filter" ? { criteria: input.criteria } : {}),
        ...(input.rank_by ? {rank_by: input.rank_by, rank_limit: input.top_n, rank_position: input.position ?? "top"} : {}),
        ...(independentFilterSteps ? {filter_groups: independentFilterSteps.map(step => step.criteria)} : {}),
        position: input.method === "ranking" ? (input.position ?? "top") : null,
        top_n: input.method === "ranking" ? rankingLimit(input, orgs) : null,
        relation_id: input.relation_id ?? null,
      }),
    )
    .digest("hex");
}

function reusableMetadataBlockers(
  sources: EvidenceReference[], request: AskMetricRequestContext, refs: string[],
  orgs: ResolvedOrganizations, date: QueryDate, input: QueryInput,
): {sources: EvidenceReference[]; refs: string[]; blockers: Map<string, InquiryMetadataBlocker[]>} {
  const reusedSources: EvidenceReference[] = [], reusedRefs = new Set<string>();
  const blockers = new Map<string, InquiryMetadataBlocker[]>();
  // 联合筛选与共同日期均依赖完整指标集合。
  if (input.method === "filter" || date.date_selection === "latest_common") return {sources: [], refs: [], blockers};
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

/** 执行完成包含正常缺数。旧回执若连完整性标记也没有，仅允许按原批次复用。 */
function observationCompleted(evidence: InquiryEvidence, exactBatch: boolean) {
  const {status} = queryResultStatus(evidence);
  if (status !== "unknown") return status === "completed";
  return evidence.complete === true || (exactBatch && evidence.complete === undefined);
}

function reusableObservations(
  sources: EvidenceReference[], request: AskMetricRequestContext, refs: string[],
  orgs: ResolvedOrganizations, date: QueryDate, input: QueryInput,
) {
  const covered = new Set<string>();
  const reusedSources: EvidenceReference[] = [];
  if (input.method === "observe") {
    for (const source of sources) {
      const evidence = source.evidence as InquiryEvidence;
      const steps = evidence.plan?.steps;
      if (evidence.execution_turn_id !== request.operationId || !Array.isArray(steps) || !steps.length ||
          steps.some(step => record(step).method !== "observe")) continue;
      if (!observationCompleted(evidence, false)) continue;
      const sourceRefs = [...new Set(steps.flatMap(step => strings(record(step).metric_refs)))];
      const matching = refs.filter(ref => sourceRefs.includes(ref) && !covered.has(ref));
      if (!matching.length) continue;
      // 只放宽独立观测的指标集合，仍核对原始绑定、用户、权限范围、目标、期间与查询方法。
      const key = queryIdentity(request, sourceRefs, orgs, date, input);
      if (key !== evidence.query_key && key !== evidence.resolved_query_key) continue;
      reusedSources.push(source);
      matching.forEach(ref => covered.add(ref));
      if (covered.size === refs.length) break;
    }
  }
  return {sources: reusedSources, refs: covered};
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
    if (evidence.execution_turn_id !== request.operationId || topic.completed !== true || queryExecutionProgress(evidence, []).incomplete ||
      !orgs.codes.every(code => evidence.inquiry_scope?.codes.includes(code))) continue;
    const sameDate = JSON.stringify(evidence.inquiry_date) === JSON.stringify(date) ||
      date.date_selection === "latest_snapshot" && topic.requested_date === "latest" &&
      typeof topic.selected_date === "string" && evidence.inquiry_date?.start === topic.selected_date && evidence.inquiry_date.end === topic.selected_date;
    if (!sameDate) continue;
    const completed = new Set(strings(topic.completed_metric_codes));
    const sourceRefs = new Set((evidence.plan?.steps ?? []).flatMap(step => strings(record(step).metric_refs)));
    const covered = refs.filter(ref => !reusedRefs.has(ref) && sourceRefs.has(ref) && candidates.some(item => bindings[item.binding_ref] === ref && completed.has(item.code)));
    if (covered.length) { reusedSources.push(source); covered.forEach(ref => reusedRefs.add(ref)); }
  }
  return reusedSources.length ? { sources: reusedSources, refs: [...reusedRefs] } : undefined;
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

async function queryOrganizations(
  input: Pick<QueryInput, "scope" | "org_names"> & { excludeCodes?: string[] },
  request: AskMetricRequestContext,
  signal?: AbortSignal,
  accepted?: ResolvedOrganizations,
): Promise<ResolvedOrganizations | ReturnType<typeof error>> {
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
    if (
      !scope &&
      JSON.stringify([...value.codes].sort()) !== JSON.stringify([...accepted.codes].sort())
    )
      return error(
        "INQUIRY_TARGET_SCOPE_CHANGED",
        "机构解析结果与已确认目标不同，请重新确认机构，不能静默替换。",
      );
    return value;
  }
  // 模型负责结合问题和可信上下文选对象；执行层只解析显式选择，不从查询顺序猜业务焦点。
  if (
    (input.scope !== "named" && input.scope !== "all_banks") ||
    (input.scope === "named" && !input.org_names?.length) ||
    (input.scope === "all_banks" && input.org_names?.length)
  )
    return error(
      "ANALYSIS_SCOPE_INVALID",
      "请用named和org_names明确提交本次机构名称或编码，或用all_banks查询有权农商行集合。账号和历史机构已在参考资料中提供，请结合本轮问题选择，无需用户重复说明已有条件。",
    );
  const resolved =
    input.scope === "named"
      ? await request.backend.resolveBusinessField("organization", input.org_names!, { signal })
      : await request.backend.resolveOrganizationScope(
          {
            kind: "authorized_cohort",
            cohort: "rural_commercial_banks",
            ...(input.excludeCodes?.length ? {exclude_codes: input.excludeCodes} : {}),
            sourceText: request.originalMessage,
          },
          { signal },
        );
  const value = resolved.value as ResolvedOrganizations | undefined;
  if (input.scope === "named" && resolved.status !== "resolved") {
    const partial = record(resolved.metadata?.partialMembers);
    const codes = strings(partial.codes);
    const names = strings(partial.names);
    const unresolved = records(resolved.metadata?.issues)
      .map(issue => issue.rawValue)
      .filter((name): name is string => typeof name === "string" && input.org_names!.includes(name));
    if (codes.length && codes.length === names.length && unresolved.length)
      return { codes, names, unresolved_names: [...new Set(unresolved)] };
  }
  return resolved.status === "resolved" && value?.codes?.length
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
  snapshot?: InquiryTargetSnapshot,
) {
  const goals = snapshot?.required_metrics?.filter(goal => goal.comparisons?.length) ?? [];
  const published = goals.filter(goal => goal.comparison_basis !== "period_values");
  const related = new Set<string>();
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
  // 每批只按正式编码绑定一次。旧客户端缺少批量接口时沿用有界并发查询。
  if (typeof request.backend.analysisBindMetrics === "function") {
    for (const group of chunks(codes, PLAN_METRIC_LIMIT)) {
      try {
        const bound = await request.backend.analysisBindMetrics(group, {
          signal, ...(published.length ? {includeComparisons: true, includeGrowthRates: true} : {}),
        });
        if (published.length) {
          const links = [...records(bound.comparison_items), ...records(bound.growth_rate_items)]
            .filter(item => item.match_type !== "semantic" && typeof item.binding_ref === "string" &&
              item.binding_ref.trim() && typeof item.code === "string" && !codes.includes(item.code));
          for (const link of links) related.add(String(link.binding_ref));
          catalogBindingView(request, links, undefined, "code");
        }
        const items = records(bound.items);
        for (const code of group) {
          const exact = items.filter(item => item.code === code && item.match_type !== "semantic" &&
            typeof item.binding_ref === "string" && item.binding_ref.trim());
          matches.push(exact.length === 1 && !strings(bound.missing_codes).includes(code) ? exact[0] : undefined);
        }
      } catch (cause) {
        if (signal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500) throw cause;
        for (const code of group) {
          serviceErrors.set(code, cause);
          matches.push(undefined);
        }
      }
    }
  } else for (const group of chunks(codes, 8))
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
      undefined,
      { target_ref: target.targetRef },
    );
  // 确认卡的主项由宿主选定，原生回执的 plan 会向模型展示它们的短引用。
  catalogBindingView(request, { items: matches.filter((item) => item !== undefined) });
  // 只使用此次重新绑定的主项和关联项，不能用先前目录页补足当前缺失的口径。
  const bindings = catalogBindingState(request);
  const resolved = new Map(matches.flatMap(item => item ? [[item.code, item.binding_ref] as const] : []));
  const candidates = analysisCandidates(request).filter(item => {
    const signed = bindings[item.binding_ref];
    return !!signed && (resolved.get(item.code) === signed || related.has(signed));
  });
  const refs = new Set(candidates.filter(item => resolved.has(item.code)).map(item => item.binding_ref));
  if (refs.size !== resolved.size)
    return error("INQUIRY_TARGET_METRIC_UNAVAILABLE", "已确认指标缺少完整的当前目录描述，请核对目录状态。",
      {target_ref: target.targetRef});
  const missingComparisons: string[] = [];
  for (const goal of published) {
    if (missingCodes.includes(goal.metric_code)) continue;
    const metric = candidates.find(item => item.code === goal.metric_code);
    if (isChangeMetric(metric))
      return error("ANALYSIS_COMPARISON_BASIS_REQUIRED",
        "确认指标本身是正式变化值。再次比较请在 required_metrics 指定 period_values。",
        {metric_code: goal.metric_code}, ["target_change"]);
    for (const period of goal.comparisons ?? []) {
      const options = publishedChoices(candidates, goal.metric_code, period, goal.comparison_role);
      const [only] = options;
      if (!only || options.length !== 1) {
        // 目录缺项不能撤销比较义务，也不能阻止已绑定原值的独立交付。
        const label = {mom: "环比", yoy: "同比", ytd: "较年初"}[period];
        missingComparisons.push(goal.metric_code + " 的正式" + label +
          (goal.comparison_role === "rate" ? "变化率" : "变化额"));
        continue;
      }
      refs.add(only.binding_ref);
    }
  }
  const metricLabel = (code: string) => {
    const name = target.metrics!.names[target.metrics!.codes.indexOf(code)];
    return name && name !== code ? `${name}（${code}）` : code;
  };
  const catalogServiceCodes = missingCodes.filter(code => serviceErrors.has(code));
  return {
    refs: [...refs],
    missingCodes,
    missingLabels: [...missingCodes.filter(code => !serviceErrors.has(code)).map(metricLabel), ...missingComparisons],
    catalogServiceCodes,
    catalogServiceLabels: catalogServiceCodes.map(metricLabel),
    serviceError,
  };
}
// 已查询事实可复用，导航入口只有本次签发或重读过的才重新展示。
function evidenceView(source: EvidenceReference, current: boolean, drillParents?: ReadonlySet<string>) {
  return inquiryEvidenceView({...source.evidence, ...(!current ? {followup_metrics: []} : {})}, source.ref, drillParents);
}
function reused(source: EvidenceReference, primary = false, requestedMetricCodes?: string[],
  metadataBlockers?: InquiryMetadataBlocker[], refreshed?: InquiryEvidence, drillParents?: ReadonlySet<string>) {
  const topicCompleted = record(record(source.evidence).topic_execution).completed === true;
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
                ...evidenceView(refreshed ? {...source, evidence: refreshed} : source, !!refreshed, drillParents),
                ...reuse,
              },
        ),
      },
    ],
    details: {
      ...reuse,
      ...(requestedMetricCodes && !metadataBlockers?.length ? {
        binding_scope: (source.evidence as InquiryEvidence).binding_scope,
        execution_turn_id: (source.evidence as InquiryEvidence).execution_turn_id,
        ...(!primary ? {inquiry_scope_role: "reference"} : {}),
      } : {}),
      ...(primary
        ? { inquiry_primary_run_refs: [(source.evidence as AnalysisEvidence).run_ref] }
        : {}),
    },
  };
}

// 筛选和排名必须核对整个样本的统计期。离散日期不能按首尾间的连续区间放宽。
function withinTargetPeriod(target: QueryDate, selected: QueryDate): boolean {
  if (!target.start || !target.end) return true;
  if (!selected.start || !selected.end || selected.start < target.start || selected.end > target.end) return false;
  if (!target.dates?.length) return true;
  const days = selected.dates?.length ? selected.dates : selected.start === selected.end ? [selected.start] : [];
  const allowed = new Set(target.dates);
  return days.length > 0 && days.every(day => allowed.has(day));
}

/** 声明与结果同回执提交；失败和缺数不撤回用户本轮已经改变的查询条件。 */
async function executeWithInquiryTarget(
  input: Pick<
    QueryInput,
    "target_change" | "target_ref" | "independent" | "metric_refs" | "date" | "date_calendar" | "scope" | "org_names" | "trend_window" | "comparisons"
  > & { method?: QueryInput["method"] },
  request: AskMetricRequestContext,
  signal: AbortSignal | undefined,
  messages: AgentMessage[],
  execute: (
    conditions?: Pick<InquiryTargetSnapshot, "organizations" | "time" | "parentRef" | "topic" | "trend_window"> & {
      targetOrganizations: ResolvedOrganizations;
      targetTime: QueryDate;
    },
    timeAlternative?: TimeAlternative,
    admitted?: InquiryAcceptedTarget,
    declaration?: InquiryTargetSnapshot,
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
  if (request.inquiryAdmission?.targets.length) {
    if (input.independent && input.target_change)
      return error("INQUIRY_INDEPENDENT_TARGET", "独立补查不能改写已确认条件。", undefined, ["target_change"]);
    if (input.independent) return execute();
    const target = acceptedQueryTarget(request, input, [], input.method ? "query" : "availability");
    if (!target || "isError" in target) return target ?? execute();
    let declaration: InquiryTargetSnapshot | undefined;
    let result: AgentToolResult<unknown>;
    try {
      const requested = input.target_change?.attribution_request;
      if (requested && request.inquiryAdmission.targets.length !== 1)
        throw new InquiryTargetError("INQUIRY_TARGET_INVALID", "多个已确认问题不能共用一份归因声明，请明确要解释的单个目标。");
      const previous = currentInquiryAnswerIntent(messages, request.operationId, request.inquiryAdmission);
      if (requested && previous.attributionGoal && previous.attributionGoal !==
          (typeof requested === "object" ? requested.goal : "cause"))
        throw new InquiryTargetError("INQUIRY_TARGET_INVALID", "不能改写已确认的解释要求。后续同目标取数请省略归因声明。");
      declaration = admittedInquirySnapshot(target, request, messages, input.target_change);
      result = await execute(undefined, undefined, target, declaration);
    } catch (cause) {
      if (cause instanceof InquiryTargetError)
        return error(cause.code, cause.message, {target_ref: target.targetRef}, ["target_change", "target_ref"],
          {target_ref: target.targetRef, validation_stage: cause.validationStage ?? "target_required_metrics"});
      if (!declaration || signal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500) throw cause;
      result = error(cause.code ?? "INQUIRY_QUERY_FAILED", "查询暂未完成，已保留目标与比较要求。",
        {retryable: true, http_status: cause.status});
    }
    const details = record(result.details);
    if (!declaration || details.status === "error" && Array.isArray(details.correction_fields)) return result;
    const intent = input.target_change?.attribution_request;
    const attribution = inquiryAttributionSource(intent, target.sourceQuestion);
    return {...result, details: {...details, inquiry_admission_snapshot: declaration,
      ...(input.target_change?.chart_preference ? {inquiry_chart_preference: input.target_change.chart_preference} : {}),
      ...(attribution ? {
        inquiry_attribution_request: attribution,
        inquiry_attribution_goal: typeof intent === "object" ? intent.goal : "cause",
      } : {}),
    }};
  }
  if (!request.inquiryTargetContext || request.inquiryAdmission) return execute();
  const confirmed = currentInquiryTarget(messages, request.operationId);
  // 未执行的候选目标只供原地纠参。显式重新声明时必须允许更换对象。
  const current = confirmed ?? (!input.independent && !input.target_change
    ? currentInquiryTarget(messages, request.operationId, true) : undefined);
  if (input.independent) {
    if (input.target_change)
      return error("INQUIRY_TARGET_INVALID", "独立补查不能改变当前业务目标。");
    if (!current)
      return error("INQUIRY_TARGET_REQUIRED", "请先声明并查询本轮业务目标，再进行独立补查。");
    if (!inquiryTargetCoverage(messages, current).complete)
      return error(
        "INQUIRY_TARGET_INCOMPLETE",
        "本轮目标尚未完成取数；日期覆盖查询不能代替核心查询，正常缺数回执也须先取得。",
      );
    return execute();
  }
  let target: InquiryTargetSnapshot;
  let timeAlternative: TimeAlternative | undefined;
  let targetDateResolution: (FieldResolution & {expression: string}) | undefined;
  const resolveTime = async (
    value: string,
    calendar?: DateModelValue,
    verifyNewTargetExpression = false,
  ): Promise<QueryDate> => {
    const resolution = await request.backend.resolveBusinessField(
      "date",
      [value],
      { signal },
      undefined,
      {
        business_date: businessDate(),
        source_question: request.originalMessage || value,
      },
      ...(calendar ? [calendar] : []),
    );
    const date = resolution.status === "resolved" ? dateValue(resolution.value) : undefined;
    if (!date)
      throw new InquiryTargetError(
        "ANALYSIS_DATE_UNRESOLVED",
        input.method === "trend" && resolution.metadata?.reason === "unsupported_expression"
          ? "若以最近有效日为截止，使用time:null、selection:latest，并在metric_query顶层用trend_window：从当年1月起填year_to_date，固定回看时长才填月数。若指定日历区间则保留原表达，在time.calendar内换算。"
          : dateResolutionMessage(resolution),
        undefined,
        { ...resolution, expression: value },
      );
    targetDateResolution = {...resolution, expression: value};
    if (verifyNewTargetExpression && (date.dates?.length ?? 0) > 1 &&
        !hasInputEvidence(request.originalMessage, value) &&
        (resolution.metadata?.resolution_source === "model" || changedDateList(request.originalMessage, value))) {
      throw new InquiryTargetError(
        "ANALYSIS_DATE_UNRESOLVED",
        "多时点换算的期间表述与用户原文不一致。请保留连接这些时点的原话；仅在用户明确并列查询时提交多个日期，若同一时点有不同解释，调用clarification，missing填period，period_choices分别给出两段时间原文，不要改写为并列查询。",
        undefined,
        { status: "needs_confirmation", expression: value, metadata: { reason: "period_expression_not_grounded" } },
      );
    }
    timeAlternative = resolvedTimeAlternative(resolution, date);
    return date;
  };
  const change = input.target_change ?? (current ? { mode: "continue" as const, base_ref: current.ref } : undefined);
  const base = change?.base_ref === current?.ref ? current : request.inquiryTargetContext.baseline;
  const crossTurnLatest = !current && !request.timeOverride && request.inquiryTargetContext.time_contract === 3 &&
    change && change.mode !== "new" && base && change.base_ref === base.ref && isLatestSelection(base.time.date_selection);
  try {
    if (!change)
      throw new InquiryTargetError(
        "INQUIRY_TARGET_REQUIRED",
        "本轮首次查询请通过target_change声明新目标、仅改变的字段或沿用目标；不要把历史来源清单当作当前目标。",
      );
    const previous = !current && change.mode !== "new" && base && change.base_ref === base.ref
      ? previousFilter(request) : undefined;
    const filter = previous?.status === "published" && previous.targetRef === base?.ref ? previous : undefined;
    // 取值和日期覆盖共用范围协议。仅重新筛选或明确另选机构才能不沿用上轮名单。
    const needsFilterScope = change.organizations?.mode !== "replace" && input.method !== "filter";
    if (previous?.status === "unresolved" && needsFilterScope)
      throw new InquiryTargetError("INQUIRY_TARGET_INVALID",
        "上轮没有唯一且可核实的筛选名单。请先核实原条件或澄清，本次若明确另选机构，请用 update 指定范围。",
        "target_filter_scope");
    if (filter && needsFilterScope && !change.filter_scope)
      throw new InquiryTargetError("INQUIRY_TARGET_INVALID",
        "上次筛选的参筛范围与命中名单是两个范围。请按所问对象填写 target_change.filter_scope，命中名单用 matched，全部参筛用 searched。无法判断时先澄清。",
        "target_filter_scope");
    if (change.filter_scope && (input.scope || input.org_names?.length ||
        (change.filter_scope === "matched" && input.method === "ranking" && filter?.codes.length === 1)))
      throw new InquiryTargetError("INQUIRY_TARGET_INVALID",
        "筛选范围不能同时指定另一组机构。仅命中一家时无法在名单内比较名次，改为查该机构原值。", "target_filter_scope");
    // 用户选择的是已发布的命中集合。空集没有可排名的成员，不能改查全体或用未命中者补位。
    // 只在复核了原任务、范围且本轮没有其他取证目标时，直接交付这一确定的边界。
    if (filter && !filter.codes.length && base && change.filter_scope === "matched" &&
        change.mode === "continue" && Object.keys(change).every(key =>
          ["mode","base_ref","filter_scope","chart_preference"].includes(key)) &&
        input.method === "ranking" && !input.date && !request.timeOverride &&
        !currentTurnMessages(messages).some(message => message.role === "toolResult" &&
          businessEvidences(message.details).some(source => source.kind === "analysis_evidence"))) {
      const history = request.replyHistorySources;
      const tasks = history?.tasks.filter(task => filter.tasks.includes(task.task_id)) ?? [];
      if (tasks.length === filter.tasks.length && history && filter.callId) {
        signal?.throwIfAborted();
        const missing = filter.missing ? "另有" + filter.missing + "家数据不全，不能据此判断是否符合。" : "";
        const answer = filter.day + " 的筛选中，可核实的机构没有一家符合条件，因此没有可供排名的机构。" + missing;
        return {content:[{type:"text", text:answer}],terminate:true,details:{
          kind:"runtime_delivery",version:1,status:"delivered",outcome:"result",operation_id:request.operationId,
          public_answer:answer,source_call_ids:[filter.callId],history_sources:{
            tasks,organizationScopes:[base.organizations.codes],
          },
        }};
      }
    }
    // 排名既可回答新问题，也可作为原问题的参照。不得按执行方法擅自增删上轮必答项。
    let rankingNotice = "";
    if (!current && input.method === "ranking" && change.mode !== "new" && base &&
        change.base_ref === base.ref && (!change.topic || change.topic === base.topic) &&
        !change.required_metrics && !change.filter_scope && !change.attribution_request &&
        base.required_metrics?.length) {
      const bindings = catalogBindingState(request);
      const selected = new Set(input.metric_refs.map(ref => bindings[ref] ?? bindings["code:" + ref]));
      const goals = base.required_metrics;
      // 完整重用同一组原值名次可直接继续。混合要求、变化排名或只重选一部分指标均需明确目的。
      const unchanged = !input.comparisons && !selected.has(undefined) && goals.length === selected.size &&
        goals.every(goal => goal.ranking && !goal.comparisons && !goal.relation &&
          selected.delete(bindings["code:" + goal.metric_code]));
      if (!unchanged)
        rankingNotice = "本次排名与上轮必答项不完全一致。请用 update 在 required_metrics 重列本轮要求。问名次的指标标 ranking=true，只保留仍要求的基期。只用排名辅助分析时，显式重列原要求即可。";
    }
    // 仅补全未改动的期间。显式最新、不同日期、无法核实的历史都不得套用上次观测日。
    let inheritedTarget = base;
    if (crossTurnLatest && base && change.time === undefined && !change.date && !change.selection && !change.organization_alignment) {
      const day = (change.filter_scope ? filter?.day : undefined) ?? previousObservation(request, base.ref)?.day;
      if (!day || input.date !== undefined && input.date !== day) throw new InquiryTargetError("INQUIRY_TARGET_INVALID",
        "上轮按最新策略查询，本轮请用target_change.mode=update声明期间：指上次那一期时，time.expression填历史来源中与所问对象对应的实际统计日；有多个候选且指向不明时先澄清。沿用取最新的规则则在target_change.selection中填latest或latest_common。" + rankingNotice,
        "target_followup_time");
      inheritedTarget = {...base, time:{date_selection:"exact", start:day, end:day,
        ...(base.time.organization_alignment ? {organization_alignment:base.time.organization_alignment} : {})},
        time_request:{expression:day}};
    }
    if (rankingNotice) throw new InquiryTargetError("INQUIRY_TARGET_INVALID", rankingNotice, "target_required_metrics");
    target = await resolveInquiryTarget(change, {
      ...(inheritedTarget ? { baseline: inheritedTarget } : {}),
      ...(filter ? {previousFilter:filter} : {}),
      operationId: request.operationId,
      sourceQuestion: request.originalMessage || current?.sourceQuestion || "",
      ...(request.inquiryTargetContext.time_contract ? { timeContract: request.inquiryTargetContext.time_contract } : {}),
      resolveOrganizations: async (scope, names, excludeCodes) => {
        const resolved = await queryOrganizations(
          { scope, ...(names ? { org_names: names } : {}), ...(excludeCodes ? {excludeCodes} : {}) },
          request,
          signal,
        );
        if ("isError" in resolved)
          throw new InquiryTargetError(
            resolved.details.code,
            "目标机构未能唯一解析或当前不可访问，请核对目录候选。",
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
    // 只在沿用最新策略时保留相对窗口；明确日历、独立补查和非趋势取值不套用窗口。
    if (!request.timeOverride && target.time.date_selection === "latest_snapshot") {
      const inherited = change.mode !== "new" && !change.date && (change.time === null || change.time === undefined)
        ? base?.trend_window : undefined;
      const window = input.method === "trend" ? input.trend_window ?? inherited
        : current?.trend_window ?? (input.method === undefined ? inherited : undefined);
      if (window !== undefined) target.trend_window = window;
    }
    if (current) {
      const identity = (value: InquiryTargetSnapshot) =>
        JSON.stringify({
          topic: value.topic,
          orgs: [...value.organizations.codes].sort(),
          scope: value.organizations.scope,
          time: value.time,
          required_metrics: value.required_metrics,
        });
      if (identity(current) !== identity(target))
        throw new InquiryTargetError(
          "INQUIRY_TARGET_CHANGED",
          "本轮主目标已声明；局部取数用scope/org_names/date，目标之外的参考机构用independent，不通过查询顺序改写主目标。",
        );
      // 同一轮内的补查沿用首次声明的跨轮来源，不将本轮目标记录成自己的父目标。
      if (current.parentRef) target.parentRef = current.parentRef;
      else delete target.parentRef;
    }
  } catch (cause) {
    if (cause instanceof InquiryTargetError) {
      const selectionConflict = cause.validationStage === "target_time_selection";
      const resolved = selectionConflict ? targetDateResolution : undefined;
      return error(
        cause.code,
        resolved
          ? "期间已经解析，请保留原时间表达，只修正target_change.selection或省略它以使用解析结果。" + cause.message
          : cause.message,
        cause.resolution ?? resolved,
        cause.code === "ANALYSIS_DATE_UNRESOLVED" || selectionConflict || (cause.validationStage === "target_followup_time" || cause.validationStage === "target_required_metrics")
          ? ["target_change"]
          : cause.validationStage ? [] : undefined,
        cause.code === "ANALYSIS_DATE_UNRESOLVED"
          ? { validation_stage: "target_date" }
          : cause.validationStage ? { validation_stage: cause.validationStage } : undefined,
      );
    }
    throw cause;
  }
  if (!confirmed || input.target_change) {
    const problem = await prepareComparisonCatalog(target, request, signal);
    if (problem) return problem;
  }
  let result: AgentToolResult<unknown>;
  try {
    // 主目标用于连续追问；本次取数可以聚焦其中的机构或另一个期间，不反写主目标。
    const singleRankingTarget = input.method === "ranking" && target.organizations.codes.length === 1 &&
      !target.organizations.scope && !target.organizations.unresolved_names?.length;
    const defaultRankingCohort = singleRankingTarget && input.scope === undefined && input.org_names === undefined;
    // 显式选择授权集合时，重复给出的单家机构只能是已确认的关注对象。
    // 别名也须重新解析；不同对象、部分识别和名单子集不能静默扩大为全体。
    if (singleRankingTarget && input.scope === "all_banks" && input.org_names?.length === 1) {
      const focus = await queryOrganizations({scope: "named", org_names: input.org_names}, request, signal);
      if ("isError" in focus) return focus;
      if (focus.unresolved_names?.length || focus.codes.length !== 1 ||
          focus.codes[0] !== target.organizations.codes[0])
        return error("INQUIRY_TARGET_SCOPE_CHANGED", "排名关注机构与主目标不一致，请核对机构或明确变更目标。");
      input = {...input};
      delete input.org_names;
    }
    const sameCohort = input.scope === "all_banks" && !input.org_names?.length
      && target.organizations.scope?.kind === "authorized_cohort";
    const organizations =
      !sameCohort && (input.scope !== undefined || input.org_names !== undefined)
        ? await queryOrganizations({
            ...input,
            ...(input.scope === undefined && input.org_names?.length ? {scope: "named"} : {}),
          }, request, signal)
        : defaultRankingCohort
          ? await queryOrganizations({scope: "all_banks"}, request, signal)
        : target.organizations;
    if ("isError" in organizations) {
      // 本批机构还未解析成功，尚未取数，首次声明仍可纠正。
      if (!confirmed) return organizations;
      result = organizations;
    } else {
      // 授权集合须包含关注机构。权限过滤后只剩一家时，由后端交付原值和样本不足说明。
      const rankingCohort = input.method === "ranking" && (input.scope === "all_banks" || defaultRankingCohort) &&
        organizations.scope?.kind === "authorized_cohort" &&
        target.organizations.codes.every(code => organizations.codes.includes(code));
      if (singleRankingTarget && !rankingCohort && organizations.codes.length === 1 &&
          organizations.codes[0] === target.organizations.codes[0])
        throw new InquiryTargetError("ANALYSIS_SCOPE_INVALID",
          "本次只指定了关注机构，无法据此确定同业名次。按有权农商行排名时请省略顶层scope和org_names；指定比较名单时须在目标中保留各参与机构。");
      if (!rankingCohort && organizations.codes.some((code) => !target.organizations.codes.includes(code))) {
        if (confirmed)
          throw new InquiryTargetError("INQUIRY_TARGET_SCOPE_CHANGED", "本批超出已确认目标。目标完成后可用 independent 独立补查。");
        return error(
          "INQUIRY_TARGET_SCOPE_CHANGED",
          "本批机构超出目标。改变目标请用 target_change.organizations 指定 mode 和 names，局部取数只能选择目标内机构。",
          undefined, ["target_change", "scope", "org_names"],
        );
      }
      const queryTime = input.date !== undefined && !request.timeOverride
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
      result = await execute(
        { organizations, time, topic: target.topic, ...(target.parentRef ? {parentRef: target.parentRef} : {}),
          ...(input.method === "trend" && time.date_selection === "latest_snapshot" && target.trend_window !== undefined
            ? {trend_window: target.trend_window} : {}),
          targetOrganizations: target.organizations, targetTime: target.time },
        request.timeOverride ? undefined : timeAlternative,
        undefined,
        target,
      );
    }
  } catch (cause) {
    if (cause instanceof InquiryTargetError) {
      if (cause.validationStage === "target_comparison")
        return error(cause.code, cause.message, cause.resolution, ["target_change", "metric_refs", "comparisons"],
          {validation_stage: cause.validationStage});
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
      result = error(cause.code ?? "INQUIRY_QUERY_FAILED", "查询暂未完成；已保留本轮查询条件。", {
        retryable: cause.status >= 500,
        http_status: cause.status,
      });
    }
  }
  // 参数校验尚未通过时不能锁定首次声明。已发出的查询即使失败也保留原目标。
  const data = record(result.details);
  if (data.code === "INQUIRY_ATTRIBUTION_SCOPE") return result;
  if (!confirmed && data.status === "error" && Array.isArray(data.correction_fields))
    return {...result, details: {...data, inquiry_target_candidate: target}};
  const declaration = input.target_change?.attribution_request;
  const attribution = inquiryAttributionSource(declaration, request.originalMessage);
  // 首次同时问比较与归因时，以明确的主查询为锚。之后的分项 compare 不再改变主项。
  const anchors = attribution && input.method === "compare" && data.status === "succeeded"
    ? records(data.evidence_items).flatMap(fact => {
        if (fact.type !== "fact" || fact.value === null || fact.value === undefined || fact.date !== data.analysis_date) return [];
        return records(data.followup_metrics).filter(metric => {
          const period = typeof metric.value_basis === "string" && formalDifferencePeriod(metric.value_basis);
          return period && input.comparisons?.includes(period) && metric.base_metric_code === fact.metric_code;
        }).map(metric => ({metric_code: metric.code, org_code: fact.org_code, date: fact.date}));
      }) : [];
  const ungroundedLegacyRequest = typeof declaration === "string" && !attribution;
  return {
    ...result,
    ...(ungroundedLegacyRequest && record(result.details).status === "succeeded" ? {content: [...result.content, {
      type: "text" as const,
      text: "本次取数已保留。旧式归因摘录未对应本轮原话；若用户确实追问变化原因，请在后续查询的target_change中声明attribution_request=true。只问数值时直接回答。",
    }]} : {}),
    details: {
      ...record(result.details), inquiry_target_snapshot: target,
      ...(attribution ? {
        inquiry_attribution_request: attribution,
        inquiry_attribution_goal: typeof declaration === "object" ? declaration.goal : "cause",
      } : {}),
      ...(anchors.length ? {inquiry_attribution_anchors: anchors} : {}),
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
  if (!input || input.target_ref) return false;
  const current = currentTurnMessages(messages);
  const target = currentInquiryTarget(current, request.operationId);
  if (!target) return false;
  const change = input.target_change;
  if (change && (change.mode !== "continue" || change.base_ref !== target.ref || input.independent ||
    Object.keys(change).some(key => key !== "mode" && key !== "base_ref"))) return false;
  if (input.independent && !inquiryTargetCoverage(current, target).complete) return false;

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
      const reportable = currentSources.some(source => !source.inquiry_scope_role &&
        orgs.codes.every(code => source.org_codes?.includes(code)) &&
        refs.every(ref => source.metric_descriptors?.some(metric => metric.binding_ref === ref)));
      const conflictingFact = currentSources.some(source => source.evidence_items?.some(atom => atom.type === "fact" &&
        atom.date === query.date && orgs.codes.includes(atom.org_code ?? "") && metricCodes.includes(atom.metric_code ?? "")));
      if (reportable && !conflictingFact && inquiryTargetCoverage(current, target).complete) return true;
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
      "按业务目标检索正式指标，返回名称、定义、原值口径、可用方法与k引用。已有符合业务目标与口径的正式候选即可metric_query，无需翻完目录；exact仅表示名称、编码或别名匹配，不代表口径适用。同一对象存在不同业务口径且用户条件不足以区分时，使用已有候选澄清，不必穷尽目录；重复检索不会补全候选中缺失的定义。仅候选不足且has_more=true时继续分页，has_more=false时该关键词没有下一页；缺少其他目标指标时可另行检索。合理的完整替代表达合并到一次检索，不把同义词拼成一个关键词反复组合。没有新增候选或可核验目录线索时，简短说明本次未找到可回答的指标，不穷举换词或扩大页大小；不能据此断言整个目录不存在该指标。semantic_suggestions只有推荐含义，须再按名称或编码检索取得正式引用；semantic_retrieval.status=disabled表示未启用推荐，不是需要重试的故障。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      context.abortSignal?.throwIfAborted();
      const messages = (await request.turnMessages?.()) ?? [];
      laneEvidence(request, messages);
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
          "该关键词的名称和别名检索已完成，未找到正式匹配。合理替代表达可合并检索；没有新候选或可核验目录线索时，简短说明本次未找到可回答的指标，不继续穷举换词。";
      }
      const reused = boundResults.every(result => result.reused === true);
      const repeatedCandidatePage = repeatedFirstPages > 0 && repeatedFirstPages === boundResults.length;
      const noNewEvidence = boundResults.every(result => result.no_new_evidence === true);
      const candidateCodes = new Set(boundResults.flatMap(result => records(result.items)
        .filter(item => item.match_type !== "semantic" && typeof item.binding_ref === "string" && typeof item.code === "string")
        .map(item => item.code)));
      const links = drillLinks(boundResults);
      const scope = links.length && !reused ? currentDrillScope(messages, request.operationId, []) : undefined;
      let drillQuery: Awaited<ReturnType<typeof drillQuerySuggestion>>;
      if (scope?.branches.length) {
        try {
          const prior = currentDrillCatalogs(messages, request.operationId).flatMap(item => records(item.drill_links));
          drillQuery = await drillQuerySuggestion(request, scope, [...links, ...prior], context.abortSignal);
        } catch (cause) {
          if (context.abortSignal?.aborted || !(cause instanceof BackendApiError) || cause.status < 500) throw cause;
          // 补充差额暂时不可用时，原目录查询仍然有效。
        }
      }
      const searchSummary = { candidate_count: candidateCodes.size,
        has_more: boundResults.some(result => result.has_more === true), reused,
        exhausted: boundResults.every(result => result.pagination_status === "exhausted") };
      const view: Record<string, unknown> = {
        ...(drillQuery ? {drill_query: drillQuery} : {}),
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
          ...(links.length ? {drill_links: links} : {}),
          ...(drillQuery ? {drill_query: drillQuery, drill_scope: scope} : {}),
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
      "同范围的正式引用、编码或完整名称合批查询，歧义或缺少候选时才检索。解释上轮变化时用 observe，在 target_change 中提交 attribution_request 和 attribution_refs。主项自动重验。metric_refs 从所选结论的 followup_metrics 选择有解释力的分项编码，无候选时可填 [] 获取当前目录，勿猜编码。已接纳目标用 target_ref；其他参考机构用 independent=true 且不携带 target_change。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      const change = input.target_change;
      const attribution = inquiryAttributionSource(change?.attribution_request, request.originalMessage);
      const refs = change?.attribution_refs;
      const prior = request.inquiryAdmission ? [] : getPriorComparisonConclusions(request);
      const selected = selectAttributionConclusions(prior, refs ?? [], change?.attribution_selection);
      // 空列表没有引用历史事实。普通比较可显式传空；指定历史对象仍须绑定归因目标。
      if (refs !== undefined && (refs.length && !attribution || request.inquiryAdmission || !request.inquiryTargetContext || input.independent))
        return error("INQUIRY_ATTRIBUTION_SCOPE", "只有本轮主目标的归因查询可以引用历史比较结论。", undefined, ["target_change"]);
      // 查询方法只能决定如何取数。历史追问须先选择已签发结论，显式空数组才表示另做分析。
      if ((attribution && prior.length && refs === undefined) || !selected ||
          (change?.attribution_selection && !refs?.length))
        return error("INQUIRY_ATTRIBUTION_REFS_REQUIRED", "选中调查时在target_change.attribution_refs只填已展示的调查ref，不混用其他变化或inherit。一般追因只填所指的比较ref。独立新分析用空数组。", {
          comparison_conclusions: comparisonReferences(prior),
        }, ["target_change"]);
      if (!Array.isArray(selected)) {
        return error("INQUIRY_ATTRIBUTION_SELECTION_REQUIRED",
          "所选结论还有同指标的其他同向比较。请根据本轮追问重试：只解释 selected 中的期间填 target_change.attribution_selection=selected，沿用 inherit 中的全部同向期间填 inherit。",
          {selected: comparisonReferences(selected.selected), inherit: comparisonReferences(selected.inherit)}, ["target_change"]);
      }
      const first = selected[0];
      if (first && selected.some(item => item.org_code !== first.org_code || item.date !== first.date))
        return error("INQUIRY_ATTRIBUTION_SCOPE", "所选结论属于不同机构或统计日，请按相同机构和实际日期分批查取。", undefined, ["target_change"]);
      if (first) {
        if (input.method === "compare" || input.method === "observe" && input.comparisons &&
            input.comparisons.some(period => !selected.some(item => item.period === period)))
          return error("INQUIRY_ATTRIBUTION_SCOPE",
            "解释已选变化须保留所引结论的期间，用observe并省略comparisons。只有用户另行要求比较新期间时才声明独立新分析。",
            {comparison_conclusions: comparisonReferences(selected)}, ["target_change", "method", "metric_refs", "comparisons"]);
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
            declaredTime.expression !== "latest" ? declaredTime : actualTime,
          attribution_request: change?.attribution_request ?? true,
          attribution_refs: selected.map(item => item.ref),
          // 有明确的调查起点时，只继承所选结论。上轮其他比较或复算方法不属于本轮要求。
          required_metrics: change?.required_metrics ?? [...new Set(selected.map(item => item.metric_code))]
            .map(metric_code => ({metric_code})),
          ...(change?.chart_preference ? {chart_preference: change.chart_preference} : {}),
        }};
      } else if (!input.metric_refs.length) {
        return error("ANALYSIS_BINDING_INVALID", "请选择正式指标，或用attribution_refs引用要解释的上轮比较结论。", undefined, ["metric_refs"]);
      }
      const messages = (await request.turnMessages?.()) ?? [];
      const receipts = laneEvidence(request, messages);
      let inheritedDrill = !input.independent && (!change || first && input.metric_refs.length)
        ? currentDrillScope(messages, request.operationId, selected) : undefined;
      // 明确重选直接分项仍走首次绑定；同一批结论下的深层分项则按本轮目录核验。
      if (first && inheritedDrill) {
        const bindings = catalogBindingState(request);
        const direct = new Set([...inheritedDrill.bases, ...inheritedDrill.differences]);
        const signed = new Set([...direct].map(code => bindings[`code:${code}`]).filter(Boolean));
        if (input.metric_refs.every(ref => direct.has(ref) || signed.has(bindings[ref]))) inheritedDrill = undefined;
      }
      if ((first || inheritedDrill) && input.method === "observe" && input.relation_id) {
        input = {...input};
        delete input.relation_id;
      }
      let drillScope: AttributionMetricScope | undefined;
      const resolved = first && !inheritedDrill ? undefined : await resolveQueryTerms(request, input.metric_refs, context.abortSignal);
      // 下钻不能只查已识别的子集。交还完整请求，由原有范围校验一次返回可选的同批分项。
      const terms = inheritedDrill && resolved && "unresolved" in resolved && resolved.unresolved.length
        ? undefined : resolved;
      if (terms && "isError" in terms) return terms;
      const unresolvedTerms = terms?.unresolved ?? [];
      if (terms) {
        if (unresolvedTerms.length && (!terms.refs.length || input.method !== "observe" || input.comparisons?.length ||
            input.target_change?.required_metrics?.some(item => item.relation || item.comparisons?.length || item.ranking)))
          return requireAllTerms(unresolvedTerms);
        input = {...input, metric_refs: terms.refs,
          ...(input.rank_by ? {rank_by: terms.resolved.get(input.rank_by) ?? input.rank_by} : {}),
          ...(input.criteria ? {criteria: input.criteria.map(c => ({...c, metric_ref:terms.resolved.get(c.metric_ref) ?? c.metric_ref}))} : {})};
      }
      // 正式变化本身可直接作筛选条件。仅当角色是同一签发指标已有的身份时
      // 去掉重复声明，不从方向或文字猜测期间，也不取消任何指定比较。
      if (input.method === "filter" && input.criteria && input.target_change?.required_metrics &&
          !request.inquiryAdmission && !input.comparison_basis && !input.comparisons) {
        const catalog = analysisCandidates(request);
        const bindings = catalogBindingState(request);
        const criteria = new Set(input.criteria.map(c => bindings[c.metric_ref] ?? bindings["code:" + c.metric_ref]));
        const required_metrics = input.target_change.required_metrics.map(goal => {
          if (!goal.comparison_role || goal.comparisons || goal.comparison_basis || goal.relation || goal.ranking)
            return goal;
          const signed = bindings["code:" + goal.metric_code];
          const metric = catalog.find(item => item.code === goal.metric_code);
          if (!signed || !criteria.has(signed) || !metric || formalComparison(metric)?.role !== goal.comparison_role)
            return goal;
          const direct = {...goal};
          delete direct.comparison_role;
          return direct;
        });
        input = {...input, target_change:{...input.target_change, required_metrics}};
      }
      const result = await executeWithInquiryTarget(
        input,
        request,
        context.abortSignal,
        messages,
        async (queryConditions, selectedTimeAlternative, admitted, declaration) => {
          const baseline = request.inquiryTargetContext?.baseline;
          // 新筛选可显式选上次已执行的指标，条件仍逐项核对本轮原问，不继承上一题门槛。
          if (baseline && !input.independent && (queryConditions?.parentRef === baseline.ref ||
              input.method === "filter" && input.target_change?.mode === "new"))
            input = bindInheritedMeasures(request, receipts, input, baseline);
          // 目标亲缘确认后，再用本轮目录核对正式口径。上轮短号本身不能参与目录选择。
          let planned = false;
          const observeGoals = input.method === "observe" && input.target_change?.required_metrics?.length &&
            !input.comparison_basis && !attribution && declaration?.time.date_selection === "exact" &&
            declaration.time.start === declaration.time.end;
          if (!admitted && declaration?.required_metrics?.some(goal => goal.comparisons?.length) &&
              !first && !inheritedDrill && (input.method === "compare" || observeGoals)) {
            const bindings = catalogBindingState(request);
            const catalog = analysisCandidates(request);
            const selected = input.metric_refs.flatMap(ref => {
              const signed = bindings[ref] ?? bindings["code:" + ref];
              return signed ? catalog.filter(metric => bindings["code:" + metric.code] === signed) : [];
            });
            // 不丢弃未绑定项或重复选择，交给通用绑定校验反馈。
            if (selected.length === input.metric_refs.length && new Set(selected).size === selected.length) {
              if (observeGoals) {
                const refs = observationBatch(declaration.required_metrics, selected, catalog, input.comparisons);
                if (refs.length > selected.length && refs.length <= PLAN_METRIC_LIMIT)
                  input = {...input, metric_refs:refs};
              }
              const batch = observeGoals ? undefined : comparisonBatch(declaration.required_metrics, selected, catalog,
                input.comparisons, input.comparison_basis);
              if (batch) {
                planned = true;
                const {comparisons: _periods, comparison_basis: _basis, ...rest} = input;
                input = batch.method === "compare"
                  ? {...rest, ...batch, comparison_basis: "period_values"}
                  : {...rest, ...batch};
              }
            }
          }
          if (!planned && input.method === "observe" && !attribution && !inheritedDrill && !request.inquiryAdmission &&
              (input.comparisons || request.inquiryTargetContext?.baseline && !input.independent &&
                !declaration?.required_metrics?.some(goal => goal.comparisons?.length))) {
            const comparisonQuery = selectReportedComparisons(input, request, messages);
            if ("isError" in comparisonQuery) return comparisonQuery;
            input = comparisonQuery;
          }
          if (queryConditions?.trend_window !== undefined) input = {...input, trend_window: queryConditions.trend_window};
          if (first) {
            if (queryConditions?.organizations.codes.length !== 1 || queryConditions.organizations.codes[0] !== first.org_code ||
                queryConditions.time.start !== first.date || queryConditions.time.end !== first.date)
              return error("INQUIRY_ATTRIBUTION_SCOPE", "查询机构或实际日期与所选历史结论不一致，请核对本轮目标。", undefined, ["target_change", "scope", "date"]);
          }
          if (first && !inheritedDrill) {
            const metrics = await attributionMetricCodes(request, selected, input.metric_refs, context.abortSignal);
            if ("error" in metrics) {
              if (metrics.error === "limit")
                return error("INQUIRY_TARGET_METRIC_LIMIT", "该范围的直接分项过多，请在metric_refs选择要查看的分项。", undefined, ["metric_refs"]);
              return error("ANALYSIS_BINDING_INVALID",
                "分项与所选变化不匹配。直接下钻只选 candidates 中对应基期的分项。若想查的线索不在其中，先保持 attribution_refs 且 metric_refs=[] 重验起点，再用 independent=true、method=observe 核查线索，不带 target_change。编码不确定先 metric_search，不得把参照视为正式构成。",
                metrics.candidates ? {candidates: metrics.candidates} : undefined, ["metric_refs"]);
            }
            // 独立观察的未知分项随真实批次缺口返回，不可借其他分项的成功核销。
            if (metrics.unresolved.length && (input.method !== "observe" || input.comparisons?.length ||
                change?.required_metrics?.length)) return requireAllTerms(metrics.unresolved);
            unresolvedTerms.push(...metrics.unresolved);
            input = {...input, metric_refs: metrics.codes};
            drillScope = metrics.scope;
          }
          const target = admitted ?? acceptedQueryTarget(request, input, receipts);
          if (target && "isError" in target) return target;
          let missingTargetCodes: string[] = [];
          let missingTargetLabels: string[] = [];
          let catalogServiceNotice: string | undefined;
          let catalogServiceCodes: string[] = [];
          if (target) {
            const comparisons = declaration?.required_metrics?.filter(goal => goal.comparisons?.length) ?? [];
            const periods = comparisons.filter(goal => goal.comparison_basis === "period_values");
            if (comparisons.length && !["observe","compare"].includes(input.method))
              return error("INQUIRY_TARGET_METHOD_REQUIRED", "已声明比较要求，请使用 observe 或 compare。",
                {target_ref: target.targetRef}, ["method"]);
            if (comparisons.length && input.comparisons?.some(period =>
                !comparisons.some(goal => goal.comparisons?.includes(period))))
              return error("INQUIRY_TARGET_METHOD_REQUIRED", "本批 comparisons 与已声明的比较期不一致，请省略或按已声明期间查询。",
                {target_ref: target.targetRef}, ["comparisons", "target_change"]);
            const metricRefs = await acceptedMetricRefs(request, target, context.abortSignal, declaration);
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
            missingTargetLabels = metricRefs.missingLabels;
            catalogServiceCodes = metricRefs.catalogServiceCodes;
            if (catalogServiceCodes.length) {
              const failed = metricRefs.catalogServiceLabels;
              catalogServiceNotice = `指标目录服务暂时不可用，本轮未能核验${failed.join("、")}的绑定，相关数值尚未查询。`;
            }
            input = { ...input, target_ref: target.targetRef, metric_refs: metricRefs.refs };
            if (comparisons.length) {
              // 查询方法不能撤销已声明的发布值，增量再次比较也只能读取该增量自身的两期。
              if (periods.length) {
                input.method = "compare";
                input.comparisons = [...new Set(periods.flatMap(goal => goal.comparisons ?? []))];
                input.comparison_basis = "period_values";
              } else {
                input.method = "observe";
                delete input.comparisons;
                delete input.comparison_basis;
              }
            }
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
          const incompleteBinding = missingTargetCodes.length > 0 || missingTargetLabels.length > 0;
          const prior = input.method === "filter" && baseline && queryConditions?.parentRef === baseline.ref
            ? [...receipts].reverse().find(source => {
                const origin = inquirySourceContext(source);
                return origin.inquiry_target_snapshot?.ref === baseline.ref && !origin.inquiry_scope_role
                  && JSON.stringify(origin.inquiry_date) === JSON.stringify(baseline.time)
                  && JSON.stringify([...(origin.inquiry_scope?.codes ?? [])].sort()) === JSON.stringify([...baseline.organizations.codes].sort())
                  && source.plan.steps.some(step => step.method === "filter");
              })
            : undefined;
          // 旧服务没有批量绑定入口时，仅对明确单选的正式编码重新取当前目录。
          if (baseline && queryConditions?.parentRef === baseline.ref && !request.backend.analysisBindMetrics &&
              input.metric_refs.length === 1 && input.metric_refs[0] && !/^k\d+$/u.test(input.metric_refs[0])) {
            const code = input.metric_refs[0];
            if (!catalogBindingState(request)["code:" + code]) {
              const current = await currentCatalogMetric(request, code, context.abortSignal);
              if (current) catalogBindingView(request, current, undefined, "code");
            }
          }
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
            catalogBindingView(request, currentMetric, undefined, "code");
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
            (ref) => bindings[ref] ?? bindings[`code:${ref}`],
          );
          let refs = resolvedRefs.filter((ref): ref is string => !!ref);
          let unbound = refs.length !== resolvedRefs.length;
          let drillHints: Awaited<ReturnType<typeof verifiedDrillChanges>>;
          if (inheritedDrill) {
            const sameDay = queryConditions?.time.start === inheritedDrill.date && queryConditions.time.end === inheritedDrill.date;
            const allowed = [...inheritedDrill.bases, ...(sameDay ? inheritedDrill.differences : [])];
            const allowedBindings = new Set(allowed.map(code => bindings[`code:${code}`]));
            const extra = refs.filter(ref => !allowedBindings.has(ref));
            const sameOrg = queryConditions?.organizations.codes.length === 1 &&
              queryConditions.organizations.codes[0] === inheritedDrill.org;
            const catalogs = currentDrillCatalogs(messages, request.operationId);
            const sameScope = sameOrg && sameDay && queryConditions.time.date_selection === "exact" && input.method === "observe";
            if (extra.length && sameScope && !unbound)
              drillHints = await verifiedDrillChanges(request, extra, inheritedDrill, [
                ...catalogs.flatMap(item => records(item.drill_links)),
                ...followupLinks(request, receipts, inheritedDrill),
              ], context.abortSignal);
            if (sameScope && (unbound || extra.length && !drillHints)) {
              const retry = catalogs.reverse().find(item => JSON.stringify(item.drill_scope) === JSON.stringify(inheritedDrill)
                && records(record(item.drill_query).candidates).every(({code, binding_ref}) =>
                  typeof binding_ref === "string" && typeof code === "string" &&
                  bindings[binding_ref] && bindings[binding_ref] === bindings[`code:${code}`]));
              if (retry)
                return error(unbound ? "ANALYSIS_BINDING_INVALID" : "INQUIRY_ATTRIBUTION_SCOPE",
                  "本批含未绑定或超出已选分支的指标。请用 resolution.metric_refs 中适用的短引用替换原列表，不要重复提交原组合。",
                  retry.drill_query, ["metric_refs"], unbound ? {validation_stage: "binding_resolution"} : undefined);
            }
            // 同日逐项观察时，直接差额已有正式签发的范围。范围外的项目不能扩大本批，
            // 也不能使本轮已经选择的直属项全部落空。深层下钻仍须整组通过可达性复核。
            if (sameScope && !change && !input.comparisons?.length && (unbound || extra.length && !drillHints)) {
              const signed = new Set(inheritedDrill.differences.map(code => bindings["code:" + code]).filter(Boolean));
              const direct = input.metric_refs.filter((_, index) => signed.has(resolvedRefs[index]));
              if (direct.length && !(resolved && "unresolved" in resolved && resolved.unresolved.some(item => item.candidates.length))) {
                for (const [i, term] of input.metric_refs.entries()) {
                  if (!signed.has(resolvedRefs[i])) unresolvedTerms.push({term, candidates: []});
                }
                input = {...input, metric_refs: direct};
                refs = refs.filter(ref => signed.has(ref));
                unbound = false;
              }
            }
            if (!sameOrg || refs.some(ref => !allowedBindings.has(ref)) && !drillHints)
              return error("INQUIRY_ATTRIBUTION_SCOPE", "本批超出已核实的分支、机构或期间。已有依据足以解释时先交付，说明仍待核实的线索。继续下钻须按本轮目录，用 observe 查询同日、同期间的正式差额。", undefined, ["metric_refs","scope","date"]);
          }
          if (unbound)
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
          // 单指标排名已由唯一正式签名确定排序项，重复声明同一项不构成额外筛选。
          if (input.method === "ranking" && input.rank_by !== undefined) {
            const ranked = bindings[input.rank_by] ?? bindings[`code:${input.rank_by}`];
            if (!ranked || refs.length !== 1 || ranked !== refs[0] || unresolvedTerms.length)
              return error("ANALYSIS_METHOD_INVALID", "直接排名只需在metric_refs选取要排的指标，请核对与rank_by不一致的项目。", undefined, ["metric_refs", "rank_by"]);
            input = {...input};
            delete input.rank_by;
          }
          if (input.rank_by !== undefined && (input.method !== "filter" || !input.top_n))
            return error("ANALYSIS_METHOD_INVALID", "排名后筛选需要filter、排名指标rank_by和明确的榜单长度top_n。", undefined, ["method", "rank_by", "top_n"]);
          if (input.method === "filter") {
            if (!input.rank_by && (input.top_n !== undefined || input.position !== undefined))
              return error("ANALYSIS_METHOD_INVALID",
                "本次筛选未执行排名，不能把完整名单作为指定名次交付。先排名再筛选才传rank_by和top_n。对上轮命中名单排名用filter_scope=matched和method=ranking，不重复传筛选条件。",
                undefined, ["method", "rank_by", "position", "top_n"]);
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
            if (input.rank_by) {
              const rankingMetric = bindings[input.rank_by] ?? bindings[`code:${input.rank_by}`];
              if (!rankingMetric || !refs.includes(rankingMetric))
                return error("ANALYSIS_BINDING_INVALID", "排名指标须属于本次查询选定的正式指标。", undefined, ["rank_by", "metric_refs"]);
              input = {...input, rank_by: rankingMetric};
              selected.add(rankingMetric);
            }
            if (!criteria.length || selected.size !== refs.length)
              return error("ANALYSIS_METHOD_INVALID", "每个筛选指标都需有门槛。若另一个指标用于先排出候选名单，请用rank_by和top_n声明该榜单。", undefined, ["criteria", "metric_refs", "rank_by"]);
            // AND 的次序不影响语义；正式绑定、阈值、单位及开闭边界共同决定复用身份。
            input = {...input, criteria};
          } else if (input.criteria !== undefined || input.filter_groups !== undefined || input.filter_context !== undefined) {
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
          // 已确认的两个端点由目标校验，比较孰高只取这两个原值，不自动添加基期。
          if (input.method === "compare" && !input.comparisons && !input.comparison_basis &&
              !input.independent && declaration?.required_metrics?.length && queryConditions &&
              queryConditions.time.date_selection === "exact" &&
              queryConditions.organizations.codes.length * (queryConditions.time.dates?.length ?? 1) === 2 &&
              (queryConditions.time.dates?.length || queryConditions.time.start === queryConditions.time.end) &&
              selectedMetrics.length &&
              selectedMetrics.every(({code}) => declaration.required_metrics?.some(goal =>
                goal.metric_code === code && goal.relation === "order" && !goal.comparisons && !goal.ranking)))
            input = {...input, method:"observe"};
          if (input.method === "compare" && !input.comparisons?.length)
            return error(
              "ANALYSIS_METHOD_INVALID",
              "compare须提供comparisons：mom、yoy或ytd。直接读取正式比较指标时使用observe。两家同日或同一机构两日比较高低用 observe 和 relation=order，取两端原值，不添加固定比较期。",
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
          // 独立补查已经过本轮主目标覆盖检查。只有同一目标和追因锚点同时确认的
          // 唯一机构、单日可以补齐省略项。仍走当前授权解析，不授予下钻关系或必答身份。
          const main = input.independent && input.method === "observe" && !request.inquiryAdmission &&
            request.inquiryTargetContext && !request.timeOverride && !input.target_change && !input.target_ref
            ? currentInquiryTarget(messages, request.operationId) : undefined;
          const anchor = main && currentDrillScope(messages, request.operationId, [], main.ref);
          const reference = main && anchor && main.organizations.codes.length === 1 &&
            main.organizations.codes[0] === anchor.org && !main.organizations.unresolved_names?.length &&
            !main.organizations.scope && main.time.date_selection === "exact" &&
            main.time.start === anchor.date && main.time.end === anchor.date &&
            !main.time.dates?.length ? main : undefined;
          const orgs =
            queryConditions?.organizations ??
            (await queryOrganizations(
              input,
              request,
              context.abortSignal,
              target?.comparisonOrganizations ?? target?.organizations ??
                (!input.scope && !input.org_names ? reference?.organizations : undefined),
            ));
          if ("isError" in orgs) return orgs;
          const targetScope = queryConditions?.targetOrganizations ?? target?.comparisonOrganizations ?? target?.organizations;
          const unresolved = [...new Set([...(orgs.unresolved_names ?? []), ...(targetScope?.unresolved_names ?? [])])];
          const excluded = targetScope?.codes.flatMap((code, index) =>
            orgs.codes.includes(code) ? [] : [targetScope.names[index] ?? code]) ?? [];
          // 排名和筛选都依赖比较全集。已核实机构漏传可以直接补齐；身份未定才须澄清。
          if ((input.method === "filter" || input.method === "ranking") && excluded.length)
            return error(
              "INQUIRY_TARGET_SCOPE_CHANGED", "本次取数少于原问题的机构范围，请补齐已确认机构后比较。",
              {missing_org_names: excluded}, ["scope", "org_names"],
            );
          if (input.method === "filter" && unresolved.length)
            return error(
              "ANALYSIS_SCOPE_UNRESOLVED", "部分机构的身份或权限尚未确认，暂无法确定所问范围的筛选名单和家数。",
              {status: "needs_confirmation", unresolved_names: unresolved}, ["scope", "org_names"],
            );
          const identityGap = unresolved.length
            ? `${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`
            : undefined;
          const incompleteRanking = Boolean(identityGap) && input.method === "ranking";
          const scopeGap = incompleteRanking ? `${identityGap}比较范围不完整，暂无法确认所请求的排名。` : identityGap;
          if (incompleteRanking) {
            input = { ...input, method: "observe" };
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
            date = admittedDate(target, request);
          } else if (reference && !input.date && !input.date_calendar &&
              orgs.codes.length === 1 && orgs.codes[0] === reference.organizations.codes[0] &&
              !orgs.unresolved_names?.length && !orgs.scope) {
            date = reference.time;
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
            const resolved = await request.backend.resolveBusinessField(
              "date",
              [input.date ?? "latest"],
              { signal: context.abortSignal },
              undefined,
              { business_date: businessDate(), source_question: request.originalMessage },
              ...(input.date_calendar ? [input.date_calendar] : []),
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
          if (input.method === "filter" || input.method === "ranking") {
            const period = queryConditions?.targetTime ?? (input.independent
              ? currentInquiryTarget(messages, request.operationId)?.time : undefined);
            if (period && !withinTargetPeriod(period, date) &&
                !(input.date && hasInputEvidence(request.originalMessage, input.date)))
              return error("ANALYSIS_DATE_UNRESOLVED",
                "本次名单的统计期超出原目标。请按用户指定期筛选或排名，其他可用日期不能替代；若已确认缺数，直接引用该期缺口说明无法确定名单或名次。另有明确期间时用用户原文填写date。",
                {target_time: period, query_time: date}, ["date", "date_calendar"],
                {validation_stage: "query_date"});
          }
          if (input.trend_window !== undefined && (input.method !== "trend" ||
              date.date_selection !== "latest_snapshot" || request.timeOverride || target))
            return error("ANALYSIS_DATE_UNRESOLVED",
              "相对月份窗口只适用于按最近有效日查询趋势，指定日历期间或已有固定目标时请保留原期间并省略trend_window。",
              undefined, ["trend_window", "method"]);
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
            if (unresolvedTerms.length) return requireAllTerms(unresolvedTerms);
            if (excluded.length || unresolved.length || incompleteBinding)
              return error("INQUIRY_TARGET_UNRESOLVED", "尚未确认全部机构或指标，无法确定共同统计日。");
            if (refs.length > PLAN_METRIC_LIMIT)
              return error("ANALYSIS_METHOD_BATCH_UNSUPPORTED", `最近共同日须一次核对全部指标，单批最多${PLAN_METRIC_LIMIT}项。`);
          }
          let independentFilters: Pick<AnalysisPlan, "requirements" | "steps"> | undefined;
          if (input.method === "filter" && input.criteria) {
            const names = new Map(analysisCandidates(request).map(candidate =>
              [bindings[candidate.binding_ref] ?? candidate.binding_ref,
                [candidate.name, candidate.base_name ?? "", ...(candidate.aliases ?? [])]] as const));
            const comparisonMetrics = new Set(analysisCandidates(request)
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
            const parentQuestion = prior ? inquirySourceContext(prior).inquiry_target_snapshot?.sourceQuestion : undefined;
            const filterGroups = planFilterCriteria(input.criteria, question, previous, preserve, names, input.filter_groups, comparisonMetrics, parentQuestion, input.filter_context);
            if (!filterGroups) {
              const issues = filterSourceIssues(input.criteria, question, names, comparisonMetrics);
              const first = issues[0];
              const direction = input.criteria.some(c => c.source?.kind === "include" &&
                comparisonMetrics.has(c.metric_ref) && c.value === "0" && ["lt","gt"].includes(c.operator))
                ? "若原文只限定正式变化的方向，请核对各项 source.kind。下降用 negative_change 配 lt，上升用 positive_change 配 gt，value 均为字符串 0。共用方向可用同一段连续摘录。含明确数量门槛仍按数量处理。"
                : "";
              if (first) {
                const feedback = issues.map(issue => "第" + issue.criterion + "项" + issue.message).join("");
                const shared = input.criteria.length > 1 && issues.some(issue => issue.field === "source.excerpt" ||
                    issue.field === "source.metric_name")
                  ? "共用条件时，各项 source.excerpt 复制同一段含全部指标和条件的连续原文，保留中间的连接词。数量门槛另填各自的 source.metric_name。"
                  : "";
                return error("ANALYSIS_FILTER_SOURCE_REQUIRED", direction + feedback + shared + "保留已确认的其余条件，不要原样重试。", {
                  criterion: first.criterion, field: first.field,
                  issues: issues.map(({ criterion, field, reason }) => ({ criterion, field, reason })),
                }, ["criteria"]);
              }
              return error("ANALYSIS_FILTER_SOURCE_REQUIRED", direction + "每项新增数量条件须有 source，逐字摘录完整条件。include 保留、exclude 排除原集合，operator 直接填写原条件并保留开闭边界，勿预先取补。同量纲多指标各填摘录中的目录名 metric_name。其余非门槛数量在 filter_context 摘录上下文。无法确认时澄清。", undefined, ["criteria", "filter_context"]);
            }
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
              if (input.rank_by)
                independentFilters.steps.unshift({id: "rank", method: "ranking", metric_refs: [input.rank_by],
                  position: input.position ?? "top", top_n: rankingLimit(input, orgs), answers: requirements.map(item => item.id),
                  rationale: "按指定排名确定各组筛选使用的候选机构。"});
            }
          }
          const matchingScope = current.filter(item => (item.evidence as InquiryEvidence).unresolved_org_notice === scopeGap);
          const allowSubsetReuse = !commonDate && !incompleteBinding && !scopeGap;
          const independentObservations = allowSubsetReuse && input.method === "observe";
          const topicReuse = !allowSubsetReuse
            ? undefined : reusableTopicObservations(current, request, refs, orgs, date, input);
          const metadataReuse = reusableMetadataBlockers(
            allowSubsetReuse ? current : [],
            request, refs.filter(ref => !topicReuse?.refs.includes(ref)), orgs, date, input,
          );
          const pending = refs.filter(ref => !topicReuse?.refs.includes(ref) && !metadataReuse.refs.includes(ref));
          const observations = reusableObservations(
            allowSubsetReuse ? matchingScope : [], request, pending, orgs, date, input,
          );
          const initialSources = [...new Set([...(topicReuse?.sources ?? []), ...metadataReuse.sources, ...observations.sources])];
          const batches = chunks(pending.filter(ref => !observations.refs.has(ref)), PLAN_METRIC_LIMIT);
          const bindingScope = queryIdentity(request, [], orgs, date, input);
          if (!unresolvedTerms.length && !batches.length && initialSources.length === 1)
            return reused(initialSources[0]!, !input.independent, [...metricCodes], metadataReuse.blockers.get(initialSources[0]!.ref));
          const received: EvidenceReference[] = [...initialSources];
          const results: InquiryEvidence[] = [];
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
            const metricKeys = !commonDate && !incompleteBinding && input.method !== "filter" && input.method !== "structure"
              ? Object.fromEntries(selectedMetrics.flatMap(({code}, index) =>
                code && batch.includes(refs[index]!)
                  ? [[code, queryIdentity(request, [refs[index]!], orgs, date, input)]] : []))
              : undefined;
            const queryKey = incompleteBinding || scopeGap
              ? createHash("sha256").update(JSON.stringify([baseKey, missingTargetCodes, missingTargetLabels, catalogServiceNotice, scopeGap])).digest("hex")
              : baseKey;
            let retryRationale: string | undefined;
            const existing = matchingScope.find((item) => {
              const evidence = item.evidence as InquiryEvidence;
              if (evidence.query_key !== queryKey && evidence.resolved_query_key !== queryKey) return false;
              const progress = queryExecutionProgress(evidence, []);
              if (progress.incomplete) {
                // 只有已封存的失败运行才能换键。重复恢复沿用首次步骤说明，避免同键请求体漂移。
                if (evidence.run_ref && progress.failed && evidence.retryable !== false)
                  retryRationale ??= evidence.plan?.steps?.[0]?.rationale ?? purpose;
                return false;
              }
              return !independentObservations || observationCompleted(evidence, true);
            });
            if (existing) {
              received.push(existing);
              continue;
            }
            const plan: AnalysisPlan = {
              objective: purpose,
              scope_notice: "本次解析的机构和期间，实际覆盖见取数回执。",
              requirements: independentFilters?.requirements ?? [{ id: "q1", question: requirementQuestion.slice(0, 8000) }],
              steps: independentFilters?.steps ?? chunks(batch, STEP_METRIC_LIMIT).map((step, index) => ({
                id: `s${index + 1}`,
                method: input.method,
                metric_refs: [...step].sort(),
                answers: ["q1"],
                rationale: retryRationale ?? input.purpose,
                ...(input.method === "filter" ? { criteria: input.criteria } : {}),
                ...(input.comparisons ? { comparisons: [...input.comparisons].sort() } : {}),
                ...(input.method === "ranking"
                  ? { position: input.position ?? "top", top_n: rankingLimit(input, orgs) }
                  : {}),
                ...(input.relation_id ? { relation_id: input.relation_id } : {}),
              })),
            };
            const executionKey = createHash("sha256")
              .update(JSON.stringify({ queryKey, purpose, ...(retryRationale !== undefined ? {retry: 1} : {}) }))
              .digest("hex");
            try {
              const result = await request.backend.analysisExecute(
                {
                  plan,
                  execution_mode: "inquiry",
                  conversation_id: await conversationId(request, context.abortSignal),
                  ...date,
                  ...(input.trend_window !== undefined ? {trend_window: input.trend_window} : {}),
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
              if (!successful(result) || !Array.isArray(result.evidence_items))
                throw new BackendApiError(
                  502,
                  "查询未返回完整证据回执。",
                  "ANALYSIS_EVIDENCE_INVALID",
                );
              // 后端返回的正式后续指标复用目录绑定，避免紧凑视图丢失可查询入口。
              catalogBindingView(request, result.followup_metrics);
              const details: InquiryEvidence = {
                ...withoutTargetContext(result),
                ...(input.method === "filter" && input.filter_output === "count" && !input.independent
                  ? {inquiry_filter_output:"count" as const} : {}),
                execution_turn_id: request.operationId,
                query_key: queryKey,
                binding_scope: bindingScope,
                ...(metricKeys ? {batch_metric_keys: metricKeys} : {}),
                inquiry_date: date,
                inquiry_scope: orgs,
                ...(scopeGap || incompleteBinding ? {
                  unavailable_target_metrics: missingTargetLabels,
                  ...(missingTargetLabels.length ? {unavailable_target_metric_codes: missingTargetCodes.filter(code => !catalogServiceCodes.includes(code))} : {}),
                  ...(scopeGap ? { unresolved_org_notice: scopeGap } : {}),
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
              if (batches.length === 1 && !initialSources.length && !input.independent && request.inquiryTargetContext &&
                  !context.abortSignal?.aborted && cause instanceof BackendApiError && cause.status >= 500) {
                const failed = error(cause.code ?? "INQUIRY_QUERY_FAILED", "查询暂未完成；已保留本轮查询条件。",
                  {retryable: true, http_status: cause.status});
                return {...failed, details: {...failed.details, inquiry_scope: orgs, inquiry_date: date,
                  query_progress: {requested_metric_codes: [...batchCodes], pending_metric_codes: [...batchCodes]}}};
              }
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
          // 有正式分项时沿用回执的补查入口，不同时要求模型重复检索。
          const followup = drillScope?.branches.length && !results.some(result =>
            records(record(result).followup_metrics).some(item => item.comparison_parent_code)) ? {
            drill_next: {
              tool: "metric_search",
              parents: [...new Set(drillScope.branches.map(item => item.base))],
              notice: "所选分项可按编码查看下一级目录。目录只用于导航。",
            },
          } : drillHints?.hint ? {drill_followup: drillHints.hint} : undefined;
          if (!unresolvedTerms.length && batches.length === 1 && !initialSources.length) {
            if (!results.length)
              return reused(received[0]!, !input.independent);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({...evidenceView(received[0]!, true, drillHints?.parents), ...followup}),
                },
              ],
              details: results[0]!,
            };
          }
          const completedCodes = new Set(
            received.flatMap((item) => {
              const evidence = item.evidence as InquiryEvidence;
              if (independentObservations && !initialSources.includes(item) && !observationCompleted(evidence, true)) return [];
              const codes = (evidence.metric_descriptors ?? [])
                .map((metric) => metric.code)
                .filter((code) => metricCodes.has(code));
              return [...queryExecutionProgress(evidence, codes).completed];
            }),
          );
          const progress = {
            target_ref: target?.targetRef,
            requested_metric_codes: [...metricCodes, ...missingTargetCodes],
            completed_metric_codes: [...completedCodes],
            pending_metric_codes: [...metricCodes, ...missingTargetCodes]
              .filter((code) => !completedCodes.has(code)),
          };
          // 部分解析的缺口属于整个请求，已查证据只记录真实执行结果，后续补查继续复用。
          const gap = unresolvedTerms.length ? {unresolved_metrics: unresolvedTerms, complete: false} : {};
          const status = unresolvedTerms.length || failures.length || incompleteBinding || scopeGap ||
            progress.pending_metric_codes.length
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
                  ...gap,
                  ...followup,
                  query_progress: progress,
                  results: [
                    ...received.map((item) => metadataReuse.blockers.has(item.ref)
                      ? {...evidenceView(item, false), kind: "inquiry_query_reuse", status: "succeeded",
                          no_new_evidence: true, metadata_blockers: metadataReuse.blockers.get(item.ref)}
                      : topicReuse?.sources.includes(item)
                      ? { kind: "inquiry_query_reuse", status: "succeeded", no_new_evidence: true, evidence_ref: item.ref,
                          run_ref: (item.evidence as AnalysisEvidence).run_ref, notice: "已完成部分沿用原引用，本次只查询剩余指标。" }
                      : evidenceView(item, results.some(result => result === item.evidence), drillHints?.parents)),
                    ...failures,
                  ],
                }),
              },
            ],
            details: {
              kind: "semantic_results",
              status,
              ...reuse,
              ...gap,
              binding_scope: bindingScope,
              execution_turn_id: request.operationId,
              ...(!input.independent
                ? {
                    inquiry_primary_run_refs: received.map(
                      (item) => (item.evidence as AnalysisEvidence).run_ref,
                    ),
                  }
                : {}),
              query_progress: progress,
              inquiry_date: date, inquiry_scope: orgs,
              ...(input.independent ? {inquiry_scope_role: "reference"} : {}),
              // 复用项也要逐项复核原任务和机构。只保留来源，不能重复签发事实或留下空的成功批次。
              results: [...received.map(item => {
                const source = item.evidence as InquiryEvidence;
                if (results.includes(source)) return source;
                return {
                  kind: "inquiry_query_reuse", status: source.status,
                  evidence_ref: item.ref, run_ref: source.run_ref, no_new_evidence: true,
                  source: {
                    kind: source.kind, status: source.status, org_codes: source.org_codes,
                    inquiry_scope: source.inquiry_scope,
                    tasks: source.tasks?.map(task => ({
                      task_id: task.task_id, result_id: record(task).result_id, status: task.status,
                    })),
                  },
                };
              }), ...failures],
            },
          };
        },
      );
      if (drillScope && ["succeeded", "partial"].includes(String(record(result.details).status))) {
        result.details = {...record(result.details), inquiry_attribution_metric_scope: drillScope, inquiry_attribution_anchors:
          selected.map(({metric_code, org_code, date}) => ({metric_code, org_code, date}))};
      }
      return preserveFailureBindings(result, request);
    },
  };
  const availability: AgentHarnessTool<AskMetricRequestContext, typeof availabilityParameters> = {
    name: "metric_availability",
    label: "查看指标数据日期",
    parameters: availabilityParameters,
    description:
      "指定日期没有数据或需要确认哪天有记录时，用正式k引用查看日期覆盖。target_change、target_ref与independent边界同metric_query：已接纳目标的指标与机构由宿主绑定，覆盖查询本身不算目标已完成取数。默认不填start/end，返回所选指标与授权机构的全部已有日期范围、最早/最新日期及分页。仅查特定区间时成对填写start/end，局部区间为空不能推断整体没有数据。覆盖查询不改变原问数日期，发现其他日期不能静默替换用户条件。有记录不等于数值有效或连续覆盖。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      context.abortSignal?.throwIfAborted();
      const terms = await resolveQueryTerms(request, input.metric_refs, context.abortSignal);
      if ("isError" in terms) return terms;
      if (terms.unresolved.length) return requireAllTerms(terms.unresolved);
      input = {...input, metric_refs: terms.refs};
      const messages = (await request.turnMessages?.()) ?? [];
      const result = await executeWithInquiryTarget(
        input,
        request,
        context.abortSignal,
        messages,
        async (queryConditions, _alternative, admitted, declaration) => {
          const receipts = laneEvidence(request, messages);
          const target = admitted ?? acceptedQueryTarget(request, input, receipts, "availability");
          if (target && "isError" in target) return target;
          let missingLabels: string[] = [];
          if (target) {
            const metricRefs = await acceptedMetricRefs(request, target, context.abortSignal, declaration);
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
          const datesOnly = input.record_dates_only === true && !input.independent && !target &&
            !!declaration && !request.inquiryAdmission;
          const goals = declaration?.required_metrics;
          if (datesOnly && goals?.length && goals.every(goal => Object.keys(goal).length === 1) &&
              (goals.length !== spec.metric_codes.length || goals.some(goal => !spec.metric_codes.includes(goal.metric_code))))
            return error("AVAILABILITY_TARGET_INCOMPLETE", "这次选取的指标和日期覆盖目标不一致。核对所问范围，若查全部，请用 metric_refs 一次提交已确认的所有指标。", {
              target_metric_codes: goals.map(goal => goal.metric_code),
            }, ["metric_refs"]);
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
                record_dates_only: datesOnly,
                availability_source_key: record(previous.details).availability_source_key ?? availabilityKey,
                execution_turn_id: request.operationId, request: spec },
            };
          }
          const reused = reusableAvailability(messages, scopeKey, spec);
          const result = reused?.result ?? await request.backend.dataAvailability(spec, {
            signal: context.abortSignal,
          });
          if (result.status !== "succeeded" || (datesOnly && !sameDateRequest(result.request, spec)))
            throw new BackendApiError(
              502,
              "日期覆盖未返回完整回执。",
              "AVAILABILITY_EVIDENCE_INVALID",
            );
          // 模型只需日期覆盖，完整机构条件仍保留在回执中供权限核验。
          const view = {
            status: result.status,
            ...targetGap,
            ...availabilityGuidance(result, spec, datesOnly && !reused),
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
              reuse_notice: "已从完整日期回执筛选，不能用记录日期证明数值有效。"} : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(view) }],
            details: {
              ...withoutTargetContext(result),
              kind: "data_availability",
              ...(datesOnly && !reused ? {record_dates_only:true} : {}),
              availability_request_verified: !reused && sameDateRequest(result.request, spec),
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
      return preserveFailureBindings(result, request);
    },
  };
  const read: AgentHarnessTool<AskMetricRequestContext, typeof readParameters> = {
    name: "analysis_read",
    label: "读取已有查询结果",
    parameters: readParameters,
    description:
      "读取当前会话分支中真实出现过的run_ref，重新核验权限并返回本轮e引用。复述、作图或在原回答上追加分析时均可使用。补充回答可将回读事实与本轮新查询一同交付；不能读取另一会话或猜测run_ref。本轮主题省略的明细可用focus指定机构编码和指标编码分页读取，已展示事实直接复用。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      const runRef = String(input.run_ref);
      const messages = (await request.turnMessages?.()) ?? [];
      const source =
        laneEvidence(request, messages).find((item) => item.run_ref === runRef) ??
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
        if (record(record(existing.evidence).topic_execution).completed !== true)
          return error("TOPIC_READ_SOURCE_REQUIRED", "focus用于本轮已完成主题的省略明细；其他来源按原方式读取。");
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
      if (existing) {
        // 只复用本轮引用。可继续核查的对象以本次重读的目录和版本为准。
        const scope = currentDrillScope(messages, request.operationId, []);
        const parents = scope && expandableDrillParents(scope, [
          ...currentDrillCatalogs(messages, request.operationId).flatMap(item => records(item.drill_links)),
          ...followupLinks(request, laneEvidence(request, messages), scope),
        ], records(result.metric_descriptors));
        return reused(existing, false, undefined, undefined, {...result, ...bindingSnapshot(request)}, parents);
      }
      catalogBindingView(request, result.metric_descriptors);
      catalogBindingView(request, result.followup_metrics);
      const original = messages.find(message => message.role === "toolResult" &&
        businessEvidences(message.details).some(evidence => evidence === source));
      const provenance = inquirySourceContext(source, original?.role === "toolResult" ? original.details : undefined);
      const origin = provenance.inquiry_target_snapshot;
      const target = currentInquiryTarget(messages, request.operationId) ?? request.inquiryTargetContext?.baseline;
      const snapshots = messages.flatMap(message => inquiryTargetFromMessage(message) ?? []);
      const continues = origin && target && provenance.inquiry_scope_role !== "reference" &&
        origin.topic === target.topic &&
        (inquiryTargetHasAncestor(target, origin.ref, snapshots) ||
          await request.history.inquiryTargetAncestor?.(target, origin.ref));
      const details: InquiryEvidence = {
        ...withoutTargetContext(result),
        execution_turn_id: source.execution_turn_id ?? source.scope_id,
        result_reused: true,
        ...bindingSnapshot(request),
        ...provenance,
        ...(continues ? {inquiry_reuse_target_ref: target.ref} : {}),
      };
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(inquiryEvidenceView({ ...details }, `e${current.length + 1}`)),
          },
        ],
        details,
      };
    },
  };
  return [search, query, availability, read];
}
