import {
  analysisCandidates,
  catalogBindingState,
  catalogBindingView,
} from "../analysis/bindings.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { formalDifferencePeriod, type ComparisonConclusion } from "./comparisonConclusions.js";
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
  const referenced = prior.filter((item) => refs.includes(item.ref));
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

/** 从已选分项沿本轮目录再看两层。推荐和执行共用同一条可达性规则。 */
function drillRange(scope: DrillScope, links: Row[]) {
  const roots = new Set(scope.bases);
  const first = new Map<string, Set<string>>();
  for (const {base, period} of scope.branches) {
    if (typeof base !== "string" || !roots.has(base) || typeof period !== "string") continue;
    const group = first.get(period) ?? new Set<string>();
    group.add(base);
    first.set(period, group);
  }
  // 不能借道其他主项或未选择的直接分项。导航不随补查轮次继续扩张。
  function children(parents: Set<string>) {
    const next = new Set<string>();
    for (const {parent, children: members} of links) {
      if (typeof parent !== "string" || !parents.has(parent) || !Array.isArray(members)) continue;
      for (const code of members)
        if (typeof code === "string" && !roots.has(code)) next.add(code);
    }
    return next;
  }
  const allowed = new Map<string, Set<string>>();
  for (const [period, parents] of first) {
    const next = children(parents);
    if (next.size) allowed.set(period, new Set([...next, ...children(next)]));
  }
  return allowed;
}

/** 目录分页可能没有展示完整的差额族。只对可达基础项成批绑定，不自动取数。 */
export async function drillQuerySuggestion(
  request: AskMetricRequestContext, scope: DrillScope, links: Row[], signal?: AbortSignal,
) {
  const allowed = drillRange(scope, links);
  const bases = [...new Set([...allowed.values()].flatMap(group => [...group]))];
  if (!bases.length) return;
  const selected = bases.slice(0, Math.floor(PLAN_METRIC_LIMIT / allowed.size));
  const bound = await request.backend.analysisBindMetrics(selected, {signal, includeComparisons: true});
  const changes = rows(bound.comparison_items).filter(row =>
    typeof row.code === "string" && typeof row.binding_ref === "string" && !!row.binding_ref.trim() &&
    typeof row.base_metric_code === "string" && selected.includes(row.base_metric_code) &&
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
  const allowed = drillRange(scope, links);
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
  for (const code of requested) {
    const item = byCode.get(code);
    if (typeof item?.binding_ref !== "string" || !item.binding_ref.trim() ||
        typeof item.base_metric_code !== "string" || typeof item.comparison_period !== "string" ||
        !allowed.get(item.comparison_period)?.has(item.base_metric_code)) return;
    const group = queried.get(item.comparison_period) ?? new Set<string>();
    group.add(item.base_metric_code);
    queried.set(item.comparison_period, group);
  }
  // 仅说明目录选择是否成对；是否有数仍以查询回执为准。
  const missing = new Map<string, Set<string>>();
  const paired = new Set<string>();
  for (const [period, group] of queried) {
    const siblings = new Set<string>();
    for (const {parent, children} of links) {
      if (typeof parent !== "string" || !group.has(parent) || !Array.isArray(children) ||
          children.length !== 2 || !children.some(code => typeof code === "string" && group.has(code))) continue;
      if (children.every(code => typeof code === "string" && group.has(code))) paired.add(period);
      for (const code of children)
        if (typeof code === "string" && !group.has(code) && allowed.get(period)?.has(code)) siblings.add(code);
    }
    missing.set(period, siblings);
  }
  const candidates = analysisCandidates(request).flatMap(({code, name, source_metric_code, value_basis}) => {
    const period = formalDifferencePeriod(value_basis);
    return period && source_metric_code && missing.get(period)?.has(source_metric_code) &&
      bindings[`code:${code}`] ? [{code, name, period}] : [];
  });
  if (candidates.length) return {drill_followup: {
    notice: "同一父项下另有同期间分项。需完整解释变化且用户未限定单项时，按需合批补查尚缺项；不可仅凭目录断言因果或加减关系。",
    candidates: candidates.slice(0, MAX_QUERY_METRICS),
  }};
  return paired.size ? {drill_followup: {
    paired_periods: [...paired],
    notice: "本批已选择同级两项及其汇总。若回执有数且覆盖所问期间，请用 diagnosis 解释主要差异。更深层经营原因没有证据时列为核查建议，不再扩查目录外指标。",
  }} : {};
}

/** 按已发布结论的正式差额及同期间直接下级取数，指标编号始终来自已授权目录。 */
export async function attributionMetricCodes(
  request: AskMetricRequestContext,
  selected: readonly ComparisonConclusion[],
  requested: readonly string[],
  signal?: AbortSignal,
): Promise<{ codes: string[]; scope: AttributionMetricScope } | { error: "unbound" | "limit" }> {
  const registry = catalogBindingState(request);
  if (
    requested.some(
      (ref) =>
        !registry[ref] &&
        !registry[`code:${ref}`] &&
        !selected.some((item) => item.metric_code === ref || item.base_code === ref),
    )
  )
    return { error: "unbound" };
  const requestedBindings = new Set(
    requested.map((ref) => registry[ref] ?? registry[`code:${ref}`]).filter(Boolean),
  );
  const requestedCodes = new Set(
    analysisCandidates(request)
      .filter((metric) => requestedBindings.has(registry[metric.binding_ref]))
      .map((metric) => metric.code),
  );
  const recognized = new Set(selected.flatMap((item) => [item.metric_code, item.base_code]));
  const parents = new Map<string, ComparisonConclusion[]>();
  const codes = new Set(selected.map((item) => item.metric_code));
  const supplementalBases = new Set<string>();
  const supplementalDifferences = new Set(codes);
  const branches: AttributionMetricScope["branches"] = [];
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
    recognized.add(baseCode);
    const group = parents.get(baseCode) ?? [];
    group.push(item);
    parents.set(baseCode, group);
  }
  for (const [parent, group] of parents) {
    const catalog = await request.backend.analysisCatalog(parent, 1, 1, { signal });
    const children = new Set(drillLinks([catalog]).find(link => link.parent === parent)?.children);
    if (!children.size) continue;
    const bindings = await request.backend.analysisBindMetrics([parent, ...children], {
      signal,
      includeComparisons: true,
    });
    const comparisons = rows(bindings.comparison_items);
    // 重新核对差额所属基础指标与期间；只有对应的正式分项差额才能进入本次查询。
    const periods = new Set(
      group
        .filter((item) =>
          comparisons.some(
            (row) =>
              row.base_metric_code === parent &&
              row.code === item.metric_code &&
              row.comparison_period === item.period,
          ),
        )
        .map((item) => String(item.period)),
    );
    for (const code of children) recognized.add(code);
    for (const row of comparisons) {
      if (children.has(String(row.base_metric_code)) || row.base_metric_code === parent)
        recognized.add(String(row.code));
    }
    const explicitlySelected = new Set(
      [...children].filter(
        (code) =>
          requestedCodes.has(code) ||
          comparisons.some(
            (row) => row.base_metric_code === code && requestedCodes.has(String(row.code)),
          ),
      ),
    );
    const members = explicitlySelected.size ? explicitlySelected : children;
    const directChanges = comparisons.filter(
      (row) =>
        children.has(String(row.base_metric_code)) &&
        periods.has(String(row.comparison_period)) &&
        typeof row.code === "string" &&
        typeof row.binding_ref === "string",
    );
    if (periods.size) {
      supplementalBases.add(parent);
      for (const code of children) supplementalBases.add(code);
    }
    for (const change of directChanges) supplementalDifferences.add(String(change.code));
    const changes = directChanges.filter(row => members.has(String(row.base_metric_code)));
    catalogBindingView(request, changes);
    for (const change of changes) {
      codes.add(String(change.code));
      branches.push({base: String(change.base_metric_code), period: String(change.comparison_period)});
    }
  }
  if ([...requestedCodes].some((code) => !recognized.has(code))) return { error: "unbound" };
  return codes.size > MAX_QUERY_METRICS ? { error: "limit" } : {
    codes: [...codes], scope:{bases:[...supplementalBases], differences:[...supplementalDifferences], branches},
  };
}
