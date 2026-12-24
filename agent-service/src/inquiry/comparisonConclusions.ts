import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { businessEvidences } from "../answerEvidence.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { isCalendarDate } from "../tools/shared.js";
import { inquirySourceContext } from "./target.js";
import { changeDirection } from "./topics/decimal.js";

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(object) : []);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

type Period = "mom" | "yoy" | "ytd";
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const periods = new Map<string, Period>([
  ["较上月", "mom"],
  ["较同期", "yoy"],
  ["较年初", "ytd"],
]);

export function formalDifferencePeriod(basis: string | undefined) {
  return basis === undefined ? undefined : periods.get(basis);
}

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
  org_code: string;
  org_name: string;
  date: string;
  period: Period;
  direction: ReturnType<typeof changeDirection>;
}

type RequestIdentity = Pick<AskMetricRequestContext, "operationId">;
type FilterSelection = {targetRef: string; count: number; groupRef?: string};
const prior = new WeakMap<RequestIdentity, {
  conclusions: readonly ComparisonConclusion[];
  hasAnswerSources: boolean;
  groups: Map<string, string[]>;
  filterSelection: FilterSelection | undefined;
}>();

export function previousFilterSelection(request: RequestIdentity, targetRef: string) {
  const selection = prior.get(request)?.filterSelection;
  return selection?.targetRef === targetRef ? selection : undefined;
}

export function previousOrganizationGroups(request: RequestIdentity): ReadonlyMap<string, string[]> {
  return prior.get(request)?.groups ?? new Map<string, string[]>();
}
export function getPriorComparisonConclusions(
  request: AskMetricRequestContext,
): readonly ComparisonConclusion[] {
  return prior.get(request)?.conclusions ?? [];
}

/** 仅提示续问可回读，不能代替 analysis_read 的分支归属及权限复核。 */
export function hasPreviousAnswerSources(request: RequestIdentity) {
  return prior.get(request)?.hasAnswerSources === true;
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
  const period = formalDifferencePeriod(String(metric.value_basis));
  if (!period || (declared && declared !== period) || (role && role !== "difference")) return;
  const bases = descriptors.filter(
    (item) =>
      item.value_basis === "当日数" &&
      item.base_name === base_name &&
      item.source_metric_code === source_metric_code,
  );
  const baseCode = metric.base_metric_code ?? (bases.length === 1 ? bases[0]?.code : undefined);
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
    direction,
    binding_ref,
  };
}

/** 用已交付正文的证据标明可回读的查询来源，并保留可供归因追问的正式差额。 */
export function preparePreviousAnswerReferences(
  request: AskMetricRequestContext,
  messages: readonly AgentMessage[],
  answer: string,
  visibleSources: Row[],
  scopes?: ReadonlyMap<string, string[]>,
) {
  const receipts = messages.flatMap((m) =>
    m.role === "toolResult" && !m.isError
      ? businessEvidences(m.details).flatMap((r) =>
          r.status === "succeeded" && object(r) ? [r] : [],
        )
      : [],
  );
  const delivered = receipts
    .slice()
    .reverse()
    .find((r) => r.kind === "business_report" && r.public_answer === answer);
  const body = object(delivered?.report) ? delivered.report.body_evidence : undefined;
  const cited = new Set(rows(body).flatMap((p) => strings(p.evidence_refs)));
  const runRefs = new Set(strings(delivered?.run_refs));
  const visible = new Map(visibleSources.map((source) => [source.run_ref, source]));
  const answerSources = new Set<string>();
  const groups = new Map<string, string[]>(scopes);
  const groupChoices: Row[] = [];
  let filterSelection: FilterSelection | undefined;
  const organizations = new Map<string, {org_code: string; org_name: string; run_refs: string[]}>();
  const byRef = new Map<string, ComparisonConclusion | undefined>();
  const parentRefs = new Set<string>();
  for (const source of receipts) {
    const runRef = source.run_ref;
    const conditions = visible.get(runRef);
    if (
      source.kind !== "analysis_evidence" ||
      typeof runRef !== "string" ||
      !runRefs.has(runRef) ||
      !conditions
    )
      continue;
    const descriptors = rows(source.metric_descriptors);
    const anchors = rows(source.inquiry_attribution_anchors);
    const orgs = new Set(strings(source.org_codes));
    // 仅暴露已授权、已引用的结果组。查询全集仍保留，下一问显式选组时再复核成员权限。
    const summaryOnly = delivered?.inquiry_summary_only || source.inquiry_summary_only;
    if (!source.inquiry_scope_role) {
      const offer = (date: unknown, members: unknown, count: unknown, description: Row) => {
        const codes = strings(members);
        if (summaryOnly || !nonempty(date) || !isCalendarDate(date) || !codes.length || codes.length !== count ||
            new Set(codes).size !== count || !codes.every(code => orgs.has(code))) return;
        const ref = "g" + createHash("sha256").update(JSON.stringify([runRef, date, codes])).digest("hex").slice(0, 12);
        if (groups.has(ref)) return;
        groups.set(ref, codes);
        groupChoices.push({group_ref: ref, date, count, ...description});
        return ref;
      };
      const filters = rows(source.observations).filter(item =>
        item.type === "filter" && nonempty(item.ref) && cited.has(item.ref));
      // 单一来源的筛选结果与原查询范围不同，跨轮不能把两者视为同一份名单。
      const target = runRefs.size === 1 && filters.length ? inquirySourceContext(source).inquiry_target_snapshot : undefined;
      if (target && filters.every(item => item.count === 0))
        filterSelection = {targetRef: target.ref, count: 0};
      for (const item of filters) {
        if (item.count === 0 && nonempty(item.count_text)) {
          groupChoices.push({date: item.date, count: 0, condition: item.count_text});
          continue;
        }
        const groupRef = offer(item.date, item.matched_org_codes, item.count, {condition: item.count_text ?? item.text});
        if (target && filters.length === 1 && groupRef && typeof item.count === "number" && item.count < target.organizations.codes.length)
          filterSelection = {targetRef: target.ref, count: item.count, groupRef};
      }
      const verified = object(source.verified_findings) ? source.verified_findings : {};
      const facts = rows(source.evidence_items).filter(f => f.type === "fact");
      for (const summary of rows(verified.direction_groups)) {
        const refs = new Set(strings(summary.input_refs));
        const citedCodes = new Set(facts.filter(f => nonempty(f.ref) && refs.has(f.ref) && cited.has(f.ref))
          .map(f => f.org_code));
        for (const group of rows(summary.groups)) {
          if (!object(group.directions) || !strings(group.org_codes).some(code => citedCodes.has(code))) continue;
          const directions = Object.entries(group.directions).map(([code, direction]) =>
            [descriptors.find(metric => metric.code === code)?.name ?? code, direction]);
          offer(summary.date, group.org_codes, group.count, {directions});
        }
      }
    }
    // 只提供已交付正文直接引用的具名事实，避免把榜单、筛选全集或独立参考当成追问对象。
    const named = !summaryOnly &&
      !source.inquiry_scope_role && !(object(source.inquiry_scope) && source.inquiry_scope.scope) &&
      !rows(conditions.methods).some(step => step.method === "ranking" || step.method === "filter");
    const names = new Map(named ? rows(conditions.organizations).map(org => [org.code, org.name]) : []);
    for (const fact of rows(source.evidence_items)) {
      if (typeof fact.ref !== "string" || !cited.has(fact.ref)) continue;
      answerSources.add(runRef);
      if (fact.type !== "fact" || !orgs.has(String(fact.org_code))) continue;
      const {org_code, org_name} = fact;
      if (nonempty(org_code) && nonempty(org_name) && names.get(org_code) === org_name) {
        const entry = organizations.get(org_code) ?? {org_code, org_name, run_refs: []};
        if (!entry.run_refs.includes(runRef)) entry.run_refs.push(runRef);
        organizations.set(org_code, entry);
      }
      const item = conclusion(fact, descriptors, runRef);
      if (item && anchors.some(a => a.metric_code === item.metric_code &&
        a.org_code === item.org_code && a.date === item.date)) parentRefs.add(item.ref);
      if (item && !byRef.has(item.ref)) byRef.set(item.ref, item);
      else if (item && byRef.get(item.ref)?.run_ref !== runRef) byRef.set(item.ref, undefined);
    }
  }
  const selected = [...cited].flatMap((ref) => byRef.get(ref) ?? []);
  const graph = object(delivered?.report) && object(delivered.report.lineage) ? delivered.report.lineage : {};
  const nodeMatches = (node: unknown, item: ComparisonConclusion) => object(node) &&
    (item.base_code ? node.metric_code === item.base_code : node.metric_name === item.base_name);
  for (const paragraph of rows(body)) {
    const facts = strings(paragraph.evidence_refs).flatMap(ref => byRef.get(ref) ?? []);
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
  prior.set(request, { conclusions: selected, hasAnswerSources: answerSources.size > 0, groups, filterSelection });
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
    direction: item.direction,
    ...(item.supporting_for ? {supporting_for: item.supporting_for} : {}),
  }));
  return {
    ...(answerSources.size ? {answer_source_refs: [...answerSources]} : {}),
    ...(groupChoices.length ? {answer_groups: groupChoices} : {}),
    ...(organizations.size ? {answer_organizations: [...organizations.values()]} : {}),
    ...(conclusions.length ? {comparison_conclusions: conclusions} : {}),
  };
}
