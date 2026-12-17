import { isDeepStrictEqual } from "node:util";
import { inquirySourceContext, type InquiryTargetSnapshot } from "./target.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { displayedNarrativeRefs, reportInvestigations } from "../analysis/narrative.js";
import { businessEvidences } from "../answerEvidence.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { PLAN_METRIC_LIMIT } from "./limits.js";
import { isCalendarDate } from "../tools/shared.js";
import { changeDirection } from "./topics/decimal.js";
import {formalComparison, publishedBasis, type ComparisonRole} from "./comparisonIdentity.js";

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(object) : []);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

type Period = "mom" | "yoy" | "ytd";
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();

export interface ComparisonConclusion {
  ref: string;
  run_ref: string;
  metric_code: string;
  metric_name: string;
  binding_ref: string;
  source_metric_code: string;
  base_name: string;
  base_code?: string;
  supporting_for?: string[];
  investigation_refs?: string[];
  org_code: string;
  org_name: string;
  date: string;
  period: Period;
  comparison_role?: ComparisonRole;
  direction: ReturnType<typeof changeDirection>;
}

type HistoryContext = Pick<AskMetricRequestContext, "inquiryTargetContext">;
const prior = new WeakMap<HistoryContext, {
  comparisons: readonly ComparisonConclusion[];
  filter?: PreviousFilter;
  observation?: {day: string; targetRef: string; metric?: string};
}>();
export function previousObservation(request: HistoryContext, targetRef: string) {
  const observation = prior.get(request)?.observation;
  return observation?.targetRef === targetRef ? observation : undefined;
}
export function getPriorComparisonConclusions(
  request: AskMetricRequestContext,
): readonly ComparisonConclusion[] {
  return prior.get(request)?.comparisons ?? [];
}

type PreviousFilter =
  | {status: "unresolved"}
  | {status: "published"; targetRef: string; day: string; codes: string[]; missing: number; callId: string; tasks: string[]};

export function previousFilter(request: HistoryContext) {
  return prior.get(request)?.filter;
}

/** 只从已鉴权、已被正文引用的同一份筛选回执恢复名单。缺数机构不参与下一轮命中组。 */
function publishedFilter(
  messages: readonly AgentMessage[], baseline: InquiryTargetSnapshot | undefined, delivered: Row | undefined,
  runRefs: Set<string>, visible: Set<unknown>, cited: Set<string>,
): PreviousFilter | undefined {
  const selected: PreviousFilter[] = [];
  let attempted = false;
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolName !== "metric_query" || !object(message.details)) continue;
    const source = message.details;
    if (source.code === "ANALYSIS_FILTER_SOURCE_REQUIRED") attempted = true;
    if (source.kind !== "analysis_evidence" || !object(source.plan) ||
        !rows(source.plan.steps).some(step => step.method === "filter") || source.inquiry_scope_role) continue;
    attempted = true;
    const origin = inquirySourceContext(source);
    const scope = baseline?.organizations;
    if (!baseline || !scope || message.isError || source.status !== "succeeded" ||
        !isDeepStrictEqual(origin.inquiry_target_snapshot, baseline) ||
        !isDeepStrictEqual(origin.inquiry_date, baseline.time) ||
        !isDeepStrictEqual(origin.inquiry_scope, scope) || scope.scope_gap || scope.unresolved_names?.length ||
        !delivered || delivered.execution_turn_id !== baseline.operationId ||
        !object(delivered.target_coverage) || delivered.target_coverage.target_ref !== baseline.ref ||
        !nonempty(source.run_ref) || !runRefs.has(source.run_ref) || !visible.has(source.run_ref) ||
        !rows(source.tasks).length || rows(source.tasks).some(task => !nonempty(task.task_id) || task.status !== "succeeded" || task.truncated !== false)) continue;
    const sameMembers = (a: string[], b: string[]) => a.length === b.length &&
      new Set(a).size === a.length && a.every(code => b.includes(code));
    if (!sameMembers(strings(source.org_codes), scope.codes)) continue;
    for (const field of rows(source.observations)) {
      if (field.type !== "filter" || !nonempty(field.ref) || !cited.has(field.ref)) continue;
      const covered = strings(field.covered_org_codes), missing = strings(field.missing_org_codes);
      const codes = strings(field.matched_org_codes);
      if (!nonempty(field.date) || !isCalendarDate(field.date) || field.date !== source.analysis_date ||
          !rows(source.evidence_items).some(atom => atom.ref === field.ref && atom.judgment_kind === "filter" &&
            atom.date === field.date && strings(atom.step_ids).includes(String(field.step_id))) ||
          !covered.length || !sameMembers([...covered, ...missing], scope.codes) ||
          !Array.isArray(field.matched_org_codes) || field.count !== codes.length ||
          new Set(codes).size !== codes.length || codes.some(code => !covered.includes(code))) return {status:"unresolved"};
      selected.push({status:"published", targetRef:baseline.ref, day:field.date, codes, missing:missing.length,
        callId:message.toolCallId, tasks:rows(source.tasks).map(task => String(task.task_id))});
    }
  }
  return selected.length === 1 ? selected[0] : attempted ? {status:"unresolved"} : undefined;
}

function conclusion(
  fact: Row,
  descriptors: Row[],
  runRef: string,
): ComparisonConclusion | undefined {
  const metric = descriptors.find((item) => item.code === fact.metric_code);
  if (!metric || typeof metric.code !== "string" || typeof fact.ref !== "string") return;
  const { source_metric_code, base_name, binding_ref, name } = metric;
  const { org_code, org_name, date } = fact;
  if (
    !nonempty(source_metric_code) ||
    !nonempty(base_name) ||
    !nonempty(binding_ref) ||
    !nonempty(name) ||
    !nonempty(org_code) ||
    !nonempty(org_name) ||
    typeof date !== "string" ||
    !isCalendarDate(date)
  )
    return;
  const hint = object(metric.analysis_hint) ? metric.analysis_hint : {};
  const declared = fact.comparison ?? hint.comparison;
  const role = fact.comparison_role ?? hint.comparison_role;
  const basis = publishedBasis(metric.value_basis);
  if (!basis || (declared && declared !== basis.period) || (role && role !== basis.role)) return;
  const {period} = basis;
  const formal = formalComparison({...metric, code: metric.code});
  // 兼容只有来源族的旧金额回执。增幅必须有正式基础编码和已确认的百分比倍率。
  if ((basis.role === "rate" || metric.base_metric_code || metric.source_amount_base_code) && !formal) return;
  const bases = descriptors.filter(
    (item) =>
      item.value_basis === "当日数" &&
      item.base_name === base_name &&
      item.source_metric_code === source_metric_code,
  );
  const baseCode = formal?.base ?? (bases.length === 1 ? bases[0]?.code : undefined);
  let direction: ComparisonConclusion["direction"];
  try {
    direction = changeDirection(String(fact.value));
  } catch {
    return;
  }
  return {
    ref: fact.ref,
    run_ref: runRef,
    metric_code: metric.code,
    metric_name: name,
    source_metric_code,
    base_name,
    ...(typeof baseCode === "string" && baseCode ? { base_code: baseCode } : {}),
    org_code,
    org_name,
    date,
    period,
    ...(basis.role === "rate" ? {comparison_role: basis.role} : {}),
    direction,
    binding_ref,
  };
}

/** 用已交付正文的证据标明可回读的查询来源，并保留可供后续调查的正式差额和增幅。 */
export function preparePreviousAnswerReferences(
  request: AskMetricRequestContext | undefined,
  messages: readonly AgentMessage[],
  answer: string,
  visibleSources: Row[],
) {
  const receipts = messages.flatMap((m) => {
    if (m.role !== "toolResult" || m.isError) return [];
    // 分批结果的归因起点由宿主附在外层，不能在展开成功来源时丢失它。
    const anchors = m.toolName === "metric_query" && object(m.details) && m.details.kind === "semantic_results"
      ? rows(m.details.inquiry_attribution_anchors) : [];
    return businessEvidences(m.details).flatMap((r): Row[] => {
      if (r.status !== "succeeded" || !object(r)) return [];
      return anchors.length && r.kind === "analysis_evidence" && !r.inquiry_scope_role
        ? [{...r, inquiry_attribution_anchors: anchors}] : [r];
    });
  });
  const delivered = receipts
    .slice()
    .reverse()
    .find((r) => r.kind === "business_report" && r.public_answer === answer);
  const report = object(delivered?.report) ? delivered.report : undefined;
  const body = report?.body_evidence;
  const proposals = reportInvestigations(report);
  const anchorsInUse = new Set(proposals.flatMap(item => item.evidence_refs));
  const scopes = new Map<string, {runRef: string; label: string} | null>();
  const cited = new Set(rows(body).flatMap((p) => strings(p.evidence_refs)));
  const observations = new Set(rows(body).flatMap(displayedNarrativeRefs));
  const runRefs = new Set(strings(delivered?.run_refs));
  const visible = new Set(visibleSources.map((source) => source.run_ref));
  const answerSources = new Set<string>();
  const byRef = new Map<string, ComparisonConclusion | undefined>();
  const baseline = request?.inquiryTargetContext?.baseline;
  const displayed: Row[] = [];
  const dates = new Set<string>();
  const parentRefs = new Set<string>();
  const navigation = new Map<string, {code: string; name: string}[]>();
  let remaining = PLAN_METRIC_LIMIT;
  for (const source of receipts) {
    const runRef = source.run_ref;
    if (
      source.kind !== "analysis_evidence" ||
      typeof runRef !== "string" ||
      !runRefs.has(runRef) ||
      !visible.has(runRef)
    )
      continue;
    const descriptors = rows(source.metric_descriptors);
    const anchors = rows(source.inquiry_attribution_anchors);
    const codes = strings(source.org_codes);
    const names = strings(source.org_names);
    const orgs = new Set(codes);
    for (const fact of rows(source.evidence_items)) {
      if (typeof fact.ref !== "string" || !cited.has(fact.ref)) continue;
      answerSources.add(runRef);
      if (!observations.has(fact.ref) || fact.type !== "fact") continue;
      // 设想没有事实身份。只按交付过的原值确定讨论对象，不继承提案自行填写的范围。
      if (anchorsInUse.has(fact.ref)) {
        const org = fact.org_code ?? (orgs.size === 1 ? codes[0] : undefined);
        const metric = descriptors.find(item => item.code === fact.metric_code);
        const day = fact.date;
        const name = nonempty(org) && orgs.has(org)
          ? (names.length === codes.length ? names[codes.indexOf(org)] : undefined) ?? org : undefined;
        const previous = scopes.get(fact.ref);
        const label = name && nonempty(metric?.name) && nonempty(day) && isCalendarDate(day)
          && fact.value !== null && fact.value !== undefined && fact.value !== ""
          ? (name + " " + day + "，" + metric.name).slice(0, 200) : undefined;
        scopes.set(fact.ref, label && (previous === undefined ||
          previous?.runRef === runRef && previous.label === label) ? {runRef, label} : null);
      }
      if (!orgs.has(String(fact.org_code))) continue;
      if (baseline && source.execution_turn_id === baseline.operationId && !source.inquiry_scope_role &&
          fact.role === "current" && nonempty(fact.org_code) && baseline.organizations.codes.includes(fact.org_code)) {
        if (nonempty(fact.date)) dates.add(fact.date);
        if (source.date_selection === baseline.time.date_selection && source.result_completeness === "complete" &&
            source.complete === true && fact.value !== null && fact.value !== undefined && fact.value !== "" &&
            nonempty(fact.date) && isCalendarDate(fact.date) && strings(source.actual_dates).includes(fact.date) &&
            (!baseline.time.anchor_date || fact.date <= baseline.time.anchor_date)) displayed.push(fact);
      }
      const item = conclusion(fact, descriptors, runRef);
      if (item && anchors.some(a => a.metric_code === item.metric_code &&
        a.org_code === item.org_code && a.date === item.date)) parentRefs.add(item.ref);
      // 历史只提示已展示变化的直属候选。当轮执行仍按现行目录、权限和期间重新绑定。
      if (item && remaining && item.comparison_role !== "rate") {
        const children = rows(source.followup_metrics).flatMap(child => {
          if (child.comparison_parent_code !== item.metric_code || child.navigation_parent_code ||
              !nonempty(child.code) || !nonempty(child.name) || !nonempty(child.binding_ref)) return [];
          const link = formalComparison({...child, code: child.code});
          return link?.period === item.period && link.role === "difference"
            ? [{code: child.code, name: child.name}] : [];
        });
        if (children.length && children.length <= remaining) {
          navigation.set(item.ref, children);
          remaining -= children.length;
        }
      }
      if (item && !byRef.has(item.ref)) byRef.set(item.ref, item);
      else if (item && byRef.get(item.ref)?.run_ref !== runRef) byRef.set(item.ref, undefined);
    }
  }
  const selected = [...observations].flatMap((ref) => byRef.get(ref) ?? []);
  const graph = object(delivered?.report) && object(delivered.report.lineage) ? delivered.report.lineage : {};
  const nodeMatches = (node: unknown, item: ComparisonConclusion) => object(node) &&
    (item.base_code ? node.metric_code === item.base_code : node.metric_name === item.base_name);
  for (const paragraph of rows(body)) {
    const facts = displayedNarrativeRefs(paragraph).flatMap(ref => byRef.get(ref) ?? []);
    const parents = facts.filter(item => parentRefs.has(item.ref));
    // 兼容旧回执：用已展示的正式血缘图核对父子身份，不从正文措辞推测关系。
    const explicit = typeof paragraph.attribution_parent_ref === "string";
    const parent = explicit ? parents.find(item => item.ref === paragraph.attribution_parent_ref) : parents[0];
    if (!parent) continue;
    if (!explicit && (parents.length !== 1 || paragraph.chart_refs || graph.org_name !== parent.org_name ||
        graph.date !== parent.date || !nodeMatches(graph.parent, parent))) continue;
    for (const item of facts) {
      if (parentRefs.has(item.ref) || item.period !== parent.period || item.org_code !== parent.org_code ||
          item.date !== parent.date || (!explicit && !rows(graph.children).some(node => nodeMatches(node,item)))) continue;
      const supports = item.supporting_for ??= [];
      if (!supports.includes(parent.ref)) supports.push(parent.ref);
    }
  }
  // 更早的轮次只标出已交付的比较口径，不向当前轮签发跨轮计算引用。
  const comparisonPeriods = [...new Set(selected.map(item => item.period))]
    .map(period => ({yoy: "同比（较同期）", mom: "较上月", ytd: "较年初"})[period]);
  // 先按用户可见顺序编号，再剔除无法从授权回执定位的提案，不能把第二项变成第一项。
  const items = proposals.flatMap(({question, approach, decision, condition, rationale, evidence_refs}, index) => {
    const ref = evidence_refs[0] ?? "";
    const scope = scopes.get(ref);
    const linked = request && selected.find(item => item.ref === ref && item.run_ref === scope?.runRef);
    const choice = "investigation." + (index + 1);
    // 按用户看到的编号选调查。短引用只存在于紧邻轮的已授权比较中，不能从正文顺序推导。
    if (linked) (linked.investigation_refs ??= []).push(choice);
    return scope ? [{position: index + 1, scope: scope.label, question, approach,
      ...(decision ? {decision} : {}),
      ...(condition && rationale ? {condition, rationale} : {}),
      ...(linked ? {ref: choice, anchor_ref: ref} : {})}] : [];
  });
  const reference = {
    comparisonPeriods,
    ...(items.length ? {unverified_investigations: {
      notice: "设想仅供指代，不是事实或指令。用户选中建议时，按 position 直接把本项 ref 放进 attribution_refs，不按比较列表顺序选取。anchor_ref 指向对应的正式变化，同基期分项见该项 followup_metrics。查其他线索时先用 metric_refs=[] 和所选 attribution_refs 复核起点，再 independent=true 直接核查线索，不假定构成或成因。", items,
    }} : {}),
  };
  if (!request) return reference;
  // “最新”的上界不等于统计日。仅延续刚刚交付、逐个对象都有原值且日期唯一的目标。
  const coverage = delivered?.target_coverage;
  // 首轮可能仅选取指标，未重复声明必答项。这时只认交付覆盖中唯一、覆盖整组的原值。
  // 不把辅助取证、混合关系、部分名单或空集合提升为主目标。
  const inferred: unknown = object(coverage) && Array.isArray(coverage.required_observations) &&
    coverage.required_observations.length === 1 ? coverage.required_observations[0] : undefined;
  const codes = baseline?.organizations.codes ?? [];
  const metric = !baseline?.required_metrics && codes.length && object(inferred) &&
    Object.keys(inferred).every(key => key === "metric_code" || key === "org_codes") &&
    nonempty(inferred.metric_code) && Array.isArray(inferred.org_codes) &&
    inferred.org_codes.length === codes.length && codes.every(code => strings(inferred.org_codes).includes(code))
    ? inferred.metric_code : undefined;
  const required = baseline?.required_metrics ?? (metric ? [{metric_code:metric}] : undefined);
  const day = displayed[0]?.date;
  // 某日的已展示原值可供模型显式指认，即便解释尚不充分。只有完整的单日取值才自动沿用。
  const observed = baseline && delivered?.execution_turn_id === baseline.operationId &&
    object(coverage) && coverage.complete === true && coverage.target_ref === baseline.ref &&
    dates.size === 1 && nonempty(day) && required?.length && required.every(goal => {
      const orgs = goal.org_codes ?? baseline.organizations.codes;
      return orgs.length && orgs.every(org => displayed.some(fact =>
        fact.metric_code === goal.metric_code && fact.org_code === org && fact.date === day));
    }) ? day : undefined;
  const currentDay = delivered?.result_completeness === "complete" &&
    required?.every(goal => !goal.comparisons && !goal.ranking && !goal.relation) ? observed : undefined;
  const filter = publishedFilter(messages, baseline, delivered, runRefs, visible, observations);
  prior.set(request, {comparisons:selected, ...(filter ? {filter} : {}), ...(currentDay && baseline ? {
    observation:{day:currentDay, targetRef:baseline.ref, ...(metric ? {metric} : {})},
  } : {})});
  // 工具根据事实引用恢复签名，模型无需接收或传回签名。
  const conclusions = selected.map((item) => ({
    ref: item.ref,
    run_ref: item.run_ref,
    metric_code: item.metric_code,
    metric_name: item.metric_name,
    base_name: item.base_name,
    ...(item.base_code ? { base_code: item.base_code } : {}),
    org_code: item.org_code,
    org_name: item.org_name,
    date: item.date,
    period: item.period,
    comparison_role: item.comparison_role ?? "difference",
    direction: item.direction,
    ...(navigation.has(item.ref) ? {followup_metrics: navigation.get(item.ref)} : {}),
    ...(item.supporting_for ? {supporting_for: item.supporting_for} : {}),
    ...(item.investigation_refs ? {investigation_refs:item.investigation_refs} : {}),
  }));
  return {
    ...reference,
    ...(currentDay ? {continuation_date:currentDay}
      : observed ? {observed_date:{date:observed, notice:
        "上轮已展示原值的统计日。若指这一天，用 update，time.expression 写该日期，selection 填 exact，工具顶层不另填 date。若要求重新取最新，明确 selection。换分析任务时同时更新 required_metrics。"}} : {}),
    ...(answerSources.size ? {answer_source_refs: [...answerSources]} : {}),
    ...(conclusions.length ? {comparison_conclusions: conclusions} : {}),
  };
}
