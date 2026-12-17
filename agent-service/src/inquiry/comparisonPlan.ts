import type {AnalysisCandidate} from "../analysis/bindings.js";
import {formalComparison, publishedBasis} from "./comparisonIdentity.js";
import {InquiryTargetError, type InquiryTargetSnapshot} from "./target.js";

type Measures = NonNullable<InquiryTargetSnapshot["required_metrics"]>;
type Period = NonNullable<Measures[number]["comparisons"]>[number];

export function isChangeMetric(metric?: AnalysisCandidate) {
  return !!metric && !!(formalComparison(metric) || publishedBasis(metric.value_basis));
}

/** 用户未限定变化类型时保留各自唯一的正式结果。同一角色有多种口径不能任选一个。 */
export function publishedChoices(
  catalog: readonly AnalysisCandidate[], code: string, period: Period, role?: Measures[number]["comparison_role"],
) {
  const roles = new Map<string, AnalysisCandidate>();
  for (const item of catalog) {
    const link = formalComparison(item);
    if (link?.base !== code || link.period !== period || role && role !== link.role) continue;
    if (roles.has(link.role)) return [];
    roles.set(link.role, item);
  }
  return [...roles.values()];
}

/** 同日观察时保留模型所选原值，只合入它在本次目标声明中明确要求的正式比较。
 * 不改两期原值法、分机构目标或辅助查询，目录冲突不影响其他可独立核实的项。
 */
export function observationBatch(
  requirements: Measures, selected: readonly AnalysisCandidate[], catalog: readonly AnalysisCandidate[], periods?: Period[],
) {
  const codes = new Set(selected.map(item => item.code));
  const refs = new Set(selected.map(item => item.binding_ref));
  for (const goal of requirements) {
    if (!codes.has(goal.metric_code) || goal.org_codes?.length || goal.ranking ||
        goal.comparison_basis === "period_values") continue;
    for (const period of goal.comparisons ?? []) {
      if (periods && !periods.includes(period)) continue;
      for (const metric of publishedChoices(catalog, goal.metric_code, period, goal.comparison_role))
        refs.add(metric.binding_ref);
    }
  }
  return [...refs];
}

function ambiguous(message: string, resolution?: unknown): never {
  throw new InquiryTargetError("ANALYSIS_COMPARISON_BASIS_REQUIRED", message, "target_comparison", resolution);
}

/** 只消费已解析的目标。返回执行批次，不将目录推荐、取数方法或局部期间写回用户要求。 */
export function comparisonBatch(
  requirements: Measures, selected: readonly AnalysisCandidate[], catalog: readonly AnalysisCandidate[],
  periods?: Period[], basis?: "period_values",
) {
  const goals = requirements.filter(goal => goal.comparisons?.length);
  if (!goals.length || !selected.some(metric => goals.some(goal => goal.metric_code === metric.code))) return;
  const refs = new Set<string>();
  const raw = new Set<Period>();
  for (const metric of selected) {
    const direct = goals.filter(goal => goal.metric_code === metric.code);
    if (!direct.length)
      ambiguous("本批比较对象和基期不能一一对应，请按实际比较期查询。", {metric_code: metric.code});
    const requested = new Set(direct.flatMap(goal => goal.comparisons ?? []));
    for (const period of periods ?? requested) {
      const applicable = direct.filter(goal => goal.comparisons?.includes(period));
      if (!applicable.length)
        ambiguous("本批比较期与已确认的目标不一致，补查时请单独选择所需期间。", {metric_code:metric.code, period});
      const formal = applicable.filter(goal => goal.comparison_basis !== "period_values");
      if (!formal.length || basis && applicable.length !== formal.length) {
        raw.add(period);
        continue;
      }
      for (const goal of formal) {
        const options = publishedChoices(catalog, metric.code, period, goal.comparison_role);
        if (!options.length)
          ambiguous("未能唯一核定所需的正式变化口径。请核对目录，不能直接换用其他口径。",
            {metric_code:metric.code, period, comparison_role:goal.comparison_role});
        for (const option of options) refs.add(option.binding_ref);
      }
    }
  }
  if (raw.size) {
    if (refs.size || selected.some(metric => [...raw].some(period => !goals.some(goal =>
        goal.metric_code === metric.code && goal.comparison_basis === "period_values" &&
        goal.comparisons?.includes(period)))))
      ambiguous("本批混合了不同基期或口径，请按相同的原值比较期间分别取数。");
    return {method: "compare" as const, comparisons: [...raw]};
  }
  return {method: "observe" as const, metric_refs: [...refs]};
}
