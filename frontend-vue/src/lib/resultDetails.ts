import {
  formatResultTableValue,
  getResultCellValue,
  getResultValueTooltip,
  normalizeResultColumn,
} from "./resultColumns"

export type ResultDetailRow = {
  org_name: unknown
  org_code: unknown
  metric_name: unknown
  stat_date: unknown
  metric_value: unknown
  valueColumn: string
  source: Record<string, unknown>
}

const detailValues = [
  ["metric_value", ""],
  ["current_value", "本期值"],
  ["base_value", "基期值"],
  ["left_value", ""],
  ["right_value", ""],
  ["difference", "差值"],
  ["change_rate", "变化率"],
  ["ratio", "比值"],
  ["mom_change", "较上月"],
  ["yoy_change", "较同期"],
  ["ytd_change", "较年初"],
  ["share", "占比"],
] as const

/** 只投影已返回的值，不做业务计算；宽表比较值转为逐行明细，原始行留作格式和来源依据。 */
export function getResultDetailRows(rows: Record<string, unknown>[]): ResultDetailRow[] {
  return rows.flatMap((source) => {
    const read = (column: string) => getResultCellValue(source, column)
    const available = new Set(Object.keys(source).map(normalizeResultColumn))
    const fields: ReadonlyArray<readonly [string, string]> = detailValues.filter(([column]) =>
      available.has(column),
    )
    const selected = fields.length
      ? fields
      : read("rank") !== undefined
        ? ([["rank", "排名"]] as const)
        : ([["metric_value", ""]] as const)
    return selected.map(([valueColumn, label]) => {
      const name = read("metric_name")
      // 仅在同一源行拆出多个数值或展示派生值时补充项目标签，不冒充新的正式指标。
      const suffix = label && (selected.length > 1 || valueColumn !== "current_value") ? label : ""
      const currentDate = read("current_date") ?? read("stat_date")
      const baseDate = read("base_date")
      const comparisonDate =
        typeof baseDate === "string" && baseDate && typeof currentDate === "string" && currentDate
          ? `${baseDate} 至 ${currentDate}`
          : currentDate
      const leftOrg = read("left_org")
      const rightOrg = read("right_org")
      const organization =
        valueColumn === "left_value"
          ? leftOrg
          : valueColumn === "right_value"
            ? rightOrg
            : (read("org_name") ??
              (typeof leftOrg === "string" && typeof rightOrg === "string"
                ? `${leftOrg} / ${rightOrg}`
                : undefined))
      return {
        org_name: organization,
        org_code:
          valueColumn === "left_value"
            ? read("left_org_code")
            : valueColumn === "right_value"
              ? read("right_org_code")
              : read("org_code"),
        metric_name: suffix
          ? typeof name === "string" && name
            ? `${name}（${suffix}）`
            : suffix
          : name,
        stat_date:
          valueColumn === "metric_value"
            ? (read("stat_date") ?? read("available_period"))
            : valueColumn === "base_value"
              ? baseDate
              : ["difference", "change_rate", "ratio"].includes(valueColumn)
                ? comparisonDate
                : (currentDate ?? read("available_period")),
        metric_value: read(valueColumn),
        valueColumn,
        source,
      }
    })
  })
}

/** 四列之外的基期角色和名次保留在对应单元格提示中。 */
export function getResultDetailTooltip(row: ResultDetailRow, column: string) {
  if (column === "metric_value")
    return getResultValueTooltip(row.metric_value, row.valueColumn, row.source)
  if (column === "stat_date") {
    const role = getResultCellValue(row.source, "value_role")
    return typeof role === "string" && role ? `数据用途：${role}` : undefined
  }
  if (column === "org_name") {
    const rank = getResultCellValue(row.source, "rank")
    return typeof rank === "string" || typeof rank === "number"
      ? `排名：${formatResultTableValue(rank, "rank", row.source) ?? String(rank)}`
      : undefined
  }
  return undefined
}
