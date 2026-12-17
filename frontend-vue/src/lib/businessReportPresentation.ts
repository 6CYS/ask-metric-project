import type { MetricAskDetails } from "./agentApi"
import type { AnalysisReportView, InquiryLineage, InquiryLineageNode } from "@/types/api"
import { isBusinessReportChart, withMetricChartHeading } from "./businessReportChart"

function isLineageNode(value: unknown): value is InquiryLineageNode {
  if (!value || typeof value !== "object") return false
  const node = value as Record<string, unknown>
  return [node.metric_code, node.metric_name, node.change_display, node.change_raw].every(
    field => typeof field === "string" && field.trim().length > 0,
  ) && (node.balance_display === undefined || typeof node.balance_display === "string")
    && (node.contribution_pct === undefined || typeof node.contribution_pct === "string"
      && /^[+-]?\d+(?:\.\d+)?$/.test(node.contribution_pct))
}

function isInquiryLineage(value: unknown): value is InquiryLineage {
  if (!value || typeof value !== "object") return false
  const graph = value as Record<string, unknown>
  if (![graph.org_name, graph.date, graph.comparison].every(field => typeof field === "string" && field.trim())
    || !isLineageNode(graph.parent) || !Array.isArray(graph.children)
    || !graph.children.length || !graph.children.every(isLineageNode)) return false
  const codes = [graph.parent.metric_code, ...graph.children.map(node => node.metric_code)]
  return new Set(codes).size === codes.length
}

/** 只接受完整的版本化展示契约；旧快照和异常响应保留原正文，避免静默丢失内容。 */
export function businessReportPresentation(details: MetricAskDetails): AnalysisReportView | undefined {
  const report = details.report
  const view = report?.presentation
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string")
  const profiles = ["brief", "snapshot", "trend", "diagnostic", "multi_topic"]
  const densities = ["compact", "medium", "detailed"]
  const blocks = ["summary", "data", "analysis"]
  const validLayout = (value: unknown): value is Array<"summary" | "data" | "analysis"> =>
    value === undefined || Array.isArray(value) && value.length > 0 && value.every(item => blocks.includes(item as string))
  const validLabels = (value: unknown): value is Record<string, string> =>
    value === undefined || !!value && typeof value === "object" && !Array.isArray(value)
      && Object.values(value).every(item => typeof item === "string" && item.trim())
  if (details.kind !== "business_report" || details.status !== "succeeded" || view?.version !== 1
    || typeof report?.summary !== "string" || !report.summary.trim() || typeof view.scope !== "string"
    || !strings(view.source_notices) || !strings(view.limitations) || !strings(details.gaps ?? [])
    || !Array.isArray(report.sections) || !report.sections.every(section => section && typeof section.title === "string" && typeof section.text === "string")
    || view.profile !== undefined && !profiles.includes(view.profile)
    || view.density !== undefined && !densities.includes(view.density)
    || !validLayout(view.layout) || !validLabels(view.labels)) return undefined
  if (view.body_mode !== undefined && view.body_mode !== "narrative") return undefined
  // 旧图没有机构字段，只有明细机构与整份报告的已核实范围一致时才在标题中展示。
  const scopeName = view.scope.split(" · ", 1)[0]?.trim()
  const organization = scopeName && details.rows?.length && details.rows.every(row => row.org_name === scopeName)
    ? scopeName : undefined
  const charts = Array.isArray(report.charts)
    ? report.charts.filter(isBusinessReportChart).map(chart => withMetricChartHeading(chart, organization))
    : []
  // 旧回执没有文档类型；报告编排器将一级标题和经营摘要作为固定开头。
  const legacyReport = view.document_kind === undefined && !details.narrative_repaired &&
    /^# [^\r\n]+\r?\n(?:[ \t]*\r?\n)*## 经营摘要[ \t]*(?:\r?\n|$)/.test(report.summary.trimStart())
  const documentKind = legacyReport ? "operating_report" : view.document_kind
  const singleOrganization = !details.partial_analysis && !details.truncated
    && strings(details.org_codes) && details.org_codes.length === 1 && details.org_codes[0]?.trim()
    && strings(details.run_refs) && details.run_refs.length === 1 && details.run_refs[0]?.trim()
  // 调查设想只作未核实的纯文本展示，不参与结论、图表、复制和导出。
  const investigations = Array.isArray(report.investigations) ? report.investigations.slice(0, 8).filter(item =>
    item?.status === "unverified" && (item.purpose === "follow_up" || item.purpose === "hypothesis")
    && typeof item.scope === "string" && item.scope.trim()
    && typeof item.question === "string" && item.question.trim() && Array.from(item.question).length <= 300
    && typeof item.approach === "string" && item.approach.trim() && Array.from(item.approach).length <= 500,
  ) : []
  return { summary: report.summary, sections: report.sections, scope: view.scope,
    ...(investigations.length ? { investigations } : {}),
    ...(singleOrganization ? { single_organization: true } : {}),
    ...(view.profile === "diagnostic" && isInquiryLineage(report.lineage) ? { lineage: report.lineage } : {}),
    ...(Array.isArray(view.changes) ? { changes: view.changes } : {}),
    source_notices: [...new Set(view.source_notices.filter(Boolean))], limitations: [...new Set(view.limitations.filter(Boolean))],
    gaps: [...new Set(details.gaps ?? [])], partial: details.partial_analysis === true,
    ...(report.charts !== undefined ? { charts } : {}),
    ...(documentKind ? { document_kind: documentKind } : {}),
    ...(typeof view.document_title === "string" && view.document_title.trim()
      ? { document_title: view.document_title.trim() } : {}),
    ...(view.body_mode ? { body_mode: view.body_mode } : {}),
    ...(view.default_result_view === "table" ? { default_result_view: view.default_result_view } : {}),
    ...(view.profile ? { profile: view.profile } : {}), ...(view.density ? { density: view.density } : {}),
    ...(view.layout ? { layout: view.layout } : {}), ...(view.labels ? { labels: view.labels } : {}) }
}
