import {
  analysisCandidates,
  catalogBindingState,
  catalogBindingView,
  receiptBindings,
} from "../analysis/bindings.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import type { ComparisonConclusion } from "./comparisonConclusions.js";
import { formalComparison, formalDifferencePeriod } from "./comparisonIdentity.js";
import { MAX_QUERY_METRICS, PLAN_METRIC_LIMIT } from "./limits.js";

type Row = Record<string, unknown>;
const rows = (value: unknown): Row[] =>
  Array.isArray(value)
    ? value.filter((row): row is Row => row !== null && typeof row === "object")
    : [];

/** 引用只覆盖部分同向比较时，由本轮语义选择是否继承其余期间。 */
export function selectAttributionConclusions(
  prior: readonly ComparisonConclusion[],
  refs: readonly string[],
  selection: "selected" | "inherit" | undefined,
): ComparisonConclusion[] | { selected: ComparisonConclusion[]; inherit: ComparisonConclusion[] } | undefined {
  // 调查编号与事实排列独立。选择具体调查时沿用它的原基期，不自动扩展到其他同向变化。
  if (refs.some(ref => ref.startsWith("investigation."))) {
    if (selection === "inherit") return undefined;
    const anchors = new Set<ComparisonConclusion>();
    for (const ref of refs) {
      const matches = prior.filter(item => item.investigation_refs?.includes(ref));
      const anchor = matches[0];
      if (!anchor || matches.length !== 1) return undefined;
      // 同一事实可引出不同问题。分别核准所选项，仅对事实的复查去重。
      anchors.add(anchor);
    }
    return [...anchors];
  }
  const referenced = prior.filter(item => refs.includes(item.ref));
  if (referenced.length !== refs.length) return undefined;
  // 分项仍参与总项的取数和解释；仅在单独追问分项时把该分项作为下一层主项。
  function roots(items: ComparisonConclusion[]) {
    const selectedRefs = new Set(items.map(item => item.ref));
    return items.filter(item => !item.supporting_for?.some(parent => selectedRefs.has(parent)));
  }
  const chosen = roots(referenced);
  if (selection === "selected") return chosen;
  const expanded = prior.filter((item) =>
    chosen.some(
      (anchor) =>
        item.ref === anchor.ref ||
        (item.period !== anchor.period &&
          (item.comparison_role ?? "difference") === (anchor.comparison_role ?? "difference") &&
          item.direction === anchor.direction &&
          item.org_code === anchor.org_code &&
          item.date === anchor.date &&
          item.source_metric_code === anchor.source_metric_code &&
          item.base_name === anchor.base_name &&
          (!item.base_code || !anchor.base_code || item.base_code === anchor.base_code)),
    ),
  );
  const inherited = roots(expanded);
  if (selection === "inherit") return inherited;
  if (inherited.length === chosen.length && chosen.every(item => inherited.includes(item))) return chosen;
  return { selected: chosen, inherit: inherited };
}

export interface AttributionMetricScope {
  bases: string[];
  differences: string[];
  branches: { base: string; period: string }[];
}

/** 只保留后端目录签发的导航方向，不把分类关系视作加减公式。 */
export function drillLinks(pages: Row[]) {
  const children = new Map<string, Set<string>>();
  for (const page of pages) {
    if (page.error_code) continue;
    for (const {kind, parent, children: members, status} of rows(page.relations)) {
      if ((kind !== "classification" && kind !== "composition") ||
          status === "retired" || typeof parent !== "string" || !Array.isArray(members)) continue;
      const group = children.get(parent) ?? new Set<string>();
      for (const code of members)
        if (typeof code === "string" && code && code !== parent) group.add(code);
      if (group.size) children.set(parent, group);
    }
  }
  return [...children].map(([parent, group]) => ({parent, children: [...group]}));
}

type DrillScope = {bases: string[]; branches: Row[]};

// 增幅与差额可以有相同的基础编码和期间，必须以反查的正式角色为准。
function drillDifference(item: Row) {
  const {code, base_metric_code, comparison_period, value_basis} = item;
  if (typeof code !== "string" || typeof base_metric_code !== "string" ||
      (comparison_period !== "mom" && comparison_period !== "yoy" && comparison_period !== "ytd") ||
      (value_basis !== undefined && typeof value_basis !== "string")) return;
  const link = formalComparison({...item, code, base_metric_code, comparison_period});
  return link?.role === "difference" ? link : undefined;
}

/** 查询和检索都能签发目录导航。查询回执提供的是某个期间的直属关系，不能跨期复用。 */
export function followupLinks(
  request: AskMetricRequestContext,
  sources: readonly AnalysisEvidence[],
  scope: { org: string; date: string },
) {
  const current = catalogBindingState(request);
  return sources.flatMap(source => {
    if (source.execution_turn_id !== request.operationId || source.inquiry_scope_role ||
        source.result_reused || !("followup_metrics" in source)) return [];
    const issued = receiptBindings(source);
    const facts = new Set(source.evidence_items?.filter(item =>
      item.type === "fact" && item.org_code === scope.org && item.date === scope.date &&
      item.value !== undefined && item.value !== null).map(item => item.metric_code));
    const parents = new Map(source.metric_descriptors.map(metric => [metric.code, metric]));
    const bound = (code: string, signature: unknown) => typeof signature === "string" &&
      current["code:" + code] === signature && issued.get("code:" + code)?.signed === signature;
    return rows(source.followup_metrics).flatMap(child => {
      const parent = typeof child.comparison_parent_code === "string"
        ? parents.get(child.comparison_parent_code) : undefined;
      if (!parent?.base_metric_code || !parent.comparison_period || !facts.has(parent.code) ||
          formalComparison(parent)?.role !== "difference" || !drillDifference(child) ||
          child.comparison_period !== parent.comparison_period || !bound(parent.code, parent.binding_ref) ||
          typeof child.code !== "string" || !bound(child.code, child.binding_ref) ||
          typeof child.base_metric_code !== "string" || child.navigation_parent_code) return [];
      return [{parent: parent.base_metric_code, period: parent.comparison_period, children: [child.base_metric_code]}];
    });
  });
}

/** 目录只提示相邻分支。签发过同一期间父项实值的回执可以逐级延续，不预设调查深度。 */
function drillRange(scope: DrillScope, links: Row[]) {
  const roots = new Set(scope.bases);
  const first = new Map<string, Set<string>>();
  for (const {base, period} of scope.branches) {
    if (typeof base !== "string" || !roots.has(base) || typeof period !== "string") continue;
    const group = first.get(period) ?? new Set<string>();
    group.add(base);
    first.set(period, group);
  }
  const allowed = new Map<string, Set<string>>();
  const expandable = new Map<string, Set<string>>();
  for (const [period, parents] of first) {
    const issued = new Map<string, Set<string>>();
    const catalog = new Map<string, Set<string>>();
    for (const {parent, children, period: bound} of links) {
      if (typeof parent !== "string" || !Array.isArray(children) ||
          bound !== undefined && bound !== period) continue;
      const edges = bound === undefined ? catalog : issued;
      const next = edges.get(parent) ?? new Set<string>();
      for (const code of children)
        if (typeof code === "string" && code && !roots.has(code) && code !== parent) next.add(code);
      if (next.size) edges.set(parent, next);
    }
    // 只有签发过同期间父值的边才能延续调查。目录允许一批选择分组和直属项，
    // 这些项真正取值后也可作为下一批的父项。回边不能重开已走过的目录分组。
    const ready = new Set<string>();
    let frontier = parents;
    while (frontier.size) {
      const adjacent = new Set(frontier);
      for (const parent of frontier)
        for (const group of catalog.get(parent) ?? []) adjacent.add(group);
      const batch = new Set(adjacent);
      for (const group of adjacent)
        for (const child of catalog.get(group) ?? []) batch.add(child);
      const added = [...batch].filter(code => !ready.has(code));
      for (const code of added) ready.add(code);
      frontier = new Set<string>();
      for (const code of added)
        for (const child of issued.get(code) ?? [])
          if (!ready.has(child)) frontier.add(child);
    }
    expandable.set(period, ready);
    const options = new Set([...ready].filter(code => !roots.has(code)));
    if (options.size) allowed.set(period, options);
  }
  return {allowed, expandable};
}

/** 刷新目录时按同一批已核实分支选择导航，重读不能恢复越层候选。 */
export function expandableDrillParents(scope: DrillScope, links: Row[], descriptors: Row[]) {
  const {expandable} = drillRange(scope, links);
  return new Set(descriptors.flatMap(item => {
    const link = drillDifference(item);
    return link && expandable.get(link.period)?.has(link.base) && typeof item.code === "string"
      ? [item.code] : [];
  }));
}

/** 目录分页可能没有展示完整的差额族。只对可达基础项成批绑定，不自动取数。 */
export async function drillQuerySuggestion(
  request: AskMetricRequestContext, scope: DrillScope, links: Row[], signal?: AbortSignal,
) {
  const {allowed} = drillRange(scope, links);
  const bases = [...new Set([...allowed.values()].flatMap(group => [...group]))];
  if (!bases.length) return;
  const selected = bases.slice(0, Math.floor(PLAN_METRIC_LIMIT / allowed.size));
  const bound = await request.backend.analysisBindMetrics(selected, {signal, includeComparisons: true});
  const changes = rows(bound.comparison_items).filter(row =>
    typeof row.code === "string" && typeof row.binding_ref === "string" && !!row.binding_ref.trim() &&
    drillDifference(row) && typeof row.base_metric_code === "string" && selected.includes(row.base_metric_code) &&
    typeof row.comparison_period === "string" && allowed.get(row.comparison_period)?.has(row.base_metric_code));
  const candidates = rows(catalogBindingView(request, changes)).flatMap(({name, code, binding_ref}) =>
    typeof name === "string" && typeof code === "string" && typeof binding_ref === "string" && /^k\d+$/.test(binding_ref)
      ? [{name, code, binding_ref}] : []);
  if (candidates.length) return {
    method: "observe", metric_refs: candidates.map(candidate => candidate.binding_ref), candidates,
    notice: "本轮可下钻的同期间正式差额。需解释整体变化时可合批查询，已限定分项时只选对应短引用。保持原机构和日期，不混入其他引用。目录关系不作为加减公式。",
  };
}

/** 对实际请求再次反查正式差额，不能按名称猜指标族。 */
export async function verifiedDrillChanges(
  request: AskMetricRequestContext,
  refs: string[],
  scope: DrillScope,
  links: Row[],
  signal?: AbortSignal,
) {
  const {allowed, expandable} = drillRange(scope, links);
  if (!allowed.size || refs.length > MAX_QUERY_METRICS) return;
  const bindings = catalogBindingState(request);
  const codes = new Map(analysisCandidates(request).map(item => [bindings[item.binding_ref], item.code]));
  const requested = refs.flatMap(ref => {
    const code = codes.get(ref);
    return code && bindings[`code:${code}`] === ref ? [code] : [];
  });
  if (requested.length !== refs.length) return;
  const bound = await request.backend.analysisBindMetrics(requested, {signal, includeComparisons: true});
  const byCode = new Map(rows(bound.items).map(item => [item.code, item]));
  const queried = new Map<string, Set<string>>();
  const parents = new Set<string>();
  for (const code of requested) {
    const item = byCode.get(code);
    const link = item && drillDifference(item);
    if (!link || typeof item?.binding_ref !== "string" || !item.binding_ref.trim() ||
        item.binding_ref !== bindings["code:" + code] ||
        !allowed.get(link.period)?.has(link.base)) return;
    const group = queried.get(link.period) ?? new Set<string>();
    group.add(link.base);
    queried.set(link.period, group);
    if (expandable.get(link.period)?.has(link.base)) parents.add(code);
  }
  // 只提供本轮可达、且本批未选的同期间候选。不依据兄弟项数量决定是否继续调查。
  const candidates = analysisCandidates(request).flatMap(({code, name, source_metric_code, value_basis}) => {
    const period = formalDifferencePeriod(value_basis);
    return period && source_metric_code && allowed.get(period)?.has(source_metric_code) &&
      !queried.get(period)?.has(source_metric_code) && bindings["code:" + code] ? [{code, name, period}] : [];
  });
  return candidates.length ? {parents, hint: {candidates: candidates.slice(0, MAX_QUERY_METRICS)}} : {parents};
}

type DrillOption = {code: string; name: string};

/** 只重验已选起点和明确指定的观测项。目录关系用于授权范围内的导航，不代替模型选分项。 */
export async function attributionMetricCodes(
  request: AskMetricRequestContext,
  selected: readonly ComparisonConclusion[],
  requested: readonly string[],
  signal?: AbortSignal,
): Promise<
  | { codes: string[]; scope: AttributionMetricScope; unresolved: {term: string; candidates: DrillOption[]}[] }
  | { error: "unbound" | "limit"; candidates?: DrillOption[] }
> {
  const registry = catalogBindingState(request);
  const aliases = new Map(analysisCandidates(request).map(item =>
    [registry["code:" + item.code], item.code]));
  const terms = requested.map(ref => {
    const signature = registry[ref] ?? registry["code:" + ref];
    return signature ? aliases.get(signature) ?? ref : ref;
  });
  const options = new Map<string, DrillOption>();
  const parents = new Map<string, ComparisonConclusion[]>();
  const codes = new Set(selected.map((item) => item.metric_code));
  const supplementalBases = new Set<string>();
  const supplementalDifferences = new Set(
    selected.filter(item => item.comparison_role !== "rate").map(item => item.metric_code),
  );
  const branches = new Map<string, AttributionMetricScope["branches"][number]>();
  const unboundParents = selected.filter(
    (item) => registry[`code:${item.metric_code}`] !== item.binding_ref,
  );
  catalogBindingView(
    request,
    unboundParents.map((item) => ({
      code: item.metric_code,
      name: item.metric_name,
      binding_ref: item.binding_ref,
    })),
    undefined, "code",
  );
  const missingBaseCodes = [
    ...new Set(selected.filter((item) => !item.base_code).map((item) => item.metric_code)),
  ];
  const recovered = missingBaseCodes.length
    ? rows(
        (
          await request.backend.analysisBindMetrics(missingBaseCodes, {
            signal,
            includeComparisons: true,
          })
        ).items,
      )
    : [];
  for (const item of selected) {
    const match = recovered.find(
      (row) =>
        row.code === item.metric_code &&
        row.source_metric_code === item.source_metric_code &&
        row.base_name === item.base_name &&
        row.comparison_period === item.period,
    );
    const baseCode = item.base_code ?? match?.base_metric_code;
    if (typeof baseCode !== "string" || !baseCode) continue;
    const group = parents.get(baseCode) ?? [];
    group.push(item);
    parents.set(baseCode, group);
  }
  for (const [parent, group] of parents) {
    const catalog = await request.backend.analysisCatalog(parent, 1, 1, { signal });
    const children = new Set(drillLinks([catalog]).find(link => link.parent === parent)?.children);
    const rates = group.filter(item => item.comparison_role === "rate");
    const periods = new Set(group.map(item => item.period));
    const bindings = await request.backend.analysisBindMetrics([parent, ...children], {
      signal, includeComparisons: true, ...(rates.length ? {includeGrowthRates: true} : {}),
    });
    const issued = [...rows(bindings.comparison_items), ...rows(bindings.growth_rate_items)];
    const changes = issued.flatMap(row => {
      if (typeof row.code !== "string" || typeof row.binding_ref !== "string" || !row.binding_ref) return [];
      const link = formalComparison({...row, code: row.code});
      return link && (link.base === parent || children.has(link.base)) && periods.has(link.period)
        ? [{code: row.code, row, link}] : [];
    });
    for (const rate of rates) {
      const current = changes.filter(({code, row, link}) => code === rate.metric_code &&
        row.binding_ref === rate.binding_ref && link.role === "rate" && link.period === rate.period && link.base === parent);
      if (current.length !== 1) return {error: "unbound"};
    }
    const bases = [parent, ...children];
    for (const base of bases) supplementalBases.add(base);
    const points = rows(bindings.items).filter(item => typeof item.code === "string" && bases.includes(item.code));
    for (const row of [...changes.map(change => change.row), ...points]) {
      if (typeof row.code === "string" && typeof row.name === "string" &&
          typeof row.binding_ref === "string" && row.binding_ref.trim())
        options.set(row.code, {code: row.code, name: row.name});
    }
    catalogBindingView(request, points, undefined, "code");
    catalogBindingView(request, changes.map(({row}) => row), undefined, "code");
    for (const {code, link} of changes) {
      supplementalDifferences.add(code);
      if (children.has(link.base))
        branches.set(code, {base: link.base, period: link.period});
    }
  }
  const candidates = [...options.values()];
  const selectedBranches: AttributionMetricScope["branches"] = [];
  const unresolved: {term: string; candidates: DrillOption[]}[] = [];
  for (const term of new Set(terms)) {
    if (codes.has(term)) continue;
    const matches = options.has(term) ? [term] : candidates.filter(c => c.name === term).map(c => c.code);
    const code = matches[0];
    if (!code || matches.length !== 1) {
      // 已绑定但不属于所选分支的指标、歧义名称和旧短号不能按独立缺项处理。
      if (matches.length || registry[term] || registry["code:" + term] || /^k\d+$/.test(term))
        return {error: "unbound", candidates: candidates.slice(0, PLAN_METRIC_LIMIT)};
      unresolved.push({term, candidates: []});
      continue;
    }
    codes.add(code);
    const branch = branches.get(code);
    if (branch) selectedBranches.push(branch);
  }
  if (unresolved.length && !selectedBranches.length)
    return {error: "unbound", candidates: candidates.slice(0, PLAN_METRIC_LIMIT)};
  return codes.size > MAX_QUERY_METRICS ? { error: "limit" } : {
    codes: [...codes], unresolved,
    scope: {bases: [...supplementalBases], differences: [...supplementalDifferences], branches: selectedBranches},
  };
}
