import { hasInputEvidence } from "../business-context/inputEvidence.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ResolvedOrganizations } from "../business-context/types.js";
import type { InquiryAdmission } from "./admission.js";
import type { QueryDate } from "./sourceConditions.js";
import { formalDifferencePeriod } from "./comparisonConclusions.js";
import { verifiedCommonDateGaps } from "./view.js";
import { isLatestRecordedDate } from "./availabilityReuse.js";
import { isCalendarDate } from "../tools/shared.js";
import {queryExecutionProgress} from "../queryResultStatus.js";
import { businessEvidences } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import type { DateModelValue } from "../business-context/types.js";
import { currentTurnMessages } from "../tools/turnContract.js";

export const inquiryDateCalendarSchema = Type.Object(
  {
    start: Type.String({ minLength: 1, maxLength: 64 }),
    end: Type.String({ minLength: 1, maxLength: 64 }),
    dates: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        maxItems: 100,
        description: "各月末或多个明确日期须逐一列出YYYY-MM-DD；月内最后有数据的日期不能替代自然月末。",
      }),
    ),
  },
  {
    additionalProperties: false,
    description:
      "随期间原表达提交的日历换算，使用YYYY-MM-DD；服务端确定性解析优先，仅不支持的表达采用经校验的换算。保留原期间，不因解析失败改成latest；不明确的边界须澄清。",
  },
);

const timeRequestSchema = Type.Union([
  Type.Object(
    {
      expression: Type.String({
        minLength: 1,
        maxLength: 200,
        description: "用户或已确认上下文中的期间原表达；保留各月末等完整限定，多日期在calendar.dates逐一列出，不换成数据可得日期。",
      }),
      calendar: Type.Optional(inquiryDateCalendarSchema),
    },
    { additionalProperties: false },
  ),
  Type.Null(),
]);

const names = Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
  minItems: 1,
  maxItems: 100,
  uniqueItems: true,
});
export const attributionRequestSchema = Type.Optional(Type.Union([
  Type.Boolean(),
  Type.String({minLength: 1, maxLength: 500, description: "兼容旧调用的本轮原话摘录。"}),
], {
  description: "本轮明确要求解释变化原因、分项拉动或下钻时填true，包括承接上轮的简短追问。普通取值、变动额、增幅或比较时省略。仅对本轮有效。",
}));

/** 新声明由宿主绑定本轮原话；旧调用仅接受可核对的原文摘录。 */
export function inquiryAttributionSource(
  declaration: boolean | string | undefined,
  originalMessage: string,
): string | undefined {
  if (declaration === true) return originalMessage.trim() || undefined;
  return typeof declaration === "string" && hasInputEvidence(originalMessage, declaration)
    ? declaration.trim() : undefined;
}
const requiredMeasure = {
  metric_code: Type.String({ minLength: 1, maxLength: 200 }),
  ranking: Type.Optional(Type.Boolean({description: "需要给出名次或榜单时填 true，仅作为辅助筛选时省略。"})),
  comparisons: Type.Optional(Type.Array(Type.Union([
    Type.Literal("mom"), Type.Literal("yoy"), Type.Literal("ytd"),
  ]), {minItems: 1, maxItems: 3, uniqueItems: true})),
};
const boundMetrics = Type.Array(Type.Object({
  ...requiredMeasure,
  org_codes: Type.Optional(names),
}, {additionalProperties: false}), {minItems: 1, maxItems: 100, uniqueItems: true});

export const inquiryTargetChangeSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal("new"), Type.Literal("update"), Type.Literal("continue")]),
    base_ref: Type.Optional(Type.String({ minLength: 1 })),
    required_metrics: Type.Optional(Type.Array(Type.Object({
      ...requiredMeasure, org_names: Type.Optional(names),
    }, {additionalProperties: false}), {
      minItems: 1, maxItems: 100, uniqueItems: true,
      description: "按用户点名的所有必答指标填写正式目录 metric_code，分批查询也要在首次声明完整清单。每项默认覆盖全部目标机构，分别指定不同指标时用 org_names 限定。只问比较时用基础指标编码和所需 comparisons。开放概览可省略。辅助取证不列入。",
    })),
    attribution_request: attributionRequestSchema,
    chart_preference: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("none")], {
      description: "本轮交付是否允许配图。按用户表达判断，仅需文字或表格时选none，允许配图时选auto。只决定本轮展示形式。",
    })),
    attribution_refs: Type.Optional(Type.Array(Type.String({minLength: 1}), {
      maxItems: 12, uniqueItems: true,
      description: "解释上轮变化时，从上轮 comparison_conclusions 选择所指变化的 ref，可多选；新分析无需沿用上轮结论时用空数组。宿主按选中证据的机构、实际日期和比较期间取数。",
    })),
    attribution_selection: Type.Optional(Type.Union([Type.Literal("selected"), Type.Literal("inherit")], {
      description: "同指标同机构同日有多项同向变化，而 attribution_refs 仅含其中部分时，按本轮所指选择：selected 只解释所选比较，inherit 沿用这些变化涉及的全部同向期间。已选全或没有同向歧义时可省略。",
    })),
    topic: Type.Optional(Type.String({
      minLength: 1, maxLength: 500,
      description: "所问指标和分析目标。机构和统计期由各自字段保存，只换机构或日期时不改写topic。",
    })),
    organizations: Type.Optional(
      Type.Object(
        {
          mode: Type.Union([Type.Literal("replace"), Type.Literal("add")]),
          scope: Type.Union([Type.Literal("named"), Type.Literal("all_banks")]),
          exclude_names: Type.Optional({
            ...names,
            description: "授权农商行集合需要扣除的机构名称或编码。仅限all_banks替换，由正式目录及当前权限核验后排除。",
          }),
          names: Type.Optional({
            ...names, minItems: 0,
            description: "named须填写具体机构；all_banks省略名单或传空数组，由服务端展开有权机构集合。",
          }),
        },
        { additionalProperties: false },
      ),
    ),
    time: Type.Optional(timeRequestSchema),
    organization_alignment: Type.Optional(Type.Union(
      [Type.Literal("independent"), Type.Literal("per_metric")],
      {description: "用户改为分别查看时用independent，恢复横向对比时用per_metric。此字段仅决定机构之间如何对齐，不改用户期间。"},
    )),
    selection: Type.Optional(
      Type.Union(
        [
          Type.Literal("exact"),
          Type.Literal("latest"),
          Type.Literal("latest_common"),
          Type.Literal("latest_in_range"),
          Type.Literal("all_in_range"),
          Type.Literal("available_in_range"),
        ],
        {
          description:
            "仅放在target_change.selection，不放在工具顶层。取数策略不改变time的原期间；各项分别取最新用latest；单指标在最近有数日按有效机构排名、筛选也用latest，说明未参评机构。只有用户明确要求本次全部机构、全部指标统一一个统计日才用latest_common。普通跨机构比较按指标对齐；分别查看声明organization_alignment=independent。限定期间内取最新使用latest_in_range。未填时采用期间解析结果。",
        },
      ),
    ),
    date: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        description: "仅兼容旧在途请求；新运行使用time.expression及time.calendar，不能与time混填。",
      }),
    ),
    date_calendar: Type.Optional(inquiryDateCalendarSchema),
  },
  {
    additionalProperties: false,
    description:
      "本轮首次取数明确声明业务目标：new仅用于新业务主题，须给topic、organizations(replace)、time；同一分析只换机构或期间用update，带base_ref且只填改动字段。保留用户的时间表达及可选calendar；没有日历期间可用time:null并选择对应的最新策略。机构替换用replace、追加对比用add；授权集合剔除特定机构用all_banks和exclude_names，按扣除后的范围执行。continue带base_ref沿用全部条件。跨轮遇到上轮各自最新或最近共同日时，用update选择实际统计日或重新取最新。未改变的字段由宿主继承。后续同目标取数省略此项；独立补查不得填写。",
  },
);
export type InquiryTargetChange = Static<typeof inquiryTargetChangeSchema>;

/** 目标来自显式变更声明；查询、补查和报告的来源集合不具有目标更新权。 */
export interface InquiryTargetSnapshot {
  version: 1;
  ref: string;
  operationId: string;
  sourceQuestion: string;
  analysisQuestion?: string;
  topic: string;
  organizations: ResolvedOrganizations;
  required_metrics?: Static<typeof boundMetrics>;
  time: QueryDate;
  time_request?: Static<typeof timeRequestSchema>;
  trend_window?: number | "year_to_date";
  parentRef?: string;
}
export interface InquiryTargetContext {
  version: 1;
  baseline?: InquiryTargetSnapshot;
  time_contract?: 2 | 3;
}
export class InquiryTargetError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly validationStage?: string,
    readonly resolution?: unknown,
  ) {
    super(message);
    this.name = "InquiryTargetError";
  }
}
const snapshotSchema = Type.Object(
  {
    version: Type.Literal(1),
    ref: Type.String({ minLength: 1 }),
    operationId: Type.String({ minLength: 1 }),
    sourceQuestion: Type.String(),
    required_metrics: Type.Optional(boundMetrics),
    analysisQuestion: Type.Optional(Type.String()),
    topic: Type.String({ minLength: 1 }),
    parentRef: Type.Optional(Type.String({ minLength: 1 })),
    organizations: Type.Object({
      codes: names,
      names,
      scope: Type.Optional(
        Type.Union([
          Type.Object({
            kind: Type.Literal("authorized_cohort"),
            cohort: Type.Literal("rural_commercial_banks"),
            exclude_codes: Type.Optional(names),
          }),
          Type.Object({
            kind: Type.Literal("children_of"),
            parent_code: Type.String({ minLength: 1 }),
          }),
        ]),
      ),
      scope_fingerprint: Type.Optional(Type.String()),
      unresolved_names: Type.Optional(names),
    }),
    time_request: Type.Optional(timeRequestSchema),
    trend_window: Type.Optional(Type.Union([Type.Integer({minimum: 1, maximum: 36}), Type.Literal("year_to_date")])),
    time: Type.Object({
      date_selection: Type.String({ minLength: 1 }),
      start: Type.Optional(Type.String()),
      end: Type.Optional(Type.String()),
      dates: Type.Optional(Type.Array(Type.String())),
      anchor_date: Type.Optional(Type.String()),
      organization_alignment: inquiryTargetChangeSchema.properties.organization_alignment,
    }),
  },
  { additionalProperties: false },
);

export function isLatestSelection(selection: string): boolean {
  return selection === "latest_snapshot" || selection === "latest_common";
}

export function readInquiryTargetSnapshot(value: unknown): InquiryTargetSnapshot | undefined {
  if (!Check(snapshotSchema, value)) return;
  const { organizations, time } = value;
  if (organizations.codes.length !== organizations.names.length) return;
  if (value.required_metrics?.some(item => item.org_codes?.some(code => !organizations.codes.includes(code)))) return;
  if (value.trend_window !== undefined && time.date_selection !== "latest_snapshot") return;
  if (isLatestSelection(time.date_selection)) {
    if (!time.anchor_date || !isCalendarDate(time.anchor_date)) return;
  } else if (
    !time.start ||
    !time.end ||
    !isCalendarDate(time.start) ||
    !isCalendarDate(time.end) ||
    time.start > time.end
  )
    return;
  if (time.dates?.some((day) => !isCalendarDate(day) || day < time.start! || day > time.end!))
    return;
  return structuredClone(value);
}

export interface InquirySourceContext {
  inquiry_target_snapshot?: InquiryTargetSnapshot;
  inquiry_scope_role?: "reference";
  inquiry_date?: QueryDate;
  inquiry_scope?: ResolvedOrganizations;
}

/** 来源身份取自原生回执；同一操作内的独立补查不能借用主目标声明。 */
export function inquirySourceContext(value: unknown, container?: unknown): InquirySourceContext {
  const source = value as AnalysisEvidence & InquirySourceContext;
  const envelope = container as InquirySourceContext | undefined;
  const target = readInquiryTargetSnapshot(source.inquiry_target_snapshot ?? envelope?.inquiry_target_snapshot);
  const identityMatches = target &&
    (source.execution_turn_id ?? source.scope_id) === target.operationId &&
    (!source.scope_id || source.scope_id === target.operationId);
  return {
    ...(identityMatches ? {inquiry_target_snapshot: target} : {}),
    ...(source.inquiry_scope_role === "reference" ? {inquiry_scope_role: "reference" as const} : {}),
    ...(source.inquiry_date ? {inquiry_date: structuredClone(source.inquiry_date)} : {}),
    ...(source.inquiry_scope ? {inquiry_scope: structuredClone(source.inquiry_scope)} : {}),
  };
}

/** 只接受同主题、真实父引用相连的目标；缺失链条交由历史桥按当前分支查证。 */
export function inquiryTargetHasAncestor(
  target: InquiryTargetSnapshot,
  ancestorRef: string,
  snapshots: readonly InquiryTargetSnapshot[],
): boolean {
  const targets = new Map(snapshots.map(item => [item.ref, item]));
  const visited = new Set<string>();
  let current: InquiryTargetSnapshot | undefined = target;
  while (current && current.topic === target.topic && !visited.has(current.ref)) {
    if (current.ref === ancestorRef) return true;
    visited.add(current.ref);
    current = current.parentRef ? targets.get(current.parentRef) : undefined;
  }
  return false;
}

export function currentInquiryTarget(messages: readonly AgentMessage[], operationId: string, includeCandidate = false) {
  for (const message of [...messages].reverse()) {
    if (message.role === "user") break;
    if (
      message.role !== "toolResult" ||
      !["metric_query", "metric_availability", "topic_query"].includes(message.toolName)
    )
      continue;
    const details = message.details as { inquiry_target_snapshot?: unknown; inquiry_target_candidate?: unknown } | undefined;
    const target = readInquiryTargetSnapshot(details?.inquiry_target_snapshot ?? (includeCandidate ? details?.inquiry_target_candidate : undefined));
    if (target?.operationId === operationId) return target;
  }
  return undefined;
}

/** 展示偏好和归因声明属于本轮，不继承历史查询的交付方式。 */
export function currentInquiryAnswerIntent(messages: readonly AgentMessage[], operationId: string) {
  const intent: {attributionRequest?: string; chartPreference?: "auto" | "none"} = {};
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" ||
        !["metric_query", "metric_availability", "topic_query"].includes(message.toolName)) continue;
    const receipt = message.details as {inquiry_attribution_request?: unknown; inquiry_chart_preference?: unknown;
      inquiry_target_snapshot?: unknown} | undefined;
    if (!receipt || readInquiryTargetSnapshot(receipt.inquiry_target_snapshot)?.operationId !== operationId) continue;
    if (typeof receipt.inquiry_attribution_request === "string") intent.attributionRequest ??= receipt.inquiry_attribution_request;
    const preference = receipt.inquiry_chart_preference;
    if (preference === "auto" || preference === "none") intent.chartPreference ??= preference;
  }
  return intent;
}

export function currentInquiryAttributionRequest(messages: readonly AgentMessage[], operationId: string): string | undefined {
  return currentInquiryAnswerIntent(messages, operationId).attributionRequest;
}

interface RequiredObservation {
  metric_code: string;
  aggregate?: boolean;
  ranking?: boolean;
  org_codes: string[];
  dates?: string[];
  comparisons?: Array<"mom" | "yoy" | "ytd">;
}

/** 普通回答与中断恢复共用已经接纳的范围，来源清单不拥有修改目标的权限。 */
export function inquiryDeliveryScope(coverage?: InquiryTargetCoverage, admission?: InquiryAdmission) {
  const required = coverage?.required_observations ?? admission?.targets.flatMap(target => {
    const org_codes = target.organizations?.codes;
    if (!org_codes?.length) return [];
    const dates = target.time?.dates ?? (target.time?.start && target.time.start === target.time.end ? [target.time.start] : []);
    return (target.metrics?.codes ?? []).map(metric_code => ({
      metric_code, org_codes, ...(dates.length ? {dates} : {}),
      ...(target.organizations?.scope || target.operation?.kind === "ranking" ? {aggregate: true} : {}),
      ...(target.operation && target.operation.kind !== "value" ? {ranking: true} : {}),
    }));
  });
  return required?.length ? {required_observations: required} : {};
}

export function inquiryTargetGaps(coverage?: InquiryTargetCoverage): string[] {
  if (!coverage?.missing_queries.length) return [];
  const missing = coverage.missing_queries.slice(0, 3).map(({org_name, time, metric_codes}) => {
    const period =
      time.date_selection === "latest_common" ? "截至" + time.anchor_date + "的最近共同统计日" :
      time.date_selection === "latest_snapshot" ? "截至" + time.anchor_date + "的最新可用数据" :
      time.dates?.join("、") ?? (time.start === time.end ? time.start : time.start + "至" + time.end);
    return org_name + "（" + period + (metric_codes?.length ? "，部分指标未完成" : "") + "）";
  });
  const remainder = coverage.missing_queries.length > missing.length
    ? "等" + coverage.missing_queries.length + "项" : "";
  return ["尚未完成" + missing.join("、") + remainder + "的查询，当前结果仅代表已查询部分。"];
}

export interface InquiryTargetCoverage {
  required_observations?: RequiredObservation[];
  target_ref: string;
  common_run_ref?: string;
  common_run_refs?: string[];
  requested_time: QueryDate;
  covered_org_codes: string[];
  missing_org_codes: string[];
  missing_org_names: string[];
  missing_queries: Array<{ org_code: string; org_name: string; metric_codes?: string[]; time: QueryDate }>;
  complete: boolean;
}

function collectExactDayFacts(
  byDay: Map<string, Map<string, Set<string>>>, day: string, evidence: AnalysisEvidence,
  orgs: string[], metrics: Set<string>,
): void {
  const observed = byDay.get(day) ?? new Map<string, Set<string>>();
  for (const fact of evidence.evidence_items ?? []) {
    if (fact.type !== "fact" || fact.role === "base" || fact.date !== day || !fact.org_code || !fact.metric_code ||
        !orgs.includes(fact.org_code) || !metrics.has(fact.metric_code) ||
        typeof fact.value !== "string" || !fact.value.trim() || !Number.isFinite(Number(fact.value))) continue;
    const codes = observed.get(fact.org_code) ?? new Set<string>();
    codes.add(fact.metric_code);
    observed.set(fact.org_code, codes);
  }
  byDay.set(day, observed);
}

function coversTargetPeriod(requested: QueryDate, executed: Partial<QueryDate>): boolean {
  if (executed.start !== requested.start || executed.end !== requested.end) return false;
  if (executed.date_selection !== requested.date_selection) {
    // 单日区间只有一个候选日，正式查询按当天精确取数即可完成该期间的查询。
    return requested.date_selection === "latest_in_range" && !requested.dates?.length &&
      executed.date_selection === "exact" && !!requested.start && requested.start === requested.end &&
      !executed.dates?.some(day => day !== requested.start);
  }
  return (!isLatestSelection(requested.date_selection) || executed.anchor_date === requested.anchor_date) &&
    JSON.stringify([...(executed.dates ?? [])].sort()) === JSON.stringify([...(requested.dates ?? [])].sort());
}

const sameMembers = (left: string[], right: string[]) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/** 单家排名的共同日由授权比较集合求交，不能从回执里多出的机构推断排名范围。 */
function rankingCohort(
  target: InquiryTargetSnapshot,
  origin: InquiryTargetSnapshot | undefined,
  receipt: AnalysisEvidence & InquirySourceContext,
): string | undefined {
  const focus = target.organizations;
  const scope = receipt.inquiry_scope;
  const steps = receipt.plan?.steps;
  const [code] = focus.codes;
  if (!code || focus.codes.length !== 1 || focus.scope || focus.unresolved_names?.length ||
      origin?.topic !== target.topic || !sameMembers(origin.organizations.codes, focus.codes) ||
      (receipt.scope_id && receipt.scope_id !== target.operationId) ||
      !steps?.length || !steps.every(step => step.method === "ranking") ||
      scope?.scope?.kind !== "authorized_cohort" || !scope.scope_fingerprint?.trim() ||
      scope.unresolved_names?.length || scope.codes.length < 2 || !scope.codes.includes(code) ||
      new Set(scope.codes).size !== scope.codes.length ||
      scope.scope.exclude_codes?.some(excluded => scope.codes.includes(excluded))) return;
  return scope.scope_fingerprint;
}

/** 查询准入与报告收尾共用实际执行覆盖，局部查询的目标快照不代表整个目标已查完。 */
export function inquiryTargetCoverage(
  messages: readonly AgentMessage[],
  target: InquiryTargetSnapshot,
): InquiryTargetCoverage {
  const covered = new Set<string>();
  const targetDates =
    target.time.date_selection === "exact" && target.time.dates?.length
      ? [...new Set(target.time.dates)].sort()
      : undefined;
  const coveredDates = new Map<string, Set<string>>();
  // 以机构、目标期间和指标记录实际执行缺口。其他指标成功不能覆盖缺口，同项补查成功才解除。
  const pending = new Map<string, {org: string; day: string; metric: string}>();
  const executed = new Set<string>();
  const comparisonKey = (code: string, period?: string) => JSON.stringify([code, period]);
  const primary = new Map<string, Set<"mom" | "yoy" | "ytd">>();
  const rankings = new Set<string>();
  const core = new Set<string>();
  const unbound = new Set<string>();
  const key = (org: string, day: string, metric: string, period?: string) =>
    JSON.stringify([org, day, metric, period]);
  function updateProgress(codes: string[], time: Partial<QueryDate>, completed: Iterable<string>, missing: string[],
    receipt?: AnalysisEvidence) {
    const days = targetDates
      ? time.date_selection === "exact" ? (time.dates ?? (time.start === time.end ? [time.start] : []))
          .filter((day): day is string => !!day && targetDates.includes(day)) : []
      : coversTargetPeriod(target.time, time) ? [""] : [];
    const keys: string[] = [];
    if (!days.length) return keys;
    const measures = new Map((receipt?.metric_descriptors ?? []).map(item => [item.code, item]));
    const steps = receipt?.plan?.steps ?? [];
    const providers = new Set(steps.flatMap(step => step.ranking_scope_step ? [step.ranking_scope_step] : []));
    for (const metric of completed) {
      const descriptor = measures.get(metric);
      const related = steps.filter(step => descriptor && step.metric_refs?.includes(descriptor.binding_ref));
      // 只有 compare 执行原值基期查询。其他方法中即便夹带 comparisons 也不是比较回执。
      const periods = related.flatMap(step => step.method === "compare" ? step.comparisons ?? [] : []);
      const ranking = related.some(step => step.method === "ranking" && !providers.has(step.id));
      if (receipt && !related.some(step => step.method === "filter")) {
        if (ranking) rankings.add(metric);
        const prior = primary.get(metric) ?? new Set<"mom" | "yoy" | "ytd">();
        for (const period of periods) prior.add(period);
        primary.set(metric, prior);
      }
      const period = descriptor?.comparison_period ?? formalDifferencePeriod(descriptor?.value_basis ?? undefined);
      const base = descriptor?.base_metric_code ?? descriptor?.source_amount_base_code;
      // 共同日与普通分批按同一套已执行坐标核对，不从描述中的基期推断已查询过原值。
      const register = (code: string, comparison?: string) => {
        keys.push(comparisonKey(code, comparison));
        for (const org of codes) for (const day of days) {
          const cell = key(org, day, code, comparison);
          executed.add(cell);
          pending.delete(cell);
        }
      };
      register(metric);
      if (ranking) register(metric, "ranking");
      for (const p of periods) register(metric, p);
      if (period && base) register(base, period);
    }
    for (const org of codes) for (const day of days) for (const metric of missing) {
      const cell = key(org, day, metric);
      if (!executed.has(cell)) pending.set(cell, {org, day, metric});
    }
    return keys;
  }
  const latest = target.time.date_selection === "latest_snapshot";
  const common = target.time.date_selection === "latest_common";
  const commonRuns: Array<{ref: string; keys: string[]; group?: string}> = [];
  const availability: unknown[] = [];
  const requiredMetrics = new Set<string>();
  const factsByDay = new Map<string, Map<string, Set<string>>>();
  const sameLatestTarget = (origin?: InquiryTargetSnapshot) => (latest || common) &&
    origin?.operationId === target.operationId && origin.ref === target.ref &&
    origin.time.date_selection === target.time.date_selection && origin.time.anchor_date === target.time.anchor_date;
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult") continue;
    if (!message.isError && message.toolName === "metric_availability" && (latest || common)) {
      const details = message.details as { status?: string; execution_turn_id?: string; inquiry_target_snapshot?: unknown;
        request?: { metric_codes?: string[] }; inquiry_scope_role?: string } | undefined;
      const origin = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
      if (details?.status === "succeeded" && !details.inquiry_scope_role && details.execution_turn_id === target.operationId &&
          sameLatestTarget(origin)) {
        if (latest) availability.push(details);
        for (const code of details.request?.metric_codes ?? []) requiredMetrics.add(code);
      }
      continue;
    }
    if (!["metric_query", "topic_query", "analysis_read"].includes(message.toolName)) continue;
    // 本轮回读已核验来源归属与权限；覆盖沿用原查询期间，不伪造新的执行身份。
    const reread = message.toolName === "analysis_read";
    const details = message.details as { inquiry_target_snapshot?: unknown; kind?: string;
      inquiry_scope?: ResolvedOrganizations; inquiry_date?: QueryDate; inquiry_scope_role?: string;
      query_progress?: {requested_metric_codes?: string[]; completed_metric_codes?: string[]; pending_metric_codes?: string[]} } | undefined;
    const containerTarget = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
    if (!reread && containerTarget?.ref !== target.ref)
      continue;
    if (message.toolName === "topic_query" && !details?.inquiry_scope_role && containerTarget?.operationId === target.operationId) {
      const topic = (message.details as {topic_execution?: {required_metric_codes?: string[]; unbound_metric_codes?: string[]}}).topic_execution;
      for (const code of topic?.required_metric_codes ?? []) core.add(code);
      for (const code of topic?.unbound_metric_codes ?? []) unbound.add(code);
    }
    if (details?.query_progress && details.inquiry_scope && details.inquiry_date && !details.inquiry_scope_role &&
        containerTarget?.operationId === target.operationId) {
      updateProgress(details.inquiry_scope.codes, details.inquiry_date,
        details.query_progress.completed_metric_codes ?? [], details.query_progress.pending_metric_codes ?? []);
    }
    if (message.isError) continue;
    if (message.toolName === "metric_query" && details?.kind === "semantic_results" && sameLatestTarget(containerTarget)) {
      // 失败或尚未执行的分批没有事实描述，仍属于本轮查询已声明的指标。
      for (const code of details.query_progress?.requested_metric_codes ?? []) requiredMetrics.add(code);
    }
    for (const evidence of businessEvidences(message.details)) {
      if (evidence.kind !== "analysis_evidence" || evidence.status !== "succeeded") continue;
      const receipt = evidence as AnalysisEvidence & {
        complete?: boolean;
        actual_dates?: string[];
        unavailable_target_metric_codes?: string[];
        catalog_service_metric_codes?: string[];
        inquiry_date?: QueryDate;
        inquiry_scope?: ResolvedOrganizations;
        inquiry_target_snapshot?: InquiryTargetSnapshot;
        inquiry_reuse_target_ref?: string;
      };
      const origin = readInquiryTargetSnapshot(receipt.inquiry_target_snapshot);
      if (
        !receipt.run_ref ||
        (reread
          ? receipt.result_reused !== true ||
            receipt.inquiry_scope_role === "reference" ||
            !origin || origin.topic !== target.topic ||
            (receipt.execution_turn_id ?? receipt.scope_id) !== origin.operationId ||
            (receipt.scope_id && receipt.scope_id !== origin.operationId) ||
            !receipt.inquiry_reuse_target_ref ||
            ![target.ref, target.parentRef].includes(receipt.inquiry_reuse_target_ref)
          : (receipt.execution_turn_id ?? receipt.scope_id) !== target.operationId)
      )
        continue;
      const time: Partial<QueryDate> = receipt.inquiry_date ?? {
        ...(receipt.date_selection ? { date_selection: receipt.date_selection } : {}),
        ...(receipt.requested_start ? { start: receipt.requested_start } : {}),
        ...(receipt.requested_end ? { end: receipt.requested_end } : {}),
        ...(receipt.checked_on ? { anchor_date: receipt.checked_on } : {}),
      };
      const codes = receipt.inquiry_scope?.codes ?? receipt.org_codes;
      if (receipt.inquiry_scope_role === "reference") continue;
      for (const code of receipt.unavailable_target_metric_codes ?? []) unbound.add(code);
      for (const code of receipt.catalog_service_metric_codes ?? []) unbound.add(code);
      const progress = queryExecutionProgress(receipt, (receipt.metric_descriptors ?? []).map(metric => metric.code));
      const keys = updateProgress(codes, time, progress.completed, progress.pending, receipt);
      if (progress.incomplete && !progress.completed.size) continue;
      if (common) {
        if (progress.incomplete) continue;
        const metrics = (receipt.metric_descriptors ?? []).map(metric => metric.code);
        for (const metric of metrics) requiredMetrics.add(metric);
        // 共同日由后端针对整组求交。局部查询即使都成功，也可能分别落在不同统计日。
        if (receipt.date_selection !== "latest_common" || time.date_selection !== "latest_common" ||
            time.anchor_date !== target.time.anchor_date || !metrics.length) continue;
        if (receipt.inquiry_scope && !sameMembers(codes, receipt.org_codes)) continue;
        const sameScope = sameMembers(receipt.org_codes, target.organizations.codes);
        const cohort = !sameScope && message.toolName === "metric_query" && sameLatestTarget(origin ?? containerTarget)
          ? rankingCohort(target, origin ?? containerTarget, receipt) : undefined;
        if (!sameScope && !cohort) continue;
        const dates = receipt.actual_dates ?? [];
        const day = dates.length === 1 && receipt.complete === true ? dates[0] : undefined;
        const observed = new Map<string, Map<string, Set<string>>>();
        if (day) collectExactDayFacts(observed, day, receipt, receipt.org_codes, new Set(metrics));
        const completeDay = day && receipt.org_codes.every(org => metrics.every(metric => observed.get(day)?.get(org)?.has(metric)));
        // 授权同业的完整空交集只交付本次缺口，不签发可合并的同日排名。
        if (cohort && (!completeDay || !isCalendarDate(day) || !time.anchor_date || day > time.anchor_date)
            && (dates.length || !verifiedCommonDateGaps({...receipt}))) continue;
        commonRuns.push({ref: receipt.run_ref, keys, ...(completeDay ? {group: JSON.stringify([day, cohort])} : {})});
        continue;
      }
      if (targetDates) {
        // 只累计明确日期集合中的 exact 请求，不把区间端点或最新日期当成完整日期覆盖。
        if (time.date_selection !== "exact") continue;
        const days = time.dates?.length
          ? time.dates
          : time.start && time.start === time.end
            ? [time.start]
            : [];
        for (const code of codes) {
          const seen = coveredDates.get(code) ?? new Set<string>();
          days.filter((day) => targetDates.includes(day)).forEach((day) => seen.add(day));
          coveredDates.set(code, seen);
          if (targetDates.every((day) => seen.has(day))) covered.add(code);
        }
        continue;
      }
      if (message.toolName === "metric_query" && sameLatestTarget(origin ?? containerTarget) &&
          (!receipt.scope_id || receipt.scope_id === target.operationId)) {
        const metrics = new Set((receipt.metric_descriptors ?? []).map(metric => metric.code));
        for (const code of metrics) requiredMetrics.add(code);
        if (receipt.complete === true && time.date_selection === "exact" && time.start && time.start === time.end &&
            (!time.dates?.length || time.dates.every(date => date === time.start)) &&
            codes?.length && codes.every(code => target.organizations.codes.includes(code))) {
          collectExactDayFacts(factsByDay, time.start, receipt, codes, metrics);
        }
      }
      if (!coversTargetPeriod(target.time, time)) continue;
      // 正常缺数也证明请求已执行，覆盖取自请求机构而非有值行。
      for (const code of codes) covered.add(code);
    }
  }
  // 全轮已声明的指标均须有同日实值，后续缩小探查范围不能抹去较早声明的指标。
  const declared = target.required_metrics;
  const metrics = declared?.length ? [...new Set(declared.map(item => item.metric_code))] :
    core.size ? [...core] : [...requiredMetrics];
  const orgs = target.organizations.codes, anchor = target.time.anchor_date;
  const requiredKeys = declared?.flatMap(item => [
    ...(item.ranking ? [comparisonKey(item.metric_code, "ranking")] : []),
    ...(item.comparisons?.length
      ? item.comparisons.map(period => comparisonKey(item.metric_code, period))
      : [comparisonKey(item.metric_code)]),
  ]) ?? metrics.map(code => comparisonKey(code));
  const commonRun = commonRuns.reverse().find(run => requiredKeys.every(key => run.keys.includes(key)));
  // 各子集的正式最近共同日相同，并且各机构各指标均有实值，则全组的最近共同日也是该日。
  // 选择同日完整来源，避免为已经证明的交集重新执行整批查询。
  const commonGroup = !commonRun ? [...new Set(commonRuns.flatMap(run => run.group ? [run.group] : []))].flatMap(key => {
    const group = commonRuns.filter(run => run.group === key);
    const codes = new Set(group.flatMap(run => run.keys));
    return requiredKeys.every(key => codes.has(key)) ? [group.map(run => run.ref)] : [];
  })[0] : undefined;
  if (commonRun || commonGroup?.length) for (const code of orgs) covered.add(code);
  for (const [day, observed] of factsByDay) {
    if (anchor && orgs.every(org => metrics.every(metric => observed.get(org)?.has(metric))) &&
        availability.some(item => isLatestRecordedDate(item, day, anchor, orgs, metrics))) {
      for (const code of orgs) {
        covered.add(code);
        for (const metric of metrics) executed.add(key(code, "", metric));
      }
      break;
    }
  }
  // 普通问数按目标逐格核对。独立补查、专题的非核心项和授权集合排名不扩张必答范围。
  const dates = targetDates ?? (target.time.date_selection === "exact" && target.time.start &&
    target.time.start === target.time.end ? [target.time.start] : undefined);
  const goals: Static<typeof boundMetrics> = declared ?? (core.size ? [...core] : [...primary.keys()]).map(metric_code => {
    const comparisons = [...(primary.get(metric_code) ?? [])];
    return {metric_code, ...(comparisons.length ? {comparisons} : {})};
  });
  const required: RequiredObservation[] = goals.map(item => ({
    metric_code: item.metric_code,
    org_codes: item.org_codes ?? orgs,
    ...(target.organizations.scope && !item.org_codes ? {aggregate: true} : {}),
    ...(item.ranking || rankings.has(item.metric_code) && !core.has(item.metric_code) ? {ranking: true} : {}),
    ...(dates?.length ? {dates} : {}),
    ...(item.comparisons?.length ? {comparisons: item.comparisons} : {}),
  }));
  const requiredFor = (metric: string, org: string) =>
    required.some(item => item.metric_code === metric && item.org_codes.includes(org));
  if (declared || core.size) {
    for (const [cell, item] of pending) if (!requiredFor(item.metric, item.org)) pending.delete(cell);
  }
  // 已授权的集合查询仍需覆盖必答指标，榜单展示则只要求实际入榜项。
  const unresolvedMetrics = new Set<string>();
  for (const {metric_code: metric, org_codes: codes, comparisons, ranking} of required) {
    if (common && !comparisons?.length && !ranking) continue;
    for (const org of codes) for (const day of targetDates ?? [""]) {
      const complete = (!ranking || executed.has(key(org, day, metric, "ranking"))) &&
        (comparisons?.length
          ? comparisons.every(period => executed.has(key(org, day, metric, period)))
          : executed.has(key(org, day, metric)));
      if (complete) continue;
      if (unbound.has(metric)) unresolvedMetrics.add(metric);
      else pending.set(key(org, day, metric), {org, day, metric});
    }
  }
  for (const {org, day} of pending.values()) {
    covered.delete(org);
    if (day) coveredDates.get(org)?.delete(day);
  }
  const unresolved = target.organizations.unresolved_names ?? [];
  const missingIndexes = target.organizations.codes.flatMap((code, index) =>
    covered.has(code) ? [] : [index],
  );
  return {
    target_ref: target.ref,
    ...(required.length ? {required_observations: required} : {}),
    ...(commonRun ? {common_run_ref: commonRun.ref} : {}),
    ...(commonGroup?.length ? {common_run_refs: commonGroup} : {}),
    requested_time: target.time,
    covered_org_codes: target.organizations.codes.filter((code) => covered.has(code)),
    missing_org_codes: missingIndexes.map((index) => target.organizations.codes[index]!),
    missing_org_names: [...new Set([...missingIndexes.map((index) => target.organizations.names[index]!), ...unresolved])],
    missing_queries: missingIndexes.map((index) => {
      const code = target.organizations.codes[index]!;
      const dates = targetDates?.filter((day) => !coveredDates.get(code)?.has(day));
      const metrics = [...new Set([...pending.values()].filter(item => item.org === code).map(item => item.metric))];
      return {
        org_code: code,
        org_name: target.organizations.names[index]!,
        ...(metrics.length ? {metric_codes: metrics} : {}),
        time: dates?.length
          ? { date_selection: "exact", start: dates[0]!, end: dates[dates.length - 1]!, dates }
          : target.time,
      };
    }),
    complete: missingIndexes.length === 0 && unresolved.length === 0 &&
      unresolvedMetrics.size === 0,
  };
}

interface TargetResolution {
  baseline?: InquiryTargetSnapshot | undefined;
  operationId: string;
  sourceQuestion: string;
  timeContract?: 2 | 3;
  resolveOrganizations(
    scope: "named" | "all_banks",
    names?: string[],
    excludeCodes?: string[],
  ): Promise<ResolvedOrganizations>;
  resolveTime(value: string, calendar?: DateModelValue): Promise<QueryDate>;
}
export async function resolveInquiryTarget(
  change: InquiryTargetChange,
  context: TargetResolution,
): Promise<InquiryTargetSnapshot> {
  const invalid = (message: string, stage: string): never => {
    throw new InquiryTargetError("INQUIRY_TARGET_INVALID", message, stage);
  };
  if (!Check(inquiryTargetChangeSchema, change))
    return invalid("目标变更格式不完整。", "target_schema");
  const hasTime = change.time !== undefined;
  const hasLegacyTime = change.date !== undefined || change.date_calendar !== undefined;
  if (hasLegacyTime && (hasTime || change.selection !== undefined))
    return invalid(
      "time/selection与旧date/date_calendar不能混填，请保留一个期间声明。",
      "target_time_contract",
    );
  if (context.timeContract !== undefined && hasLegacyTime)
    return invalid(
      "本轮期间须用time保留原表达及calendar换算；selection单独选择数据，不能以date跳过期间声明。",
      "target_time_contract",
    );
  if (change.time === null && change.selection !== "latest" && change.selection !== "latest_common")
    return invalid(
      "没有日历期间时可用time:null，并明确选择各自最新或最近共同日。",
      "target_time_selection",
    );
  if (change.date_calendar && !change.date)
    return invalid("日期换算须附带date原表达，不能独立改变目标期间。", "target_date_expression");
  const base = change.mode === "new" ? undefined : context.baseline;
  if (change.mode !== "new" && (!base || change.base_ref !== base.ref))
    throw new InquiryTargetError(
      "INQUIRY_TARGET_STALE",
      "请使用本轮参考资料中的目标引用，不从历史查询集合合并目标。",
    );
  // 只记录尚未满足的结构条件，补齐一项可继续；改写已有主题或日期不构成格式纠正。
  const invalidNewFields = [
    ...(change.base_ref ? ["base_ref"] : []),
    ...(!change.topic ? ["topic"] : []),
    ...(!hasTime && !change.date ? [context.timeContract !== undefined ? "time" : "date"] : []),
    ...(change.organizations?.mode !== "replace" ? ["organizations"] : []),
  ];
  if (change.mode === "new" && invalidNewFields.length)
    return invalid(
      "新目标须明确主题、机构和期间；存量会话没有目标时依据用户问题声明，不能自动把来源升级为目标。",
      `target_new:${invalidNewFields.join(",")}`,
    );
  if (
    change.mode === "continue" &&
    (change.topic || change.required_metrics || change.date || hasTime || change.selection || change.organization_alignment || change.organizations)
  )
    return invalid(
      "沿用目标不包含字段修改；有明确变化请使用update。",
      `target_continue:${[
        change.topic && "topic",
        change.required_metrics && "required_metrics",
        change.date && "date",
        hasTime && "time",
        change.selection && "selection",
        change.organization_alignment && "organization_alignment",
        change.organizations && "organizations",
      ]
        .filter(Boolean)
        .join(",")}`,
    );
  if (
    change.mode === "update" &&
    !change.topic &&
    !change.required_metrics &&
    !change.date &&
    !hasTime &&
    !change.selection &&
    !change.organization_alignment &&
    !change.organizations
  )
    return invalid("update须说明改变的字段；全部沿用时使用continue。", "target_update");
  const selection = change.organizations;
  if (
    selection &&
    ((selection.exclude_names?.length && (selection.scope !== "all_banks" || selection.mode !== "replace")) ||
      (selection.scope === "named" && !selection.names?.length) ||
      (selection.scope === "all_banks" && selection.names?.length))
  )
    return invalid(
      "named须明确机构；all_banks不混入手写机构清单。",
      `target_organizations:${selection.scope}`,
    );
  if (
    selection?.mode === "add" &&
    (!base || selection.scope !== "named" || base.organizations.scope)
  )
    return invalid(
      "追加比较用于明确机构集合；改变动态机构范围时请完整替换范围。",
      "target_organizations_add",
    );
  const prior = base?.organizations;
  let excludeCodes = !selection && prior?.scope?.kind === "authorized_cohort" ? prior.scope.exclude_codes : undefined;
  if (selection?.exclude_names?.length) {
    const exclusions = await context.resolveOrganizations("named", selection.exclude_names);
    if (!exclusions.codes.length || exclusions.unresolved_names?.length)
      throw new InquiryTargetError("ANALYSIS_SCOPE_UNRESOLVED", "待排除机构未能完整确认，请核对机构名称。",
        undefined, {status: "needs_confirmation", unresolved_names: exclusions.unresolved_names});
    excludeCodes = exclusions.codes;
  }
  const priorPending = prior?.unresolved_names ?? [];
  // 同轮目标固定；下一轮沿用时同时重验未决名称，允许目录恢复后补全原对象。
  const recheckPending = !selection && base?.operationId !== context.operationId && priorPending.length > 0;
  const allBanks = selection ? selection.scope === "all_banks" : prior?.scope?.kind === "authorized_cohort";
  const names = selection?.names ?? (prior && recheckPending ? [...new Set([...prior.codes, ...priorPending])] : prior?.codes);
  const selected = excludeCodes?.length
    ? await context.resolveOrganizations("all_banks", undefined, excludeCodes)
    : await context.resolveOrganizations(allBanks ? "all_banks" : "named", allBanks ? undefined : names);
  if (!selected?.codes.length)
    return invalid("机构尚未解析，不能创建查询目标。", "target_organizations_empty");
  // 原已核实的机构须全部保留；先前未定的名称可由本轮授权目录补全。
  if (!selection && prior && !prior.scope && (
    prior.codes.some(code => !selected.codes.includes(code)) ||
    (!recheckPending && !sameMembers(selected.codes, prior.codes))
  ))
    throw new InquiryTargetError(
      "INQUIRY_TARGET_SCOPE_CHANGED",
      "原目标机构未能完整重新核验，不能缩小或替换后继续。",
    );
  let pending: string[] = [];
  if (selection?.mode === "add") pending = priorPending.filter(name => !selection.names?.includes(name));
  else if (!selection && !recheckPending) pending = priorPending;
  const unresolved = [...new Set([...pending, ...(selected.unresolved_names ?? [])])];
  let organizations = selected;
  if (selection?.mode === "add" && prior) {
    // 追加前重验原对象，旧快照不提供当前访问许可。
    const checked = await context.resolveOrganizations("named", prior.codes);
    if (!sameMembers(checked.codes, prior.codes))
      throw new InquiryTargetError(
        "INQUIRY_TARGET_SCOPE_CHANGED",
        "原比较对象未能完整重新核验，不能仅保留新机构继续。",
      );
    const members = new Map(checked.codes.map((code, index) => [code, checked.names[index]!]));
    selected.codes.forEach((code, index) => members.set(code, selected.names[index]!));
    organizations = { codes: [...members.keys()], names: [...members.values()] };
  }
  if (unresolved.length) organizations = { ...organizations, unresolved_names: unresolved };
  let time = hasTime
    ? await context.resolveTime(change.time?.expression ?? "latest", change.time?.calendar)
    : change.date
      ? await context.resolveTime(change.date, change.date_calendar)
      : structuredClone(base!.time);
  const strategy = change.selection;
  if (strategy) {
    const selection = strategy === "latest" ? "latest_snapshot" : strategy;
    // 跨轮重新取最新应使用本轮业务日，之前的锚点仅属于原查询。
    if (context.timeContract === 3 && base && base.operationId !== context.operationId &&
        !hasTime && !change.date && isLatestSelection(time.date_selection) && isLatestSelection(selection)) {
      time = await context.resolveTime("latest");
    }
    if (isLatestSelection(selection) !== isLatestSelection(time.date_selection))
      return invalid(
        "取数策略与原期间冲突：限定期间不能改用全局latest，期间内取最新用latest_in_range。",
        "target_time_selection",
      );
    if (
      (strategy === "exact" && time.start !== time.end && !time.dates?.length) ||
      (time.dates?.length && strategy !== "exact")
    )
      return invalid(
        "取数策略不能缩小连续期间为单日，也不能将明确离散日期扩张成区间。",
        "target_time_selection",
      );
    time = { ...time, date_selection: selection };
  }
  const alignment = change.organization_alignment ?? base?.time.organization_alignment;
  if (change.organization_alignment && strategy === "latest_common")
    return invalid("整组共同日与分别取值或逐指标对齐互斥，请选择本轮日期要求。", "target_time_selection");
  if (change.organization_alignment && time.date_selection === "latest_common")
    time = { ...time, date_selection: "latest_snapshot" };
  if (change.organization_alignment && base && base.operationId !== context.operationId && !hasTime &&
      !change.date && !strategy && isLatestSelection(time.date_selection))
    time = await context.resolveTime("latest");
  if (alignment && time.date_selection !== "latest_common")
    time = { ...time, organization_alignment: alignment };
  const timeRequest = hasTime
    ? change.time
    : change.date
      ? {
          expression: change.date,
          ...(change.date_calendar ? { calendar: change.date_calendar } : {}),
        }
      : base?.time_request;
  // 已确认的机构范围只可收窄。机构别名由同一个有权限的目录解析，不能从题面猜配对。
  let required = base && (!change.topic || change.topic === base.topic) ? base.required_metrics : undefined;
  if (change.required_metrics) {
    required = [];
    const resolvedSubsets = new Map<string, string[]>();
    for (const {org_names, ...measure} of change.required_metrics) {
      if (!org_names) {
        required.push(measure);
        continue;
      }
      const key = JSON.stringify([...org_names].sort());
      let codes = resolvedSubsets.get(key);
      if (!codes) {
        const subset = await context.resolveOrganizations("named", org_names);
        if (!subset.codes.length || subset.unresolved_names?.length ||
            subset.codes.some(code => !organizations.codes.includes(code)))
          return invalid("必答指标的机构须在已核实的目标范围内。", "target_required_metrics");
        codes = subset.codes;
        resolvedSubsets.set(key, codes);
      }
      required.push({...measure, org_codes: codes});
    }
  }
  if (required?.length && (required.some(item => item.org_codes?.some(code => !organizations.codes.includes(code)))
    || organizations.codes.some(code => !required.some(item => !item.org_codes || item.org_codes.includes(code)))))
    return invalid("目标机构与逐项指标范围不一致，请确认各机构所问指标。", "target_required_metrics");
  const analysisQuestion = base && (!change.topic || change.topic === base.topic)
    ? base.analysisQuestion ?? base.sourceQuestion
    : undefined;
  return {
    version: 1,
    ref: `target:${context.operationId}`,
    operationId: context.operationId,
    sourceQuestion: context.sourceQuestion,
    ...(analysisQuestion ? { analysisQuestion } : {}),
    topic: change.topic ?? base!.topic,
    ...(required?.length ? {required_metrics: required} : {}),
    organizations,
    time,
    ...(timeRequest !== undefined ? { time_request: structuredClone(timeRequest) } : {}),
    ...(base ? { parentRef: base.ref } : {}),
  };
}
