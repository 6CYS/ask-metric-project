import type { ChatResponse } from "@/types/api"
import { getResultCellValue, getResultColumnLabel, normalizeResultColumn, resultValuePresentation } from "@/lib/resultColumns"

export type ResultView = "line" | "vertical_bar" | "horizontal_bar" | "table"

export type VisualizationPoint = {
  label: string
  value: number
  row: Record<string, unknown>
  // 旧版比较的两个点共用一行，须记录各自取值列，不能用缩放后的数值反推。
  sourceField?: "left_value" | "right_value"
}

export type VisualizationDecision = {
  defaultView: ResultView
  allowedViews: ResultView[]
  categoryLabel?: string
  valueField?: string
  valueLabel?: string
  unit?: string
  points: VisualizationPoint[]
  reason: string
}

export const MAX_TREND_CHART_POINTS = 24
export const MAX_RANKING_CHART_POINTS = 20
export const MAX_COMPARISON_CHART_POINTS = 15

export function resolveResultVisualization(response: ChatResponse): VisualizationDecision {
  const result = response.result
  const rows = result?.table?.rows ?? []
  const tableOnly = (reason: string): VisualizationDecision => ({
    defaultView: "table",
    allowedViews: ["table"],
    points: [],
    reason,
  })
  if (!result || !rows.length) return tableOnly("结果为空")

  // 报告已选图或明确不配图时，明细不自动补图。旧回执沿用可比结果的默认视图。
  const report = response.analysis_report
  const withPreference = (decision: VisualizationDecision): VisualizationDecision => ({
    ...decision,
    defaultView: report?.charts !== undefined || report?.default_result_view === "table" || decision.points.length < 3
      ? "table" : decision.defaultView,
  })
  const organizations = uniqueText(rows, "org_name")
  const metrics = uniqueText(rows, "metric_name")
  const dates = uniqueText(rows, "stat_date")
  const units = uniqueText(rows, "unit")
  // 与明细统一列名规则。两列归一到同名时无法明确来源，保留原表。
  const columns = new Set<string>()
  for (const row of rows) {
    const keys = Object.keys(row).map(normalizeResultColumn)
    if (new Set(keys).size !== keys.length) return tableOnly("结果列名存在歧义")
    for (const key of keys) columns.add(key)
  }
  const legacyComparison = result.type === "entity_compare" && (columns.has("left_org") || columns.has("right_org"))
  if (legacyComparison && (columns.has("org_name") || columns.has("org_code")
    || !rows.every(row => chartText(row.left_org) && chartText(row.right_org)))) {
    return tableOnly("机构比较明细的结构不一致")
  }
  if (!consistentOrganizations(rows, columns, legacyComparison)) return tableOnly("机构编码与名称无法对应")
  const inconsistent = ["metric_code", "value_basis", "frequency", "quantity_kind", "value_policy", "unit"].some(field =>
    columns.has(field) && new Set(rows.map(row => chartText(getResultCellValue(row, field)))).size > 1)
  if (inconsistent || (columns.has("metric_code") && rows.some(row => !chartText(getResultCellValue(row, "metric_code"))))) {
    return tableOnly("指标编码或统计口径不一致")
  }
  // 单位和统计口径不完整时保留明细，不能用柱高暗示可比性。
  const rawSameMetric = rows.every(row => row.value_policy === "source_raw_v1")
    && uniqueText(rows, "metric_code").length === 1
    && rows.every(row => typeof row.metric_code === "string" && row.metric_code.trim())
  if (!rawSameMetric && (units.length !== 1 || rows.some(row => !chartText(row.unit)))) {
    return tableOnly("单位未知或不一致")
  }
  // 百分比原值可能是小数比率或百分数；当前结果未声明编码，不能直接当作纵轴值。
  if (["%", "％", "百分比", "比例"].includes(units[0] ?? "")) {
    return tableOnly("比例数值编码尚未明确")
  }
  if (!legacyComparison && rows.some(row => ["org_name", "metric_name", "stat_date"].some(field => !chartText(row[field])))) {
    return tableOnly("指标、机构或统计日期不完整")
  }

  if (result.type === "metric_trend" || (
    result.type !== "metric_ranking" && result.type !== "entity_compare"
    && organizations.length === 1 && metrics.length === 1 && dates.length >= 3
  )) {
    if (!columns.has("org_code") && report?.single_organization !== true) {
      return tableOnly("缺少可确认同一机构的编码，无法连接趋势")
    }
    if (rows.length > MAX_TREND_CHART_POINTS) {
      return tableOnly(`趋势结果超过${MAX_TREND_CHART_POINTS}个数据点`)
    }
    if (organizations.length !== 1 || metrics.length !== 1) {
      return tableOnly("趋势结果包含多个机构或指标，暂不生成单序列图表")
    }
    const points = rows
      .map((row) => ({
        label: chartText(row.stat_date),
        value: rowValue(row, "metric_value"),
        row,
      }))
      .filter((point): point is VisualizationPoint => Boolean(point.label) && point.value !== null)
      .sort((left, right) => left.label.localeCompare(right.label))
    if (
      points.length >= 3
      && points.length === rows.length
      && new Set(points.map((point) => point.label)).size === points.length
    ) {
      return withPreference(buildDecision({
        defaultView: "line",
        allowedViews: ["line", "vertical_bar", "table"],
        categoryField: "stat_date",
        valueField: "metric_value",
        points,
        reason: "至少三个有效时间点的趋势结果",
      }))
    }
    return tableOnly("趋势数据不足三个有效时间点")
  }

  const signedRows = (result.type === "metric_query" || result.type === "metric_ranking")
    && metrics.length === 1 && dates.length === 1
    ? signedRankingRows(rows) : undefined
  const rankingRows = signedRows ?? (result.type === "metric_ranking" ? rows : undefined)
  if (rankingRows) {
    if (rankingRows.length > MAX_RANKING_CHART_POINTS) {
      return tableOnly(`排名结果超过${MAX_RANKING_CHART_POINTS}行`)
    }
    if (metrics.length !== 1 || dates.length !== 1) return tableOnly("排名结果指标或统计日期不一致")
    const points = pointsFromRows(rankingRows, "org_name", "metric_value")
    if (points.length >= 2 && points.length === rankingRows.length
      && uniqueText(rankingRows, "org_name").length === points.length) {
      return withPreference(buildDecision({
        defaultView: "horizontal_bar",
        allowedViews: ["horizontal_bar", "table"],
        categoryField: "org_name",
        valueField: "metric_value",
        points,
        reason: "Top-N 或 Bottom-N 排名结果",
      }))
    }
    return tableOnly("排名结果不足两个有效机构")
  }

  if (result.type === "entity_compare") {
    if (metrics.length > 1 || dates.length > 1) return tableOnly("机构比较指标或统计日期不一致")
    const points = comparisonPoints(rows, legacyComparison)
    if (points.length >= 2 && points.length <= MAX_COMPARISON_CHART_POINTS) {
      return withPreference(buildDecision({
        defaultView: "horizontal_bar",
        allowedViews: ["horizontal_bar", "table"],
        categoryField: "org_name",
        valueField: "metric_value",
        points,
        reason: "少量机构比较结果",
      }))
    }
    return tableOnly("机构比较数据不适合绘图")
  }

  if (
    organizations.length >= 2
    && organizations.length <= MAX_COMPARISON_CHART_POINTS
    && metrics.length === 1
    && dates.length === 1
  ) {
    const points = pointsFromRows(rows, "org_name", "metric_value")
    if (points.length >= 2 && points.length === rows.length && organizations.length === points.length) {
      return withPreference(buildDecision({
        defaultView: "horizontal_bar",
        allowedViews: ["horizontal_bar", "table"],
        categoryField: "org_name",
        valueField: "metric_value",
        points,
        reason: "同一指标的少量机构比较",
      }))
    }
  }

  // 同日同单位的多个指标可能分别是余额和不同基期的增量。跨指标柱图使用回答中已核验的配图。
  return tableOnly("结果结构不属于当前可视化范围")
}

/** 旧快照可能仅有名称。有编码时逐对核实，禁止把同名机构串成趋势，或把别名当作不同机构。 */
function consistentOrganizations(rows: Record<string, unknown>[], columns: Set<string>, legacyComparison: boolean) {
  const fields = legacyComparison
    ? [["left_org", "left_org_code"], ["right_org", "right_org_code"]] as const
    : [["org_name", "org_code"]] as const
  if (!fields.some(([, code]) => columns.has(code))) return true
  const codes = new Map<string, string>()
  for (const row of rows) {
    for (const [nameField, codeField] of fields) {
      const name = chartText(row[nameField])
      const code = chartText(getResultCellValue(row, codeField))
      if (!name || !code || (codes.has(name) && codes.get(name) !== code)) return false
      codes.set(name, code)
    }
  }
  return new Set(codes.values()).size === codes.size
}

/** 排名明细包含比较范围内的其他机构，图上只展示同一方向的已签发名次。 */
function signedRankingRows(rows: Record<string, unknown>[]) {
  const ranked = rows.filter(row => (row.rank ?? row.rank_position ?? null) !== null)
  const position = ranked[0]?.rank_position
  if (position !== "top" && position !== "bottom") return undefined
  if (!ranked.every(row => row.rank_position === position && typeof row.rank === "number"
    && Number.isSafeInteger(row.rank) && row.rank > 0)) return undefined
  if (new Set(ranked.map(row => row.rank)).size !== ranked.length) return undefined
  return ranked.sort((left, right) => Number(left.rank) - Number(right.rank))
}

function buildDecision(input: {
  defaultView: ResultView
  allowedViews: ResultView[]
  categoryField: string
  valueField: string
  points: VisualizationPoint[]
  reason: string
}): VisualizationDecision {
  const sample = input.points[0]?.row ?? {}
  const presentations = input.points.map(point => resultValuePresentation(point.row))
  if (presentations.length && presentations.every(value => value && value.unit === presentations[0]!.unit
    && /^[+-]?\d+(?:\.\d+)?$/.test(value.value) && Number.isFinite(Number(value.value)))) {
    const metricNames = uniqueText(input.points.map(point => point.row), "metric_name")
    return { defaultView: input.defaultView, allowedViews: input.allowedViews,
      categoryLabel: getResultColumnLabel(input.categoryField), valueField: input.valueField,
      valueLabel: metricNames.length === 1 ? metricNames[0] : getResultColumnLabel(input.valueField),
      unit: presentations[0]!.unit,
      points: input.points.map((point, index) => ({...point, value: Number(presentations[index]!.value)})), reason: input.reason }
  }
  const rawUnit = chartText(sample.unit)
  const monetaryScale = rawUnit === "元" ? 1 : rawUnit === "万元" ? 10000 : rawUnit === "亿元" ? 100000000 : null
  const maxAmount = monetaryScale === null ? 0 : Math.max(...input.points.map(point => Math.abs(point.value) * monetaryScale))
  const unit = monetaryScale === null ? rawUnit : maxAmount >= 100000000 ? "亿元" : maxAmount >= 10000 ? "万元" : "元"
  const scale = monetaryScale === null ? 1 : monetaryScale / (unit === "亿元" ? 100000000 : unit === "万元" ? 10000 : 1)
  const metricNames = uniqueText(input.points.map(point => point.row), "metric_name")
  return {
    defaultView: input.defaultView,
    allowedViews: input.allowedViews,
    categoryLabel: getResultColumnLabel(input.categoryField),
    valueField: input.valueField,
    valueLabel: metricNames.length === 1 ? metricNames[0] : getResultColumnLabel(input.valueField),
    unit,
    points: input.points.map(point => ({ ...point, value: point.value * scale })),
    reason: input.reason,
  }
}

function comparisonPoints(rows: Record<string, unknown>[], legacyComparison: boolean): VisualizationPoint[] {
  // 新响应的表格只承载原始明细，每个机构一行；兼容旧会话中左右值结构。
  if (!legacyComparison) {
    const points = pointsFromRows(rows, "org_name", "metric_value")
    return points.length === rows.length && uniqueText(rows, "org_name").length === rows.length ? points : []
  }
  const points: VisualizationPoint[] = []
  for (const row of rows) {
    const pairs = [
      [row.left_org, "left_value"],
      [row.right_org, "right_value"],
    ] as const
    for (const [label, sourceField] of pairs) {
      const value = toNumber(row[sourceField])
      const name = chartText(label)
      if (name && value !== null) {
        points.push({ label: name, value, row, sourceField })
      }
    }
  }
  return deduplicatePoints(points)
}

function pointsFromRows(
  rows: Record<string, unknown>[],
  categoryField: string,
  valueField: string,
): VisualizationPoint[] {
  return rows
    .map((row) => ({
      label: chartText(row[categoryField]),
      value: rowValue(row, valueField),
      row,
    }))
    .filter((point): point is VisualizationPoint => Boolean(point.label) && point.value !== null)
}

function deduplicatePoints(points: VisualizationPoint[]) {
  const seen = new Set<string>()
  return points.filter((point) => {
    if (seen.has(point.label)) return false
    seen.add(point.label)
    return true
  })
}

function chartText(value: unknown) {
  if (typeof value === "string") return value.trim()
  return typeof value === "number" && Number.isFinite(value) ? String(value) : ""
}

function uniqueText(rows: Record<string, unknown>[], field: string) {
  return [...new Set(rows
    .map((row) => chartText(row[field]))
    .filter(Boolean))]
}

function toNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string" || !value.trim()) return null
  const numeric = value.replace(/,/g, "").trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric)) return null
  const parsed = Number(numeric)
  return Number.isFinite(parsed) ? parsed : null
}

function rowValue(row: Record<string, unknown>, valueField: string) {
  // 报告明细可同时携带展示文案和原值；仅用原值绘图，不剥离文案中的单位猜测金额。
  return toNumber(valueField === "metric_value" && "raw_value" in row ? row.raw_value : row[valueField])
}
