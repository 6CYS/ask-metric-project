export const testPlanMetrics = [
  { code: "LOAN", name: "贷款余额", unit: "元", binding_ref: "signed:LOAN" },
  { code: "NPL", name: "不良贷款余额", unit: "元", binding_ref: "signed:NPL" },
  { code: "COVERAGE", name: "拨备覆盖率", unit: "%", binding_ref: "signed:COVERAGE" },
];

export function testLoanPlan(id = "admin-created-loan-plan") {
  return {
    id, title: "贷款质量", text: "分析贷款质量", enabled: true, batch_query_enabled: true,
    metric_codes: testPlanMetrics.map(metric => metric.code),
    query_policy: {
      date_policy: "common_core_snapshot" as const, single_org_date_policy: "per_metric_latest" as const,
      core_metric_codes: ["LOAN", "NPL"], rank_metric_codes: ["NPL"], compare_pairs: [],
    },
  };
}
