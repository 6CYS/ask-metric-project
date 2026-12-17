import { isDeepStrictEqual } from "node:util";
import { hasInputEvidence } from "../business-context/inputEvidence.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ResolvedOrganizations } from "../business-context/types.js";
import type { InquiryAcceptedTarget, InquiryAdmission } from "./admission.js";
import { businessDate } from "../business-context/resolvers.js";
import { rangeSelection, type QueryDate } from "./sourceConditions.js";
import { formalComparison } from "./comparisonIdentity.js";
import { compareDecimal } from "./topics/decimal.js";
import { verifiedCommonDateGaps } from "./view.js";
import { latestRecordedDate } from "./availabilityReuse.js";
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
  Type.Object({goal: Type.Union([Type.Literal("breakdown"), Type.Literal("contribution")])},
    {additionalProperties: false}),
  Type.String({minLength: 1, maxLength: 500, description: "兼容旧调用的本轮原话摘录。"}),
], {
  description: "本轮明确追查经营原因填 true。只查分项或账面贡献占比时用对象，goal 分别为 breakdown 或 contribution。普通取值、变动额、增幅或比较时省略。",
}));
export type AttributionRequest = Static<typeof attributionRequestSchema>;

/** 新声明由宿主绑定本轮原话；旧调用仅接受可核对的原文摘录。 */
export function inquiryAttributionSource(
  declaration: AttributionRequest | undefined,
  originalMessage: string,
): string | undefined {
  if (declaration === true || typeof declaration === "object" && declaration !== null)
    return originalMessage.trim() || undefined;
  return typeof declaration === "string" && hasInputEvidence(originalMessage, declaration)
    ? declaration.trim() : undefined;
}
const requiredMeasure = {
  metric_code: Type.String({ minLength: 1, maxLength: 200 }),
  ranking: Type.Optional(Type.Boolean({description: "需要给出名次或榜单时填 true，仅作为辅助筛选时省略。"})),
  comparison_basis: Type.Optional(Type.Union([Type.Literal("published"), Type.Literal("period_values")], {
    description: "仅配合固定基期 comparisons。仅要发布值用 published，按两期观测值计算用 period_values。两个指定日期直接比高低用 relation=order，省略 comparison_basis。"
  })),
  comparison_role: Type.Optional(Type.Union([Type.Literal("difference"), Type.Literal("rate")], {
    description: "变化额选difference，变化率选rate，两者均必答时分两项。只问变化且没有限定类型时省略，由正式目录提供可用证据。"
  })),
  relation: Type.Optional(Type.Union([Type.Literal("order"), Type.Literal("direction"), Type.Literal("trend")], {
    description: "仅问升降用direction。要求孰高用order，指定两家机构同日值或同一家两个日期。要求连续走势用trend。只列数值时省略。"
  })),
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
    organizations: Type.Optional(Type.Object({
      mode: Type.Union([Type.Literal("replace"), Type.Literal("add")]),
      names: Type.Optional({...names, minItems: 0, description: "点名机构的名称、别名或编码。"}),
      scope: Type.Optional(Type.Union([Type.Literal("named"), Type.Literal("all_banks")], {
        description: "点名时省略。全体有权农商行用 replace 和 all_banks，省略 names。",
      })),
      exclude_names: Type.Optional({...names, description: "仅在 all_banks 中扣除这些机构。"}),
    }, {
      additionalProperties: false,
      description: "改变目标机构用 target_change.organizations，mode=replace 和 names 替换名单，mode=add 和 names 追加。沿用机构则省略整个字段。",
    })),
    required_metrics: Type.Optional(Type.Array(Type.Object({
      ...requiredMeasure,
      org_names: Type.Optional({...names, description: "仅当各机构所问指标不同时，列出目标内需要这一项的机构。省略即覆盖全部目标。"}),
    }, {additionalProperties: false}), {
      minItems: 1, maxItems: 100, uniqueItems: true,
      description: "按用户点名的所有必答指标填写正式目录 metric_code，分批查询也要在首次声明完整清单。固定基期变化用基础编码和 comparisons。直接筛选已发布的增量、增幅时条件填 criteria。筛选结果或开放概览可省略。辅助取证不列入。一般换机构或日期时省略。孰高比较扩大到多家时需重列，继续比较保留 relation=order，只列数值则去掉 relation。改问名次标 ranking=true，删去不再要求的基期。",
    })),
    attribution_request: attributionRequestSchema,
    chart_preference: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("none")], {
      description: "本轮交付是否允许配图。按用户表达判断，仅需文字或表格时选none，允许配图时选auto。只决定本轮展示形式。",
    })),
    filter_scope: Type.Optional(Type.Union([Type.Literal("matched"), Type.Literal("searched")], {
      description:"承接上轮筛选时，按已命中对象查用 matched，按原参筛范围查用 searched。沿用原排除条件，无须抄写机构。若指向不明先澄清。",
    })),
    attribution_refs: Type.Optional(Type.Array(Type.String({minLength: 1}), {
      maxItems: 12, uniqueItems: true,
      description: "用户选定调查建议时，只填 unverified_investigations 中所选编号的 ref，如 investigation.1。一般追因从 comparison_conclusions 选齐相应 ref。新分析用空数组。按所选机构和实际期间重新取证。",
    })),
    attribution_selection: Type.Optional(Type.Union([Type.Literal("selected"), Type.Literal("inherit")], {
      description: "同指标同机构同日有多项同向变化，而 attribution_refs 仅含其中部分时，按本轮所指选择：selected 只解释所选比较，inherit 沿用这些变化涉及的全部同向期间。已选全或没有同向歧义时可省略。",
    })),
    topic: Type.Optional(Type.String({
      minLength: 1, maxLength: 500,
      description: "所问指标和分析目标。机构和统计期由各自字段保存，只换机构或日期时不改写topic。",
    })),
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
            "仅放在target_change.selection，不放在工具顶层。保留本轮显式 time 指定的期间。跨轮更新到全局最新用 update、time:null 和 latest，仅沿用历史期间时省略。各项分别取最新用latest；单指标在最近有数日按有效机构排名、筛选也用latest，说明未参评机构。只有用户明确要求本次全部机构、全部指标统一一个统计日才用latest_common。普通跨机构比较按指标对齐；分别查看声明organization_alignment=independent。限定期间内取最新使用latest_in_range。未填时采用期间解析结果。",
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
      "本轮首次取数声明目标。新主题用 new，给 topic、organizations（replace）和 time。追问用 update，带 base_ref 和改变的字段。全部沿用用 continue 和 base_ref。未改动的指标和已核实统计日自动继承，多日时明确所指日期。后续补查省略此项。",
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
          }, {additionalProperties: false}),
          Type.Object({
            kind: Type.Literal("children_of"),
            parent_code: Type.String({ minLength: 1 }),
          }, {additionalProperties: false}),
        ]),
      ),
      scope_fingerprint: Type.Optional(Type.String()),
      scope_gap: Type.Optional(Type.String()),
      scope_gap_org_codes: Type.Optional(names),
      unresolved_names: Type.Optional(names),
    }, {additionalProperties: false}),
    time_request: Type.Optional(timeRequestSchema),
    trend_window: Type.Optional(Type.Union([Type.Integer({minimum: 1, maximum: 36}), Type.Literal("year_to_date")])),
    time: Type.Object({
      date_selection: Type.String({ minLength: 1 }),
      start: Type.Optional(Type.String()),
      end: Type.Optional(Type.String()),
      dates: Type.Optional(Type.Array(Type.String())),
      anchor_date: Type.Optional(Type.String()),
      organization_alignment: inquiryTargetChangeSchema.properties.organization_alignment,
    }, {additionalProperties: false}),
  },
  { additionalProperties: false },
);

export function isLatestSelection(selection: string): boolean {
  return selection === "latest_snapshot" || selection === "latest_common";
}

export function isInquiryScope(value: unknown): value is ResolvedOrganizations {
  return Check(snapshotSchema.properties.organizations, value) && value.codes.length === value.names.length;
}

export function readInquiryTargetSnapshot(value: unknown): InquiryTargetSnapshot | undefined {
  if (!Check(snapshotSchema, value)) return;
  const { organizations, time } = value;
  if (organizations.codes.length !== organizations.names.length ||
      (organizations.scope_gap !== undefined) !== (organizations.scope_gap_org_codes !== undefined) ||
      organizations.scope_gap !== undefined && !organizations.scope) return;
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

const targetTools = new Set(["metric_query", "metric_availability", "topic_query"]);

/** 重读携带的是原始来源身份。只有实际受理目标的工具可以声明本轮条件，已执行失败仍保留。 */
export function inquiryTargetFromMessage(message: AgentMessage, includeCandidate = false) {
  if (message.role !== "toolResult" || !targetTools.has(message.toolName)) return;
  const details = message.details as {inquiry_target_snapshot?: unknown; inquiry_target_candidate?: unknown} | undefined;
  return readInquiryTargetSnapshot(details?.inquiry_target_snapshot ??
    (includeCandidate ? details?.inquiry_target_candidate : undefined));
}

export function currentInquiryTarget(messages: readonly AgentMessage[], operationId: string, includeCandidate = false) {
  for (const message of [...messages].reverse()) {
    if (message.role === "user") break;
    const target = inquiryTargetFromMessage(message, includeCandidate);
    if (target?.operationId === operationId) return target;
  }
  return undefined;
}

/** 查询时确认呈现范围。预览、交付和异常收尾共用同一回执，历史名单不改变本轮偏好。 */
export function countOnlyFilter(messages: readonly AgentMessage[], operationId: string) {
  const filters = currentTurnMessages(messages).flatMap(message => {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "metric_query") return [];
    return businessEvidences(message.details).filter(source =>
      source.kind === "analysis_evidence" && source.status === "succeeded" &&
      source.execution_turn_id === operationId);
  });
  const [source] = filters;
  return filters.length === 1 && !!source && "inquiry_filter_output" in source &&
    source.inquiry_filter_output === "count" && "plan" in source && !!source.plan &&
    typeof source.plan === "object" && "steps" in source.plan && Array.isArray(source.plan.steps) &&
    source.plan.steps.length > 0 && source.plan.steps.every((step: unknown) =>
      step !== null && typeof step === "object" && "method" in step && step.method === "filter");
}

/** 展示偏好和归因声明属于本轮，不继承历史查询的交付方式。 */
export function currentInquiryAnswerIntent(
  messages: readonly AgentMessage[], operationId: string, admission?: InquiryAdmission,
) {
  const intent: {attributionTarget?: InquiryTargetSnapshot; attributionRequest?: string; attributionGoal?: "cause" | "breakdown" | "contribution";
    chartPreference?: "auto" | "none"} = {};
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || !targetTools.has(message.toolName)) continue;
    const receipt = message.details as {inquiry_attribution_request?: unknown;
      inquiry_attribution_goal?: unknown; inquiry_chart_preference?: unknown;
      inquiry_target_snapshot?: unknown; inquiry_admission_snapshot?: unknown} | undefined;
    if (!receipt) continue;
    const snapshot = readInquiryTargetSnapshot(admission?.targets.length
      ? receipt.inquiry_admission_snapshot : receipt.inquiry_target_snapshot);
    if (snapshot?.operationId !== operationId) continue;
    if (admission?.targets.length) {
      const card = admission.targets.find(target => target.targetRef === snapshot.ref);
      if (!card ||
          card.sourceQuestion !== snapshot.sourceQuestion || !isDeepStrictEqual(card.organizations, snapshot.organizations) ||
          !snapshot.required_metrics?.every(goal => !goal.org_codes && card.metrics?.codes.includes(goal.metric_code))) continue;
      if (receipt.inquiry_attribution_request !== undefined &&
          (admission.targets.length !== 1 || typeof receipt.inquiry_attribution_request !== "string" ||
            !hasInputEvidence(card.sourceQuestion, receipt.inquiry_attribution_request))) continue;
      if (receipt.inquiry_attribution_request !== undefined) intent.attributionTarget = snapshot;
    }
    // 与首次已接纳的归因要求一起读取，辅助调查不能改写答复标准。
    if (!intent.attributionRequest && typeof receipt.inquiry_attribution_request === "string") {
      intent.attributionRequest = receipt.inquiry_attribution_request;
      const goal = receipt.inquiry_attribution_goal;
      if (goal === "cause" || goal === "breakdown" || goal === "contribution") intent.attributionGoal = goal;
    }
    const preference = receipt.inquiry_chart_preference;
    if (preference === "auto" || preference === "none") intent.chartPreference ??= preference;
  }
  return intent;
}

export function currentInquiryAttributionRequest(messages: readonly AgentMessage[], operationId: string): string | undefined {
  return currentInquiryAnswerIntent(messages, operationId).attributionRequest;
}

function invalidMeasure(message: string): never {
  throw new InquiryTargetError("INQUIRY_TARGET_INVALID", message, "target_required_metrics");
}

function validateRequiredMeasures(
  required: InquiryTargetSnapshot["required_metrics"], organizations: ResolvedOrganizations, time: QueryDate,
  prior?: InquiryTargetSnapshot,
) {
  let observations = required?.length ?? 0;
  for (const goal of required ?? []) {
    if ((goal.comparison_basis || goal.comparison_role) && !goal.comparisons?.length)
      return invalidMeasure("请为变化额或变化率指定比较期。");
    if (goal.relation === "trend" && (goal.ranking || goal.comparisons))
      return invalidMeasure("连续走势使用所选指标的多期取值，排名或比较期请分项声明。");
    if (goal.relation === "direction" && goal.ranking)
      return invalidMeasure("升降方向和名次须分别声明。");
    if (goal.relation === "order") {
      const count = (goal.org_codes ?? organizations.codes).length;
      const dates = time.dates?.length ?? 1;
      if (goal.comparisons)
        return invalidMeasure("order 比较两个观测值，应使用 observe，省略 comparisons。另有固定比较期要求时将其单列为另一必答项。需要差额再按这两个原值计算。");
      const group = !goal.org_codes && count > 2 && dates === 1 &&
        time.date_selection === "exact" && time.start && time.start === time.end &&
        prior && prior.organizations.codes.length >= 2 && prior.required_metrics?.some(item => isDeepStrictEqual(item, goal));
      if (goal.ranking || (!group && count * dates !== 2) || organizations.scope && !goal.org_codes ||
          time.organization_alignment === "independent")
        return invalidMeasure("孰高比较需明确同日两机构或同一机构的两个时点，不能用各自最新或局部榜单。");
      if (group) observations += count - 2;
    }
  }
  if (observations > 300) return invalidMeasure("本轮逐项比较超过交付上限，请缩小机构或指标范围。");
}

type AdmissionTurn = {operationId: string; timeOverride?: {start: string; end: string}};

function admittedTime(target: InquiryAcceptedTarget, turn: AdmissionTurn): InquiryAcceptedTarget["time"] {
  const time = turn.timeOverride;
  if (!time) return target.time;
  const selection = time.start !== time.end && rangeSelection(target.time?.record_selection);
  return {...time, ...(selection ? {record_selection: selection} : {})};
}

/** 旧卡只附加交付要求。原始选择仍取自本轮受理，不能把最后一次取数当成全轮目标。 */
function admittedMeasures(
  target: InquiryAcceptedTarget, turn: AdmissionTurn, messages: readonly AgentMessage[],
) {
  const goals: NonNullable<InquiryTargetSnapshot["required_metrics"]> = [];
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || !["metric_query","metric_availability"].includes(message.toolName)) continue;
    const receipt = message.details as {inquiry_admission_snapshot?: unknown} | undefined;
    if (receipt?.inquiry_admission_snapshot === undefined) continue;
    const snapshot = readInquiryTargetSnapshot(receipt.inquiry_admission_snapshot);
    if (!snapshot) throw new InquiryTargetError("INQUIRY_TARGET_INVALID", "已确认目标的比较声明无效。");
    if (snapshot.operationId !== turn.operationId || snapshot.ref !== target.targetRef) continue;
    if (!isDeepStrictEqual(snapshot.organizations, target.organizations) ||
        !isDeepStrictEqual(snapshot.time, admittedDate(target, turn)) ||
        snapshot.required_metrics?.some(goal => goal.org_codes || !target.metrics?.codes.includes(goal.metric_code)))
      throw new InquiryTargetError("INQUIRY_TARGET_INVALID", "比较声明与本轮已确认范围不一致。");
    for (const goal of snapshot.required_metrics ?? [])
      if ((goal.relation || goal.comparisons?.length) && !goals.some(old => isDeepStrictEqual(old, goal))) goals.push(goal);
  }
  return goals;
}

export function dateValue(value: unknown): QueryDate | undefined {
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

export function admittedDate(target: InquiryAcceptedTarget, turn: AdmissionTurn) {
  return dateValue(admittedTime(target, turn));
}

export function admittedInquirySnapshot(
  target: InquiryAcceptedTarget, turn: AdmissionTurn, messages: readonly AgentMessage[], change?: InquiryTargetChange,
): InquiryTargetSnapshot | undefined {
  const previous = admittedMeasures(target, turn, messages);
  if (!change && !previous.length) return;
  const time = admittedDate(target, turn), orgs = target.organizations;
  if (!time || !orgs || target.pending.some(item => item.field !== "time" || !turn.timeOverride))
    return invalidMeasure("请先确认原目标的机构、指标和期间，再补充比较要求。");
  const same = (a: string[], b: string[]) => isDeepStrictEqual([...a].sort(), [...b].sort());
  const sameScope = (names: string[]) => same(names, orgs.names) || same(names, orgs.codes);
  if (change) {
    if (change.base_ref && change.base_ref !== target.targetRef)
      return invalidMeasure("base_ref 与已确认的 target_ref 不一致。");
    const scope = change.organizations;
    if (scope && (scope.mode !== "replace" || (scope.scope ?? "named") !== "named" ||
        scope.exclude_names || !scope.names || !sameScope(scope.names)))
      return invalidMeasure("已确认的机构不可增删。省略 organizations 和 org_names 即沿用全部确认机构。");
    const expression = change.time?.expression ?? change.date;
    const calendar = change.time?.calendar ?? change.date_calendar;
    if (change.time !== undefined && change.date !== undefined ||
        change.time === null && time.date_selection !== "latest_snapshot" ||
        expression && !(time.start === time.end && expression === time.start ||
          time.date_selection === "latest_snapshot" && expression === "latest") ||
        calendar && (calendar.start !== time.start || calendar.end !== time.end ||
          !same(calendar.dates ?? [], time.dates ?? [])) ||
        change.selection && change.selection !== (time.date_selection === "latest_snapshot" ? "latest" : time.date_selection) ||
        change.organization_alignment)
      return invalidMeasure("已确认的期间和对齐方式不能重写。请省略期间字段，沿用卡片和页面选择。");
    if (change.attribution_selection || change.attribution_refs !== undefined)
      return invalidMeasure("已确认目标只能解释原问题，不能另选历史比较。");
    if (change.attribution_request &&
        (!inquiryAttributionSource(change.attribution_request, target.sourceQuestion) ||
          target.comparisonOrganizations || target.operation && target.operation.kind !== "value"))
      return invalidMeasure("请绑定原问题的指标取值或变化，不能把其他问题、排名或筛选改作归因依据。");
  }
  const declared = change?.required_metrics?.map(({org_names, ...goal}) => {
    if (!target.metrics?.codes.includes(goal.metric_code))
      return invalidMeasure("required_metrics 只能引用当前 target_ref 已确认的指标编码。");
    if (org_names && !sameScope(org_names))
      return invalidMeasure("逐项机构须与已确认机构一致，不能缩小或更换范围。");
    const ranked = !!target.comparisonOrganizations || !!target.operation && target.operation.kind !== "value";
    if (goal.ranking && !ranked || ranked && (goal.relation || goal.comparisons || goal.ranking === false))
      return invalidMeasure("已确认的名次和取值操作不能互换或混入其他比较。");
    if (goal.comparisons && !goal.comparison_role && goal.comparison_basis !== "period_values")
      return invalidMeasure("请在 required_metrics 明确比较类型 comparison_role，比较指标本身的原值用 period_values。");
    return {...goal, ...(goal.comparisons ? {comparisons: [...goal.comparisons].sort()} : {})};
  }) ?? previous;
  validateRequiredMeasures(declared, orgs, time);
  // 原值与已锁定的排名由受理卡保存。机构归一后，等价的追加要求只签发一次。
  const goals = declared.filter((goal, index) => (goal.relation || goal.comparisons?.length) &&
    declared.findIndex(other => isDeepStrictEqual(other, goal)) === index);
  if (previous.some(old => !goals.some(goal => isDeepStrictEqual(old, goal))))
    return invalidMeasure("不能撤销已接纳的比较要求。后续同目标取数请省略 target_change。");
  // 仅声明解释或配图时也沿用原卡身份，不能从最后一批辅助取数推断。
  if (!goals.length && (change?.attribution_request || change?.chart_preference))
    goals.push(...(target.metrics?.codes ?? []).map(metric_code => ({metric_code})));
  if (!goals.length) return;
  // 按期比较对整批指标执行相同期间，日期覆盖也不能先接纳取数无法执行的组合。
  const comparisons = goals.filter(goal => goal.comparisons?.length);
  const periods = comparisons.filter(goal => goal.comparison_basis === "period_values");
  const requested = [...new Set(periods.flatMap(goal => goal.comparisons ?? []))];
  if (periods.length && (target.operation || periods.length !== comparisons.length ||
      target.metrics?.codes.some(code => requested.some(period =>
        !periods.some(goal => goal.metric_code === code && goal.comparisons?.includes(period))))))
    return invalidMeasure("两期原值比较不能替换已确认操作。请为整批确认指标声明相同的比较期和 period_values，其他口径单独发起。");
  const snapshot = readInquiryTargetSnapshot({
    version: 1, operationId: turn.operationId, ref: target.targetRef, sourceQuestion: target.sourceQuestion,
    topic: target.metrics?.names.join("、") || target.targetRef, time, organizations: orgs, required_metrics: goals,
  });
  return snapshot ?? invalidMeasure("无法绑定原目标和本次比较要求，请核对 target_ref 及 required_metrics。");
}

interface RequiredObservation {
  metric_code: string;
  aggregate?: boolean;
  ranking?: boolean;
  org_codes: string[];
  dates?: string[];
  relation?: "order" | "direction" | "trend";
  comparison_basis?: "published" | "period_values";
  comparison_role?: "difference" | "rate";
  comparisons?: Array<"mom" | "yoy" | "ytd">;
}

/** 只用本轮同一主查询的原值选取相邻对。高低或相等由后端按每对证据独立核实。 */
function groupOrder(
  goal: RequiredObservation, targetRef: string, turn: AdmissionTurn, messages: readonly AgentMessage[],
) {
  const day = goal.dates?.[0];
  if (!day || goal.dates?.length !== 1) return;
  const members = new Set(goal.org_codes);
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "metric_query") continue;
    const envelope = message.details as InquirySourceContext | undefined;
    if (envelope?.inquiry_scope_role) continue;
    for (const evidence of businessEvidences(message.details)) {
      if (evidence.kind !== "analysis_evidence" || evidence.status !== "succeeded" || evidence.result_reused ||
          evidence.execution_turn_id !== turn.operationId) continue;
      const source = evidence as AnalysisEvidence & {withdrawn_refs?: string[]};
      // inquirySourceContext 同时核实 scope_id（若有）与目标归属。
      const context = inquirySourceContext(source, envelope);
      const target = context.inquiry_target_snapshot;
      const scope = context.inquiry_scope ?? envelope?.inquiry_scope;
      const time = context.inquiry_date ?? envelope?.inquiry_date;
      if (!source.run_ref || context.inquiry_scope_role || target?.ref !== targetRef ||
          target.operationId !== turn.operationId || !sameMembers(goal.org_codes, target.organizations.codes) ||
          target.organizations.scope || target.time.organization_alignment === "independent" ||
          target.time.start !== day || target.time.end !== day ||
          scope && !sameMembers(scope.codes, goal.org_codes) ||
          time && (time.start !== day || time.end !== day || time.organization_alignment === "independent") ||
          !Array.isArray(source.org_codes) || !sameMembers(source.org_codes, goal.org_codes) ||
          !source.metric_descriptors?.some(item => item.code === goal.metric_code) ||
          !queryExecutionProgress(source, [goal.metric_code]).completed.has(goal.metric_code)) continue;
      const values = new Map<string, string>();
      for (const fact of source.evidence_items ?? []) {
        if (fact.type !== "fact" || fact.role === "base" || fact.metric_code !== goal.metric_code ||
            fact.date !== day || !fact.org_code || !members.has(fact.org_code) ||
            !fact.ref || source.withdrawn_refs?.includes(fact.ref)) continue;
        if (typeof fact.value !== "string" || values.has(fact.org_code)) return;
        values.set(fact.org_code, fact.value);
      }
      if (values.size !== goal.org_codes.length) continue;
      try {
        return [...values].sort((a, b) => compareDecimal(b[1], a[1])).map(([code]) => code);
      } catch {
        return;
      }
    }
  }
}

/** 普通回答与中断恢复共用已经接纳的范围，来源清单不拥有修改目标的权限。 */
export function inquiryDeliveryScope(
  coverage?: InquiryTargetCoverage, admission?: InquiryAdmission,
  turn?: AdmissionTurn, messages: readonly AgentMessage[] = [],
): {required_observations?: RequiredObservation[]; planning_gaps?: string[]} {
  const required = admission?.targets.flatMap(target => {
    const org_codes = target.organizations?.codes;
    if (!org_codes?.length) return [];
    const time = turn ? admittedTime(target, turn) : target.time;
    const dates = time?.dates ?? (time?.start && time.start === time.end ? [time.start] : []);
    const goals = turn ? admittedMeasures(target, turn, messages) : [];
    // 孰高与走势已要求交付本组数值，仅报告方向或另一项变化不满足原取值。
    return (target.metrics?.codes ?? []).flatMap(metric_code => {
      const items = goals.filter(goal => goal.metric_code === metric_code);
      if (!items.some(goal => !goal.comparisons && goal.relation !== "direction")) items.unshift({metric_code});
      return items.map(goal => ({
        ...goal, org_codes, ...(dates.length ? {dates} : {}),
        ...(target.organizations?.scope || target.operation?.kind === "ranking" ? {aggregate: true} : {}),
        ...(target.operation && target.operation.kind !== "value" ? {ranking: true} : {}),
      }));
    });
  });
  if (!required && coverage?.required_observations?.length) {
    let incomplete = false;
    const observations = coverage.required_observations.flatMap(goal => {
      if (goal.relation !== "order" || goal.org_codes.length < 3) return [goal];
      const sorted = turn && groupOrder(goal, coverage.target_ref, turn, messages);
      // 未核实全组时仍逐家保留交付义务，不能据名单顺序断言高低。
      if (!sorted) incomplete = true;
      const codes = sorted ?? goal.org_codes;
      return codes.slice(1).map((_, index) => ({...goal, org_codes: codes.slice(index, index + 2)}));
    });
    return {required_observations: observations,
      ...(incomplete ? {planning_gaps: ["未能在同一查询中核实全部机构的同日原值，整组高低尚未确认。"]} : {})};
  }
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
  missing_queries: Array<{ org_code: string; org_name: string; metric_codes?: string[]; missing_comparisons?: {metric_code: string; periods: string[]}[]; time: QueryDate }>;
  complete: boolean;
}

function exactDayFacts(day: string, evidence: AnalysisEvidence, orgs: string[], metrics: Set<string>) {
  const observed = new Map<string, Set<string>>();
  for (const fact of evidence.evidence_items ?? []) {
    if (fact.type !== "fact" || fact.role === "base" || fact.date !== day || !fact.org_code || !fact.metric_code ||
        !orgs.includes(fact.org_code) || !metrics.has(fact.metric_code) ||
        typeof fact.value !== "string" || !fact.value.trim() || !Number.isFinite(Number(fact.value))) continue;
    const codes = observed.get(fact.org_code) ?? new Set<string>();
    codes.add(fact.metric_code);
    observed.set(fact.org_code, codes);
  }
  return observed;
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
    receipt?: AnalysisEvidence, reread = false) {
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
      // 重读确认哪些格子已执行，不把原批次的其他指标和比较方法加入本轮问题。
      if (receipt && !reread && !related.some(step => step.method === "filter")) {
        if (ranking) rankings.add(metric);
        const prior = primary.get(metric) ?? new Set<"mom" | "yoy" | "ytd">();
        for (const period of periods) prior.add(period);
        primary.set(metric, prior);
      }
      const formal = descriptor && formalComparison(descriptor);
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
      for (const p of periods) {
        register(metric, p);
        register(metric, p + ":period_values");
        for (const role of ["difference", "rate"]) register(metric, p + ":" + role + ":period_values");
      }
      if (formal) {
        for (const suffix of ["", ":published", ":" + formal.role + ":published", ":" + formal.role]) {
          const basis = formal.period + suffix;
          register(formal.base, basis);
          if (ranking) register(formal.base, basis + ":ranking");
        }
      }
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
  const factsByDay = new Map<string, Array<{receipt: AnalysisEvidence; rows: ReturnType<typeof exactDayFacts>}>>();
  // 正式比较值用其签发编码证明日期，原目标仍保留基础指标和比较要求。
  const formalCodes = new Map<string, Set<string>>();
  const latestValue = new Map<string, string>();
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
      inquiry_attribution_anchors?: unknown; inquiry_attribution_request?: unknown;
      inquiry_attribution_metric_scope?: unknown;
      inquiry_scope?: ResolvedOrganizations; inquiry_date?: QueryDate; inquiry_scope_role?: string;
      query_progress?: {requested_metric_codes?: string[]; completed_metric_codes?: string[]; pending_metric_codes?: string[]} } | undefined;
    const containerTarget = readInquiryTargetSnapshot(details?.inquiry_target_snapshot);
    if (!reread && containerTarget?.ref !== target.ref)
      continue;
    // 追问已经选定的变化时，主项来自受理回执。分项只用于查证，不能借数量扩大必答集合。
    if (message.toolName === "metric_query" && !message.isError && !details?.inquiry_scope_role &&
        containerTarget?.operationId === target.operationId && details?.inquiry_attribution_request &&
        details.inquiry_attribution_metric_scope && target.organizations.codes.length === 1 &&
        Array.isArray(details.inquiry_attribution_anchors)) {
      for (const anchor of details.inquiry_attribution_anchors as unknown[]) {
        if (anchor && typeof anchor === "object" && "metric_code" in anchor &&
            typeof anchor.metric_code === "string" && anchor.metric_code &&
            "org_code" in anchor && target.organizations.codes[0] === anchor.org_code &&
            "date" in anchor && anchor.date && target.time.start === anchor.date &&
            target.time.end === anchor.date) core.add(anchor.metric_code);
      }
    }
    if (message.toolName === "topic_query" && !details?.inquiry_scope_role && containerTarget?.operationId === target.operationId) {
      const topic = (message.details as {topic_execution?: {required_metric_codes?: string[]; unbound_metric_codes?: string[]}}).topic_execution;
      for (const code of topic?.required_metric_codes ?? []) core.add(code);
      for (const code of topic?.unbound_metric_codes ?? []) unbound.add(code);
    }
    if (!reread && details?.query_progress && details.inquiry_scope && details.inquiry_date && !details.inquiry_scope_role &&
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
      if (receipt.inquiry_scope_role === "reference") continue;
      const actualCodes = Array.isArray(receipt.org_codes) ? receipt.org_codes : [];
      const scope = receipt.inquiry_scope?.codes ?? actualCodes;
      // 旧目标的同业样本可能包含新机构。只有原目标、实际查询、本轮要求相交的机构可复用。
      const codes = reread ? scope.filter(code => origin?.organizations.codes.includes(code)
        && actualCodes.includes(code) && target.organizations.codes.includes(code)) : scope;
      if (!codes.length || common && !actualCodes.length) continue;
      if (!reread) {
        for (const code of receipt.unavailable_target_metric_codes ?? []) unbound.add(code);
        for (const code of receipt.catalog_service_metric_codes ?? []) unbound.add(code);
      }
      const progress = queryExecutionProgress(receipt, (receipt.metric_descriptors ?? []).map(metric => metric.code));
      const keys = updateProgress(codes, time, progress.completed, reread ? [] : progress.pending, receipt, reread);
      if (progress.incomplete && !progress.completed.size) continue;
      if (common) {
        if (progress.incomplete) continue;
        const metrics = (receipt.metric_descriptors ?? []).map(metric => metric.code);
        if (!reread) for (const metric of metrics) requiredMetrics.add(metric);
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
        const observed = day && exactDayFacts(day, receipt, receipt.org_codes, new Set(metrics));
        const completeDay = observed && receipt.org_codes.every(org => metrics.every(metric => observed.get(org)?.has(metric)));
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
        if (latest && time.date_selection === "exact" && time.start && time.start === time.end &&
            target.time.anchor_date && time.start <= target.time.anchor_date && isCalendarDate(time.start) &&
            (!time.dates?.length || time.dates.every(date => date === time.start)) &&
            codes?.length && codes.every(code => target.organizations.codes.includes(code))) {
          const rows = exactDayFacts(time.start, receipt, codes.filter(code => actualCodes.includes(code)),
            progress.completed);
          // 一个真实值即可反驳较早上界，整批缺失或失败的坐标不能用来证明新上界。
          for (const values of rows.values()) for (const code of values) {
            if ((latestValue.get(code) ?? "") < time.start) latestValue.set(code, time.start);
          }
          if (!rows.size || receipt.complete !== true) continue;
          const batch = factsByDay.get(time.start) ?? [];
          for (const metric of receipt.metric_descriptors ?? []) {
            const formal = formalComparison(metric);
            if (!formal || !progress.completed.has(metric.code)) continue;
            for (const period of [formal.period, formal.period + ":" + formal.role]) {
              const basis = comparisonKey(formal.base, period);
              const issued = formalCodes.get(basis) ?? new Set<string>();
              issued.add(metric.code);
              formalCodes.set(basis, issued);
            }
          }
          batch.push({receipt, rows});
          factsByDay.set(time.start, batch);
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
    ...(item.ranking && !item.comparisons?.length ? [comparisonKey(item.metric_code, "ranking")] : []),
    ...(item.comparisons?.length
      ? item.comparisons.map(period => comparisonKey(item.metric_code, [period, item.comparison_role, item.comparison_basis, item.ranking && "ranking"].filter(Boolean).join(":")))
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
  let provenDay: string | undefined;
  if (anchor && factsByDay.size && availability.length) {
    const dateMetrics = declared ? [...new Set(declared.flatMap(goal => {
      if (!goal.comparisons?.length || goal.comparison_basis === "period_values") return [goal.metric_code];
      return goal.comparisons.map(period => {
        const key = comparisonKey(goal.metric_code, [period, goal.comparison_role].filter(Boolean).join(":"));
        const [issued, ...others] = formalCodes.get(key) ?? [];
        return issued && !others.length ? issued : goal.metric_code;
      });
    }))] : metrics;
    const bounds = availability.flatMap(item => latestRecordedDate(item, anchor, orgs, dateMetrics) ?? []);
    const day = bounds.sort().at(-1);
    const batch = day && factsByDay.get(day);
    if (day && batch && dateMetrics.every(code => latestValue.get(code) === day) &&
        orgs.every(org => dateMetrics.every(code => batch.some(({rows}) => rows.get(org)?.has(code))))) {
      provenDay = day;
      for (const {receipt, rows} of batch) {
        for (const [org, values] of rows) {
          covered.add(org);
          updateProgress([org], target.time, values, [], receipt);
        }
      }
    }
  }
  // 普通问数按目标逐格核对。独立补查、专题的非核心项和授权集合排名不扩张必答范围。
  const dates = provenDay ? [provenDay] : targetDates ?? (target.time.date_selection === "exact" && target.time.start &&
    target.time.start === target.time.end ? [target.time.start] : undefined);
  const goals: Static<typeof boundMetrics> = declared ?? (core.size ? [...core] : [...primary.keys()]).map(metric_code => {
    const comparisons = [...(primary.get(metric_code) ?? [])];
    return {metric_code, ...(comparisons.length ? {comparisons} : {})};
  });
  const required: RequiredObservation[] = goals.map(item => ({
    metric_code: item.metric_code,
    org_codes: item.org_codes ?? orgs,
    ...(target.organizations.scope && !item.org_codes ? {aggregate: true} : {}),
    ...(item.ranking || !declared && rankings.has(item.metric_code) && !core.has(item.metric_code) ? {ranking: true} : {}),
    ...(dates?.length ? {dates} : {}),
    ...(item.comparisons?.length ? {comparisons: item.comparisons} : {}),
    ...("comparison_basis" in item && item.comparison_basis ? {comparison_basis: item.comparison_basis} : {}),
    ...("comparison_role" in item && item.comparison_role ? {comparison_role: item.comparison_role} : {}),
    ...("relation" in item && item.relation ? {relation: item.relation} : {}),
  }));
  const requiredFor = (metric: string, org: string) =>
    required.some(item => item.metric_code === metric && item.org_codes.includes(org));
  if (declared || core.size) {
    for (const [cell, item] of pending) if (!requiredFor(item.metric, item.org)) pending.delete(cell);
  }
  // 已授权的集合查询仍需覆盖必答指标，榜单展示则只要求实际入榜项。
  const unresolvedMetrics = new Set<string>();
  const missingPeriods = new Map<string, Map<string, Set<string>>>();
  for (const {metric_code: metric, org_codes: codes, comparisons, ranking, comparison_role, comparison_basis} of required) {
    if (common && !comparisons?.length && !ranking) continue;
    for (const org of codes) for (const day of targetDates ?? [""]) {
      const absent = comparisons?.filter(period => !executed.has(key(org, day, metric,
        [period, comparison_role, comparison_basis, ranking && "ranking"].filter(Boolean).join(":"))));
      if (absent?.length) {
        const missing = missingPeriods.get(org) ?? new Map<string, Set<string>>();
        missing.set(metric, new Set([...(missing.get(metric) ?? []), ...absent]));
        missingPeriods.set(org, missing);
      }
      const complete = (comparisons?.length || !ranking || executed.has(key(org, day, metric, "ranking"))) &&
        (comparisons?.length ? !absent?.length : executed.has(key(org, day, metric)));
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
        ...(missingPeriods.has(code) ? {missing_comparisons: [...(missingPeriods.get(code) ?? [])]
          .map(([metric_code, periods]) => ({metric_code, periods: [...periods]}))} : {}),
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
  previousFilter?: {targetRef:string; codes:string[]};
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
      "time:null 必须配 selection=latest（各自最新）或 latest_common（最近共同日）。相对月数趋势用 latest 和 trend_window。只有明确了日历范围才能用 latest_in_range。",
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
  const scope = selection?.scope ?? "named";
  if (
    selection &&
    ((selection.exclude_names?.length && (scope !== "all_banks" || selection.mode !== "replace")) ||
      (scope === "named" && !selection.names?.length) ||
      (scope === "all_banks" && selection.names?.length))
  )
    return invalid(
      "named须明确机构；all_banks不混入手写机构清单。",
      `target_organizations:${scope}`,
    );
  if (
    selection?.mode === "add" &&
    (!base || scope !== "named" || base.organizations.scope)
  )
    return invalid(
      "追加比较用于明确机构集合；改变动态机构范围时请完整替换范围。",
      "target_organizations_add",
    );
  let prior = base?.organizations;
  if (change.filter_scope) {
    const filter = context.previousFilter;
    if (!base || !prior || !filter || filter.targetRef !== base.ref || selection)
      return invalid("筛选范围必须来自上一轮已交付的同一目标，不能同时替换机构。", "target_filter_scope");
    const codes = change.filter_scope === "matched" ? filter.codes : prior.codes;
    if (!codes.length || !codes.every(code => base.organizations.codes.includes(code)))
      return invalid("没有可沿用的命中机构，不能改用全部机构。", "target_filter_scope");
    // 两种名单都是上次的实际成员。按名单逐一重新鉴权，不能让动态集合引入新对象。
    prior = {codes, names:codes.map(code =>
      base.organizations.names[base.organizations.codes.indexOf(code)] ?? code)};
  }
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
  const allBanks = selection ? scope === "all_banks" : prior?.scope?.kind === "authorized_cohort";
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
  // 只有跨轮显式选取全局最新时才重设继承的期间。原样延续、期间内取数、
  // 页面限定和本轮明确声明的日历范围仍走原有约束。
  const refresh = context.timeContract === 3 && change.mode === "update" &&
    base && base.operationId !== context.operationId && !hasTime && !change.date &&
    (strategy === "latest" || strategy === "latest_common");
  if (strategy) {
    const selection = strategy === "latest" ? "latest_snapshot" : strategy;
    if (refresh) time = await context.resolveTime("latest");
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
  const timeRequest = refresh ? null : hasTime
    ? change.time
    : change.date
      ? {
          expression: change.date,
          ...(change.date_calendar ? { calendar: change.date_calendar } : {}),
        }
      : base?.time_request;
  // 承接筛选结果时复用的是范围。原门槛已用于确定成员，不能把它们重新当成逐家必答项。
  const inherited = base && !change.filter_scope && (!change.topic || change.topic === base.topic) ? base : undefined;
  let required = inherited?.required_metrics;
  const changingList = inherited && selection && inherited.operationId !== context.operationId;
  // 旧名单部分解析时仍要确认新名单的交付要求，不能自动把整组高低带入只列数的任务。
  if (changingList && !change.required_metrics && organizations.codes.length > 2 &&
      !sameMembers(inherited.organizations.codes, organizations.codes) &&
      required?.some(goal => goal.relation === "order" && !goal.org_codes))
    return invalid("名单变化后请在 required_metrics 重列本轮要求。继续比较同日高低用原指标和 relation=order，只列原值则仅填 metric_code。", "target_required_metrics");
  if (change.required_metrics) {
    required = [];
    const resolvedSubsets = new Map<string, string[]>();
    for (const {org_names, ...measure} of change.required_metrics) {
      // 两个指定日的原值高低已经完整表达了 period_values。固定基期、另要变化量
      // 或只要发布值属于不同要求，仍交给下方校验，不得丢弃。
      if (measure.relation === "order" && measure.comparison_basis === "period_values" &&
          !measure.comparisons && !measure.comparison_role && time.date_selection === "exact" &&
          time.dates?.length === 2 && time.dates[0] !== time.dates[1])
        delete measure.comparison_basis;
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
          return invalid("逐项机构只能限定目标内的指标覆盖。若用户改变了机构，请在 target_change.organizations 用 mode 和 names 明确替换或追加。", "target_required_metrics");
        codes = subset.codes;
        resolvedSubsets.set(key, codes);
      }
      required.push({...measure, org_codes: codes});
    }
  } else if (required && changingList &&
      !inherited.organizations.scope && !inherited.organizations.unresolved_names?.length) {
    const previous = inherited.organizations.codes;
    // 单家点名自己与面向整个目标等价。多家分别指定的指标仍按原配对核验。
    required = required.map(goal => {
      if (previous.length === 1 && goal.org_codes && sameMembers(goal.org_codes, previous)) {
        const measure = {...goal};
        delete measure.org_codes;
        return measure;
      }
      // 整组孰高随点名名单延续。收回单家时只剩原值，不改变显式配对。
      if (previous.length >= 2 && !goal.org_codes && goal.relation === "order" &&
          organizations.codes.length === 1 && !organizations.scope)
        return {metric_code: goal.metric_code};
      return goal;
    }).filter((goal, index, goals) => goals.findIndex(other => isDeepStrictEqual(goal, other)) === index);
  }
  if (required?.length && (required.some(item => item.org_codes?.some(code => !organizations.codes.includes(code)))
    || organizations.codes.some(code => !required.some(item => !item.org_codes || item.org_codes.includes(code)))))
    return invalid("目标机构与逐项指标范围不一致。请按本轮名单重列 required_metrics，覆盖每家机构。", "target_required_metrics");
  validateRequiredMeasures(required, organizations, time, inherited);
  const analysisQuestion = inherited?.analysisQuestion ?? inherited?.sourceQuestion;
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
