import {
  analysisCandidates,
  catalogBindingState,
  catalogBindingView,
} from "../analysis/bindings.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import type { ComparisonConclusion } from "./comparisonConclusions.js";
import { MAX_QUERY_METRICS } from "./limits.js";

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
    const children = new Set<string>();
    for (const relation of rows(catalog.relations)) {
      if (
        relation.parent !== parent ||
        !["classification", "composition"].includes(String(relation.kind))
      )
        continue;
      if (Array.isArray(relation.children)) {
        for (const code of relation.children)
          if (typeof code === "string" && code !== parent) children.add(code);
      }
    }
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
    for (const change of changes) codes.add(String(change.code));
  }
  if ([...requestedCodes].some((code) => !recognized.has(code))) return { error: "unbound" };
  return codes.size > MAX_QUERY_METRICS ? { error: "limit" } : {
    codes: [...codes], scope:{bases:[...supplementalBases], differences:[...supplementalDifferences]},
  };
}
