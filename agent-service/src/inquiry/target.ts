import { hasInputEvidence } from "../business-context/inputEvidence.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ResolvedOrganizations } from "../business-context/types.js";
import { sourceConditions, uniformQueryDate, type QueryDate } from "./sourceConditions.js";
import { availabilityScopeKey, isLatestRecordedDate } from "./availabilityReuse.js";
import { queryIdentity } from "./queryIdentity.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { queryResultStatus } from "../queryResultStatus.js";
import { isCalendarDate } from "../tools/shared.js";
import { businessEvidences } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import type { DateModelValue } from "../business-context/types.js";
import { currentTurnMessages } from "../tools/turnContract.js";

const calendarRange = Type.Object(
  {
    start: Type.String({ minLength: 1, maxLength: 64 }),
    end: Type.String({ minLength: 1, maxLength: 64 }),
    dates: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        maxItems: 100,
        description: "仅明确指定各月末或并列日期时逐一列出YYYY-MM-DD，首尾须等于start和end。普通月度走势只填起止，不列dates。月内最后有数日不能替代自然月末。",
      }),
    ),
  },
  {
    additionalProperties: false,
    description: "指定起止日的连续期间或并列日期，使用YYYY-MM-DD。",
  },
);

const calendarUnit = Type.Union((["day", "week", "month", "quarter", "year"] as const).map(unit => Type.Literal(unit)));
const calendarWindow = Type.Object({
  unit: calendarUnit,
  count: Type.Integer({minimum:1, maximum:3660}),
  end: Type.Optional(Type.String({pattern:"^\\d{4}-\\d{2}-\\d{2}$", description:"仅用户指定截止日时填写，默认业务日。"})),
  include_current: Type.Optional(Type.Boolean({description:"默认含截止日所在周期，排除此周期才填false，截止日为期末也遵循此规则。"})),
}, {additionalProperties:false, description:"相对时间用自然周期数量，周从周一开始，半年为6个月。"});
const calendarShift = Type.Object({
  unit: calendarUnit, shift: Type.Integer({minimum:-3660, maximum:3660}),
}, {additionalProperties:false, description:"平移上轮已确认期间，向前为负，向后为正，不能为0。"});
export const inquiryDateCalendarSchema = Type.Union([calendarRange, calendarWindow, calendarShift]);

/** 失败轮可能只留下模型原始提案。只识别平移操作，不从提案读取基期或授权对象。 */
export function hasCalendarShift(args: Record<string, unknown>) {
  const change = args.target_change as {time?: unknown} | undefined;
  const time = change?.time ?? args.time;
  const calendar = (time as {calendar?: unknown} | undefined)?.calendar ?? args.date_calendar ?? time;
  return Check(calendarShift, calendar) && calendar.shift !== 0;
}

const monthCount = Type.Integer({minimum: 1, maximum: 36, description: "含截止月在内的自然月数"});
const yearWindow = Type.Union([
  Type.Literal("current_year", {description: "今年年初至今年最新有值日"}),
  Type.Literal("latest_year", {description: "最新有值日所在年年初至该日"}),
]);
const trendMonths = Type.Union([monthCount, yearWindow]);
const timeRequestSchema = Type.Union([
  Type.Object({months: trendMonths}, {additionalProperties: false}),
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
export const inquirySummaryOnlySchema = Type.Optional(Type.Boolean({
  description: "仅本轮用户明确要求只报汇总、不列机构名称或明细时填 true。只影响展示，不改变取数权限或统计范围。",
}));
export const inquiryTargetChangeSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal("new"), Type.Literal("update"), Type.Literal("continue")]),
    base_ref: Type.Optional(Type.String({ minLength: 1 })),
    attribution_request: attributionRequestSchema,
    summary_only: inquirySummaryOnlySchema,
    chart_preference: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("none")], {
      description: "本轮交付是否允许配图。按用户表达判断，仅需文字或表格时选none，允许配图时选auto。只决定本轮展示形式。",
    })),
    attribution_refs: Type.Optional(Type.Array(Type.String({minLength: 1}), {
      maxItems: 12, uniqueItems: true,
      description: "可选。沿用上轮变化时选 comparison_conclusions 的 ref，绑定其机构、实际日期和期间。自行选择指标分析可省略。",
    })),
    attribution_selection: Type.Optional(Type.Union([Type.Literal("selected"), Type.Literal("inherit")], {
      description: "默认只解释已选结论。inherit 同时沿用相同指标、机构、统计日的其他同向期间。",
    })),
    topic: Type.Optional(Type.String({
      minLength: 1, maxLength: 500,
      description: "所问指标和分析目标。机构和统计期由各自字段保存，只换机构或日期时不改写topic。",
    })),
    organizations: Type.Optional(
      Type.Object(
        {
          mode: Type.Union([Type.Literal("replace"), Type.Literal("add"), Type.Literal("remove"), Type.Literal("resolve_pending")],
            {description: "整体替换或仅看指定机构用replace，追加用add，剔除已确认成员用remove，补充唯一待确认机构用resolve_pending。"}),
          require_complete: Type.Optional(Type.Boolean({
            description: "合计、均值、份额、整组比较等必须覆盖完整集合的结论填true。仅逐家独立取值可填false。",
          })),
          scope: Type.Union([Type.Literal("named"), Type.Literal("all_banks")]),
          group_ref: Type.Optional(Type.String({minLength: 1, maxLength: 100,
            description: "用户明确指定历史集合时用organization_sets的ref或answer_groups的group_ref，mode=replace、scope=named，省略names。"})),
          exclude_names: Type.Optional({
            ...names,
            description: "授权农商行集合需要扣除的机构名称或编码。仅限all_banks替换，由正式目录及当前权限核验后排除。",
          }),
          names: Type.Optional({
            ...names, minItems: 0,
            description: "named提供完整名单或group_ref之一；all_banks省略名单，由服务端展开有权机构集合。",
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
            "最近有数或最近可比期用latest，按指标对齐同日有效样本。明确要求全部机构和指标均有值才用latest_common。限定期间取最新用latest_in_range。其余按期间自动选择。",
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

// 只向新问数展示当前写法。旧请求、历史快照和内部工具仍使用上面的完整执行契约。
const targetFields = Type.Omit(inquiryTargetChangeSchema, ["date", "date_calendar", "time", "selection"]);
const {start, end, dates} = calendarRange.properties;
const periodFields = {
  expression: Type.String({minLength: 1, maxLength: 200, description: "用户或已确认上下文中的完整期间原话，保留截至日。"}),
  calendar: Type.Optional(Type.Union([
    calendarWindow, calendarShift,
    Type.Object({start, end}, {additionalProperties: false, description: "连续期间或指定单日（起止相同）。"}),
    Type.Object({dates: Type.Array(dates.items, {minItems: 2, maxItems: 100})},
      {additionalProperties: false, description: "明确指定多个日期或各月末时列出日期。"}),
  ], {description: "按语义直接提交换算。相对期间优先用unit和count，日期用YYYY-MM-DD。"})),
};
const inheritedTime = Type.Literal("inherit", {description: "沿用已确认的固定期间或上轮唯一核实的实际统计日，不重新取最新。"});
export const modelTopicTime = Type.Union([
  Type.Literal("latest"), Type.Literal("latest_common"), inheritedTime,
  Type.Object(periodFields, {additionalProperties:false}),
], {description:"具体期间用expression和calendar。最近有数用latest，明确全部同日有数用latest_common。"});
export const monthWindow = Type.Object({
  months: monthCount,
  end: Type.Optional(Type.String({pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "仅指定固定截止日时填 YYYY-MM-DD"})),
}, {additionalProperties: false, description: "按最新有值日往前看若干月的趋势只填月数，截止日由系统核实。"});
export const modelTargetChange = (canInheritTime: boolean) => Type.Object({
  ...targetFields.properties,
  time: Type.Optional(Type.Union([
    Type.Literal("latest", {description: "最近有数或最近可比期，排名按同日有效样本。"}),
    Type.Literal("latest_common", {description: "明确要求全部机构、全部指标均有值的最近共同日。"}),
    ...(canInheritTime ? [inheritedTime] : []),
    monthWindow,
    Type.Object({months: yearWindow}, {additionalProperties: false}),
    Type.Object({
      ...periodFields,
      selection: Type.Optional(Type.Union([Type.Literal("latest_in_range"), Type.Literal("all_in_range")],
        {description: "仅限明确要求区间内最新或全部记录。"})),
    }, {additionalProperties: false}),
  ])),
}, {
  additionalProperties: false,
  description: "独立问题用new，声明topic、organizations和time。追问沿用原机构换主题或写报告用update、base_ref和新topic，省略organizations。换机构时在update内声明organizations；上轮按最新取数时还须用time明确原统计日或最新策略。沿用全部命中机构用{mode:'replace',scope:'named',group_ref:上轮分组引用}，具名比较改传names完整名单，省略外层scope和org_names。add只追加到base_ref，不包含上轮另行回读的机构。全部条件不变才用continue。同目标补查省略target_change。",
});

/** 目标来自显式变更声明；查询、补查和报告的来源集合不具有目标更新权。 */
export interface InquiryTargetSnapshot {
  version: 1;
  ref: string;
  operationId: string;
  sourceQuestion: string;
  analysisQuestion?: string;
  topic: string;
  organizations: ResolvedOrganizations;
  time: QueryDate;
  time_request?: Static<typeof timeRequestSchema>;
  parentRef?: string;
}
export interface InquiryTargetContext {
  version: 1;
  baseline?: InquiryTargetSnapshot;
  baseline_day?: string;
  time_contract?: 2 | 3;
}
export class InquiryTargetError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly validationStage?: string,
    readonly resolution?: unknown,
    readonly resolvedTimeHint?: string,
  ) {
    super(message);
    this.name = "InquiryTargetError";
  }
}
// 旧会话的比较期声明只供回读时核验归属，不作为新一轮的取数要求。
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

const snapshotSchema = Type.Object(
  {
    version: Type.Literal(1),
    ref: Type.String({ minLength: 1 }),
    operationId: Type.String({ minLength: 1 }),
    sourceQuestion: Type.String(),
    required_metrics: Type.Optional(boundMetrics),
    trend_window: Type.Optional(Type.Union([monthCount, Type.Literal("year_to_date")])),
    analysisQuestion: Type.Optional(Type.String()),
    topic: Type.String({ minLength: 1 }),
    parentRef: Type.Optional(Type.String({ minLength: 1 })),
    organizations: Type.Object({
      // 动态目录成员不是模型输入。允许同名不同码及超过单次点名上限的正式集合。
      codes: Type.Array(names.items, {minItems:1, uniqueItems:true}),
      names: Type.Array(names.items, {minItems:1}),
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
      scope_gap: Type.Optional(Type.String({minLength: 1})),
      scope_gap_org_codes: Type.Optional(Type.Array(names.items,{uniqueItems:true})),
      require_complete: Type.Optional(Type.Boolean()),
      unresolved_names: Type.Optional(names),
    }),
    time_request: Type.Optional(timeRequestSchema),
    time: Type.Object({
      date_selection: Type.String({ minLength: 1 }),
      start: Type.Optional(Type.String()),
      end: Type.Optional(Type.String()),
      dates: Type.Optional(Type.Array(Type.String())),
      anchor_date: Type.Optional(Type.String()),
      trend_months: Type.Optional(trendMonths),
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
  if (value.trend_window !== undefined && (time.date_selection !== "latest_snapshot" || time.trend_months !== undefined)) return;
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
  const snapshot = structuredClone(value);
  // 旧协议的年内趋势以最新有值日为界，不能按当前自然年截断或退化为单日查询。
  if (snapshot.trend_window !== undefined) {
    snapshot.time.trend_months = snapshot.trend_window === "year_to_date" ? "latest_year" : snapshot.trend_window;
    delete snapshot.trend_window;
  }
  return snapshot;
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

export function currentInquiryTarget(messages: readonly AgentMessage[], operationId: string) {
  for (const message of [...messages].reverse()) {
    if (message.role === "user") break;
    if (
      message.role !== "toolResult" ||
      !["metric_query", "metric_availability", "topic_query"].includes(message.toolName)
    )
      continue;
    const details = message.details as { inquiry_target_snapshot?: unknown } | undefined;
    const target = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
    if (target?.operationId === operationId) return target;
  }
  return undefined;
}

/** 展示偏好和归因声明属于本轮，不继承历史查询的交付方式。 */
export function currentInquiryAnswerIntent(messages: readonly AgentMessage[], operationId: string) {
  const intent: {attributionRequest?: string; chartPreference?: "auto" | "none"; summaryOnly?: true} = {};
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" ||
        !["metric_query", "metric_availability", "topic_query", "analysis_read"].includes(message.toolName)) continue;
    const receipt = message.details as {inquiry_attribution_request?: unknown; inquiry_chart_preference?: unknown;
      inquiry_target_snapshot?: unknown; inquiry_summary_only?: unknown} | undefined;
    // 历史回读携带旧来源，但展示偏好只能由本轮工具声明。首次失败后更正参数也要延续。
    if (receipt?.inquiry_summary_only === true) intent.summaryOnly = true;
    if (!receipt || message.toolName === "analysis_read" ||
        readInquiryTargetSnapshot(receipt.inquiry_target_snapshot)?.operationId !== operationId) continue;
    if (typeof receipt.inquiry_attribution_request === "string") intent.attributionRequest ??= receipt.inquiry_attribution_request;
    const preference = receipt.inquiry_chart_preference;
    if (preference === "auto" || preference === "none") intent.chartPreference ??= preference;
  }
  return intent;
}

export function currentInquiryAttributionRequest(messages: readonly AgentMessage[], operationId: string): string | undefined {
  return currentInquiryAnswerIntent(messages, operationId).attributionRequest;
}

export interface InquiryTargetCoverage {
  target_ref: string;
  common_run_ref?: string;
  common_run_refs?: string[];
  requested_time: QueryDate;
  covered_org_codes: string[];
  missing_org_codes: string[];
  missing_org_names: string[];
  missing_queries: Array<{ org_code: string; org_name: string; time: QueryDate }>;
  complete: boolean;
}

function collectExactDayFacts(
  byDay: Map<string, Map<string, Set<string>>>, day: string, evidence: AnalysisEvidence,
  orgs: string[], metrics: Set<string>,
): void {
  const observed = byDay.get(day) ?? new Map<string, Set<string>>();
  for (const fact of evidence.evidence_items ?? []) {
    if (fact.type !== "fact" || fact.date !== day || !fact.org_code || !fact.metric_code ||
        !orgs.includes(fact.org_code) || !metrics.has(fact.metric_code) ||
        typeof fact.value !== "string" || !fact.value.trim() || !Number.isFinite(Number(fact.value))) continue;
    const codes = observed.get(fact.org_code) ?? new Set<string>();
    codes.add(fact.metric_code);
    observed.set(fact.org_code, codes);
  }
  byDay.set(day, observed);
}

export function hasExactDayFacts(evidence: AnalysisEvidence, day: string, orgs: string[], metrics: string[]): boolean {
  const observed = new Map<string, Map<string, Set<string>>>();
  collectExactDayFacts(observed, day, evidence, orgs, new Set(metrics));
  return orgs.length > 0 && metrics.length > 0 &&
    orgs.every(org => metrics.every(metric => observed.get(day)?.get(org)?.has(metric)));
}

export function coversTargetPeriod(requested: QueryDate, executed: Partial<QueryDate>, referenceOnly: boolean): boolean {
  if (executed.start !== requested.start || executed.end !== requested.end ||
      executed.trend_months !== requested.trend_months) return false;
  if (executed.date_selection !== requested.date_selection) {
    // 单日区间只有一个候选日，正式查询按当天精确取数即可完成该期间的查询。
    return !referenceOnly && requested.date_selection === "latest_in_range" && !requested.dates?.length &&
      executed.date_selection === "exact" && !!requested.start && requested.start === requested.end &&
      !executed.dates?.some(day => day !== requested.start);
  }
  return (!isLatestSelection(requested.date_selection) || executed.anchor_date === requested.anchor_date) &&
    JSON.stringify([...(executed.dates ?? [])].sort()) === JSON.stringify([...(requested.dates ?? [])].sort());
}

/** 参与取数的所有机构须与执行器回执一致，不能用目标快照覆盖实际对象。 */
export function evidenceMatchesOrganizations(receipt: AnalysisEvidence, expected: string[]) {
  const actual = receipt.org_codes;
  if (!Array.isArray(actual) || !actual.length || actual.length !== expected.length ||
      new Set(actual).size !== actual.length || expected.some(code => !actual.includes(code))) return false;
  // 正常缺数允许成员没有事实，反向则不允许出现请求之外的机构。
  return (receipt.evidence_items ?? []).every(item =>
    item.org_code === undefined || item.org_code === null || actual.includes(item.org_code));
}

/** 查询准入与报告收尾共用实际执行覆盖，局部查询的目标快照不代表整个目标已查完。 */
export function inquiryTargetCoverage(
  messages: readonly AgentMessage[],
  target: InquiryTargetSnapshot,
  request?: AskMetricRequestContext,
): InquiryTargetCoverage {
  const covered = new Set<string>();
  const targetDates =
    target.time.date_selection === "exact" && target.time.dates?.length
      ? [...new Set(target.time.dates)].sort()
      : undefined;
  const coveredDates = new Map<string, Set<string>>();
  const latest = target.time.date_selection === "latest_snapshot" && !target.time.trend_months;
  const common = target.time.date_selection === "latest_common";
  const commonRuns: Array<{ref: string; metrics: string[]; day?: string}> = [];
  const availability: unknown[] = [];
  const singleDay = target.time.date_selection === "exact" && !targetDates && target.time.start === target.time.end
    ? target.time.start : undefined;
  const probes = new Map<string | undefined, string[]>();
  const observedMetrics = new Set<string>();
  const observations = new Map<string, {
    scope: ResolvedOrganizations;
    bindings: Map<string, string>;
    sources: AnalysisEvidence[];
  }>();
  const requiredMetrics = new Set<string>();
  const factsByDay = new Map<string, Map<string, Set<string>>>();
  const sameTarget = (origin?: InquiryTargetSnapshot) =>
    origin?.operationId === target.operationId && origin.ref === target.ref &&
    (singleDay ? coversTargetPeriod(target.time, origin.time, false) :
      (latest || common) && origin.time.date_selection === target.time.date_selection && origin.time.anchor_date === target.time.anchor_date);
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || message.isError) continue;
    if (message.toolName === "metric_availability" && (latest || common || singleDay)) {
      const details = message.details as { status?: string; execution_turn_id?: string; inquiry_target_snapshot?: unknown;
        request?: { metric_codes?: string[] }; inquiry_scope_role?: string; availability_scope_key?: string } | undefined;
      const origin = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
      if (details?.status === "succeeded" && !details.inquiry_scope_role && details.execution_turn_id === target.operationId &&
          sameTarget(origin)) {
        if (latest) availability.push(details);
        if (singleDay) probes.set(details.availability_scope_key, details.request?.metric_codes ?? []);
        for (const code of details.request?.metric_codes ?? []) requiredMetrics.add(code);
      }
      continue;
    }
    if (!["metric_query", "topic_query", "analysis_read"].includes(message.toolName)) continue;
    // 本轮回读已核验来源归属与权限；覆盖沿用原查询期间，不伪造新的执行身份。
    const reread = message.toolName === "analysis_read";
    const details = message.details as { inquiry_target_snapshot?: unknown; kind?: string;
      query_progress?: {requested_metric_codes?: string[]} } | undefined;
    const containerTarget = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
    if (!reread && containerTarget?.ref !== target.ref)
      continue;
    if (message.toolName === "metric_query" && details?.kind === "semantic_results" && sameTarget(containerTarget)) {
      // 失败或尚未执行的分批没有事实描述，仍属于本轮查询已声明的指标。
      for (const code of details.query_progress?.requested_metric_codes ?? []) requiredMetrics.add(code);
    }
    for (const evidence of businessEvidences(message.details)) {
      if (evidence.kind !== "analysis_evidence" || evidence.status !== "succeeded") continue;
      const receipt = evidence as AnalysisEvidence & {
        complete?: boolean;
        actual_dates?: string[];
        inquiry_date?: QueryDate;
        inquiry_scope?: ResolvedOrganizations;
        inquiry_target_snapshot?: InquiryTargetSnapshot;
        inquiry_reuse_target_ref?: string;
        resolved_query_key?: string;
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
      if (!evidenceMatchesOrganizations(receipt, codes)) continue;
      if (common) {
        if (receipt.inquiry_scope_role === "reference") continue;
        const metrics = (receipt.metric_descriptors ?? []).map(metric => metric.code);
        for (const metric of metrics) requiredMetrics.add(metric);
        // 共同日由后端针对整组求交。局部查询即使都成功，也可能分别落在不同统计日。
        if (receipt.date_selection === "latest_common" && time.date_selection === "latest_common" &&
            time.anchor_date === target.time.anchor_date && metrics.length &&
            receipt.org_codes.length === target.organizations.codes.length &&
            target.organizations.codes.every(code => receipt.org_codes.includes(code))) {
          const dates = receipt.actual_dates ?? [];
          const day = dates.length === 1 && receipt.complete === true ? dates[0] : undefined;
          const completeDay = day && hasExactDayFacts(receipt, day, target.organizations.codes, metrics);
          commonRuns.push({ref: receipt.run_ref, metrics, ...(completeDay ? {day} : {})});
        }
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
      const primary = message.toolName === "metric_query" && sameTarget(origin ?? containerTarget) &&
        !receipt.inquiry_scope_role && (!receipt.scope_id || receipt.scope_id === target.operationId);
      if (primary && singleDay && request && !receipt.result_reused && time.date_selection === "latest_snapshot" &&
          receipt.plan?.steps.length && receipt.plan.steps.every(step => step.method === "observe")) {
        const observed = new Set((receipt.metric_descriptors ?? []).map(metric => metric.code));
        for (const code of observed) observedMetrics.add(code);
        const scope = receipt.inquiry_scope;
        if (!observed.size || !scope || scope.unresolved_names?.length || receipt.complete !== true || !receipt.resolved_query_key ||
            queryResultStatus(receipt).status !== "completed") continue;
        const actual = uniformQueryDate(sourceConditions(receipt), observed);
        if (!actual || !coversTargetPeriod(target.time, actual, false)) continue;
        const bindings = receipt.metric_descriptors.map(metric => metric.binding_ref);
        const planned = new Set(receipt.plan.steps.flatMap(step => step.metric_refs));
        if (planned.size !== bindings.length || new Set(bindings).size !== planned.size ||
            !bindings.every(ref => ref && planned.has(ref)) ||
            queryIdentity(request, bindings, scope, actual, {method: "observe"}) !== receipt.resolved_query_key) continue;
        const key = availabilityScopeKey(request, [], scope);
        const group = observations.get(key) ?? {scope, bindings: new Map<string, string>(), sources: []};
        for (const metric of receipt.metric_descriptors) group.bindings.set(metric.code, metric.binding_ref);
        group.sources.push(receipt);
        observations.set(key, group);
      }
      if (primary && latest) {
        const metrics = new Set((receipt.metric_descriptors ?? []).map(metric => metric.code));
        for (const code of metrics) requiredMetrics.add(code);
        if (receipt.complete === true && time.date_selection === "exact" && time.start && time.start === time.end &&
            (!time.dates?.length || time.dates.every(date => date === time.start)) &&
            codes?.length && codes.every(code => target.organizations.codes.includes(code))) {
          collectExactDayFacts(factsByDay, time.start, receipt, codes, metrics);
        }
      }
      if (!coversTargetPeriod(target.time, time, receipt.inquiry_scope_role === "reference")) continue;
      // 正常缺数也证明请求已执行，覆盖取自请求机构而非有值行。
      for (const code of codes) covered.add(code);
    }
  }
  // 日期探查与正式取数可以分批。按原探查的指标组合核对签名，事实仍逐机构、逐指标累计。
  if (singleDay && request && observations.size) {
    if (!probes.size) for (const code of observedMetrics) requiredMetrics.add(code);
    for (const [key, {scope, bindings, sources}] of observations) {
      const expected = probes.size ? {...target.organizations, codes: scope.codes} : target.organizations;
      if (!scope.codes.every(code => target.organizations.codes.includes(code)) ||
          key !== availabilityScopeKey(request, [], expected)) continue;
      const verified = new Set<string>();
      for (const [signature, codes] of probes) {
        const refs = codes.flatMap(code => bindings.get(code) ?? []);
        if (refs.length === codes.length && availabilityScopeKey(request, refs, scope) === signature)
          for (const code of codes) verified.add(code);
      }
      for (const source of sources) {
        const codes = new Set(source.metric_descriptors.filter(metric => !probes.size ||
          (verified.has(metric.code) && bindings.get(metric.code) === metric.binding_ref)).map(metric => metric.code));
        collectExactDayFacts(factsByDay, singleDay, source, scope.codes, codes);
      }
    }
  }
  // 全轮已声明的指标均须有同日实值，后续缩小探查范围不能抹去较早声明的指标。
  const metrics = [...requiredMetrics], orgs = target.organizations.codes, anchor = target.time.anchor_date;
  const commonRun = commonRuns.reverse().find(run => metrics.every(metric => run.metrics.includes(metric)));
  // 各子集的正式最近共同日相同，并且各机构各指标均有实值，则全组的最近共同日也是该日。
  // 选择同日完整来源，避免为已经证明的交集重新执行整批查询。
  const commonGroup = !commonRun ? [...new Set(commonRuns.flatMap(run => run.day ? [run.day] : []))].flatMap(day => {
    const group = commonRuns.filter(run => run.day === day);
    const codes = new Set(group.flatMap(run => run.metrics));
    return metrics.every(metric => codes.has(metric)) ? [group.map(run => run.ref)] : [];
  })[0] : undefined;
  if (commonRun || commonGroup?.length) for (const code of orgs) covered.add(code);
  for (const [day, observed] of factsByDay) {
    if (metrics.length && orgs.every(org => metrics.every(metric => observed.get(org)?.has(metric))) &&
        (day === singleDay || (anchor && availability.some(item => isLatestRecordedDate(item, day, anchor, orgs, metrics))))) {
      for (const code of orgs) covered.add(code);
      break;
    }
  }
  const unresolved = target.organizations.unresolved_names ?? [];
  const missingIndexes = target.organizations.codes.flatMap((code, index) =>
    covered.has(code) ? [] : [index],
  );
  return {
    target_ref: target.ref,
    ...(commonRun ? {common_run_ref: commonRun.ref} : {}),
    ...(commonGroup?.length ? {common_run_refs: commonGroup} : {}),
    requested_time: target.time,
    covered_org_codes: target.organizations.codes.filter((code) => covered.has(code)),
    missing_org_codes: missingIndexes.map((index) => target.organizations.codes[index]!),
    missing_org_names: [...new Set([...missingIndexes.map((index) => target.organizations.names[index]!), ...unresolved])],
    missing_queries: missingIndexes.map((index) => {
      const code = target.organizations.codes[index]!;
      const dates = targetDates?.filter((day) => !coveredDates.get(code)?.has(day));
      return {
        org_code: code,
        org_name: target.organizations.names[index]!,
        time: dates?.length
          ? { date_selection: "exact", start: dates[0]!, end: dates[dates.length - 1]!, dates }
          : target.time,
      };
    }),
    complete: missingIndexes.length === 0 && unresolved.length === 0 && !target.organizations.scope_gap,
  };
}

interface TargetResolution {
  previousGroups?: ReadonlyMap<string, string[]>;
  baseline?: InquiryTargetSnapshot | undefined;
  operationId: string;
  sourceQuestion: string;
  timeContract?: 2 | 3;
  resolveOrganizations(
    scope: "named" | "all_banks" | "exclude",
    names?: string[],
    excludeCodes?: string[],
    change?: "add" | "remove" | "resolve_pending",
  ): Promise<ResolvedOrganizations>;
  resolveTime(value: string, calendar?: DateModelValue): Promise<QueryDate>;
}
export async function resolveInquiryTarget(
  change: InquiryTargetChange,
  context: TargetResolution,
): Promise<InquiryTargetSnapshot> {
  const invalid = (message: string, stage: string, resolvedTimeHint?: string): never => {
    throw new InquiryTargetError("INQUIRY_TARGET_INVALID", message, stage, undefined, resolvedTimeHint);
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
  if (change.mode === "new") {
    const issues = [
      ...(change.base_ref ? [{field:"base_ref", message:"独立新目标移除 base_ref，沿用目标时选择 update 或 continue。"}] : []),
      ...(!change.topic ? [{field:"topic", message:"用非空字符串明确本轮所问的指标和分析目标。"}] : []),
      ...(!hasTime && !change.date ? [{field:context.timeContract !== undefined ? "time" : "date", message:"声明本轮查询期间或最新策略。"}] : []),
      ...(change.organizations?.mode !== "replace" ? [{field:"organizations", message:"用 replace 声明新目标的完整机构范围。"}] : []),
    ];
    if (issues.length)
      throw new InquiryTargetError(
        "INQUIRY_TARGET_INVALID",
        "请仅修正列出的 target_change 字段，保留其余已提交的条件。不要将历史来源自动当成本轮目标。",
        `target_new:${issues.map(issue => issue.field).join(",")}`,
        {action:"correct_target_change",issues:issues.map(issue => ({...issue,field:"target_change."+issue.field}))},
      );
  }
  if (
    change.mode === "continue" &&
    (change.topic || change.date || hasTime || change.selection || change.organization_alignment || change.organizations)
  )
    return invalid(
      "沿用目标不包含字段修改；有明确变化请使用update。",
      `target_continue:${[
        change.topic && "topic",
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
    !change.date &&
    !hasTime &&
    !change.selection &&
    !change.organization_alignment &&
    !change.organizations
  )
    return invalid("update须说明改变的字段；全部沿用时使用continue。", "target_update");
  const selection = change.organizations;
  const group = selection?.group_ref ? context.previousGroups?.get(selection.group_ref) : undefined;
  if (group && group.length > 100)
    return invalid("本次点名分组超过单次核验上限，请明确较小范围，不能截断或扩大为全部。", "target_group");
  if (selection?.group_ref && (selection.mode !== "replace" || selection.scope !== "named" ||
      selection.names || selection.exclude_names || !group?.length))
    return invalid("分组引用须来自上轮非空结果，使用named替换且不混填名单。无命中不扩大范围，指向不明确时请澄清。", "target_group");
  if (
    selection &&
    ((selection.exclude_names?.length && (selection.scope !== "all_banks" || selection.mode !== "replace")) ||
      (selection.scope === "named" && !selection.names?.length && !group) ||
      (selection.scope === "all_banks" && selection.names?.length))
  )
    return invalid(
      "named须明确机构；all_banks不混入手写机构清单。",
      `target_organizations:${selection.scope}`,
    );
  if (
    selection && selection.mode !== "replace" &&
    (!base || selection.scope !== "named" || base.organizations.scope)
  )
    return invalid(
      "增减和补充仅用于点名机构；改变动态机构范围时请完整替换范围。",
      "target_organizations_add",
    );
  const prior = base?.organizations;
  let excludeCodes = !selection && prior?.scope?.kind === "authorized_cohort" ? prior.scope.exclude_codes : undefined;
  if (selection?.exclude_names?.length) {
    const exclusions = await context.resolveOrganizations("exclude", selection.exclude_names);
    if (!exclusions.codes.length || exclusions.unresolved_names?.length)
      throw new InquiryTargetError("ANALYSIS_SCOPE_UNRESOLVED", "待排除机构未能完整确认，请核对机构名称。",
        undefined, {status: "needs_confirmation", unresolved_names: exclusions.unresolved_names});
    excludeCodes = exclusions.codes;
  }
  const priorPending = prior?.unresolved_names ?? [];
  if (selection?.mode === "resolve_pending" && (priorPending.length !== 1 || selection.names?.length !== 1))
    throw new InquiryTargetError("ANALYSIS_SCOPE_UNRESOLVED", "无法唯一对应待确认机构，请明确要替换的对象或完整列出本次范围。");
  // 同轮目标固定；下一轮沿用时同时重验未决名称，允许目录恢复后补全原对象。
  const recheckPending = !selection && base?.operationId !== context.operationId && priorPending.length > 0;
  const allBanks = selection ? selection.scope === "all_banks" : prior?.scope?.kind === "authorized_cohort";
  const names = group ?? selection?.names ?? (prior && recheckPending ? [...new Set([...prior.codes, ...priorPending])] : prior?.codes);
  const selected = excludeCodes?.length
    ? await context.resolveOrganizations("all_banks", undefined, excludeCodes)
    : selection && selection.mode !== "replace"
      ? await context.resolveOrganizations("named", names, undefined, selection.mode)
      : await context.resolveOrganizations(allBanks ? "all_banks" : "named", allBanks ? undefined : names);
  if (!selected?.codes.length)
    return invalid("机构尚未解析，不能创建查询目标。", "target_organizations_empty");
  const sameMembers = (left: string[], right: string[]) =>
    JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
  // 原已核实的机构须全部保留；先前未定的名称可由本轮授权目录补全。
  if ((group && (!sameMembers(selected.codes, group) || selected.unresolved_names?.length)) ||
    (!selection && prior && (
      prior.codes.some(code => !selected.codes.includes(code)) ||
      !sameMembers(selected.scope_gap_org_codes ?? [], prior.scope_gap_org_codes ?? []) ||
      (!recheckPending && !sameMembers(selected.codes, prior.codes))
    )))
    throw new InquiryTargetError(
      "INQUIRY_TARGET_SCOPE_CHANGED",
      "原目标机构未能完整重新核验，不能缩小或替换后继续。",
    );
  let pending: string[] = [];
  if (selection?.mode === "add") pending = priorPending.filter(name => !selection.names?.includes(name));
  else if (selection?.mode === "remove") pending = priorPending;
  else if (!selection && !recheckPending) pending = priorPending;
  const unresolved = [...new Set([...pending, ...(selected.unresolved_names ?? [])])];
  let organizations = selected;
  if (selection && selection.mode !== "replace" && prior) {
    if (selection.mode !== "add" && (selected.unresolved_names?.length ||
        (selection.mode === "resolve_pending" && selected.codes.length !== 1)))
      throw new InquiryTargetError("ANALYSIS_SCOPE_UNRESOLVED", "补充或剔除的机构尚未完整核实，请确认名称或编码。");
    // 追加前重验原对象，旧快照不提供当前访问许可。
    const checked = await context.resolveOrganizations("named", prior.codes);
    if (checked.unresolved_names?.length || !sameMembers(checked.codes, prior.codes))
      throw new InquiryTargetError(
        "INQUIRY_TARGET_SCOPE_CHANGED",
        "原比较对象未能完整重新核验，不能仅保留新机构继续。",
      );
    const members = new Map(checked.codes.map((code, index) => [code, checked.names[index]!]));
    if (selection.mode === "remove") {
      if (!selected.codes.every(code => members.delete(code)) || !members.size)
        throw new InquiryTargetError("INQUIRY_TARGET_SCOPE_CHANGED", "只能剔除原集合的成员，且须保留至少一家可查询机构。");
    } else selected.codes.forEach((code, index) => members.set(code, selected.names[index]!));
    organizations = { codes: [...members.keys()], names: [...members.values()] };
  }
  if (unresolved.length) organizations = { ...organizations, unresolved_names: unresolved };
  if (selection?.require_complete ?? prior?.require_complete)
    organizations = {...organizations, require_complete: true};
  const period = change.time && "expression" in change.time ? change.time : undefined;
  let time = hasTime
    ? await context.resolveTime(period?.expression ?? "latest", period?.calendar)
    : change.date
      ? await context.resolveTime(change.date, change.date_calendar)
      : structuredClone(base!.time);
  const strategy = change.selection;
  if (change.time && "months" in change.time) {
    if (context.timeContract !== 3 || strategy || time.date_selection !== "latest_snapshot")
      return invalid("按最新有效日回看只指定趋势窗口。", "target_time_selection");
    time = {...time, trend_months: change.time.months};
  }
  const keepPeriodHint = "期间已经解析，请保留原时间表达，只修正target_change.selection或省略它以使用解析结果。";
  if (strategy) {
    const selection = strategy === "latest" ? "latest_snapshot" : strategy;
    // 跨轮重新取最新应使用本轮业务日，之前的锚点仅属于原查询。
    if (context.timeContract === 3 && base && base.operationId !== context.operationId &&
        !hasTime && !change.date && isLatestSelection(time.date_selection) && isLatestSelection(selection)) {
      time = await context.resolveTime("latest");
    }
    if (isLatestSelection(selection) !== isLatestSelection(time.date_selection))
      return invalid(
        "指定期间与所选取数策略存在冲突。",
        "target_time_selection",
      );
    if (
      (strategy === "exact" && time.start !== time.end && !time.dates?.length) ||
      (time.dates?.length && strategy !== "exact")
    )
      return invalid(
        "取数策略不能缩小连续期间为单日，也不能将明确离散日期扩张成区间。",
        "target_time_selection",
        keepPeriodHint,
      );
    time = { ...time, date_selection: selection };
  }
  const alignment = change.organization_alignment ?? base?.time.organization_alignment;
  if (change.organization_alignment && strategy === "latest_common")
    return invalid("整组共同日与分别取值或逐指标对齐互斥，请选择本轮日期要求。", "target_time_selection", keepPeriodHint);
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
  const analysisQuestion = base && (!change.topic || change.topic === base.topic)
    ? base.analysisQuestion ?? base.sourceQuestion
    : undefined;
  const parentRef = base?.operationId === context.operationId ? base.parentRef : base?.ref;
  return {
    version: 1,
    ref: `target:${context.operationId}`,
    operationId: context.operationId,
    sourceQuestion: context.sourceQuestion,
    ...(analysisQuestion ? { analysisQuestion } : {}),
    topic: change.topic ?? base!.topic,
    organizations,
    time,
    ...(timeRequest !== undefined ? { time_request: structuredClone(timeRequest) } : {}),
    ...(parentRef ? { parentRef } : {}),
  };
}
