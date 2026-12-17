/** 只按正式目录和执行元数据核对比较身份。名称、历史短号和展示单位不能决定角色。 */
type Period = "mom" | "yoy" | "ytd";
export type ComparisonRole = "difference" | "rate";
interface ComparisonDescriptor {
  code: string;
  base_metric_code?: unknown;
  source_amount_base_code?: unknown;
  value_basis?: unknown;
  comparison_period?: unknown;
  growth_period?: unknown;
  value_policy?: unknown;
  value_encoding?: unknown;
  source_value_encoding?: unknown;
  analysis_hint?: unknown;
}

const periods = new Map<string, Period>([
  ["较上月", "mom"],
  ["较同期", "yoy"],
  ["较年初", "ytd"],
]);

export function formalDifferencePeriod(basis: string | undefined) {
  return basis === undefined ? undefined : periods.get(basis);
}

export function publishedBasis(basis: unknown) {
  if (typeof basis !== "string") return;
  const role: ComparisonRole = basis.endsWith("增幅") ? "rate" : "difference";
  const period = periods.get(role === "rate" ? basis.slice(0, -2) : basis);
  return period && {period, role};
}

export function formalComparison(metric: ComparisonDescriptor) {
  const {value_basis: basis, analysis_hint: hint} = metric;
  const identity = publishedBasis(basis);
  const period = identity?.period ?? (basis ? undefined : metric.growth_period ?? metric.comparison_period);
  const role: ComparisonRole = identity?.role ?? (metric.growth_period ? "rate" : "difference");
  const base = metric.base_metric_code ?? metric.source_amount_base_code;
  if ((period !== "mom" && period !== "yoy" && period !== "ytd") ||
      typeof base !== "string" || !base || base === metric.code ||
      metric.source_amount_base_code && metric.source_amount_base_code !== base ||
      metric.comparison_period && metric.comparison_period !== period ||
      metric.growth_period && (metric.growth_period !== period || role !== "rate")) return;
  if (hint && typeof hint === "object" && (
    "comparison" in hint && hint.comparison && hint.comparison !== period ||
    "comparison_role" in hint && hint.comparison_role && hint.comparison_role !== role
  )) return;
  const encoding = metric.value_policy === "source_raw_v1" ? metric.source_value_encoding : metric.value_encoding;
  if (role === "rate" && encoding !== "ratio" && encoding !== "percent") return;
  const verifiedPeriod: Period = period;
  return {base, period: verifiedPeriod, role};
}
