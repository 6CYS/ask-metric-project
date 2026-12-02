const resultColumnLabels: Record<string, string> = {
  metric_code: "指标编码",
  metric_name: "指标名称",
  unit: "单位",
  org_name: "机构名称",
  metric_value: "指标值",
  available_period: "有数据的期间",
  first_date: "期间最早数据日",
  last_date: "期间最新数据日",
  stat_date: "统计日期",
  rank: "排名",
  period: "期间",
  current_date: "本期日期",
  current_value: "本期值",
  base_date: "基期日期",
  base_value: "基期值",
  difference: "差值",
  change_rate: "变化率",
  status: "状态",
  method: "计算方式",
  mom_change: "较上月",
  yoy_change: "较同期",
  ytd_change: "较年初",
  share: "占比",
  value_role: "数据用途",
}

/**
 * 查询结果表只展示稳定的业务字段，不把数据源新增的物理字段直接暴露给用户。
 * 顺序也是 UI 契约：指标名称始终在最前，技术编码、单位和原始增量字段不进入表格。
 * 整表只有一个指标时，由展示层借助 getSharedResultValue 把指标名称提到表头说明。
 */
const visibleResultColumnOrder = [
  "metric_name",
  "org_name",
  "available_period",
  "first_date",
  "last_date",
  "stat_date",
  "metric_value",
  "value_role",
  "rank",
  "current_date",
  "current_value",
  "mom_change",
  "yoy_change",
  "ytd_change",
  "share",
  "base_date",
  "base_value",
  "difference",
  "change_rate",
  "status",
] as const

const visibleResultColumns = new Set<string>(visibleResultColumnOrder)

export function normalizeResultColumn(column: string) {
  return column.trim().replace(/`/g, "").toLowerCase()
}

export function getResultCellValue(row: Record<string, unknown>, column: string) {
  if (Object.prototype.hasOwnProperty.call(row, column)) return row[column]
  const normalized = normalizeResultColumn(column)
  const sourceKey = Object.keys(row).find((key) => normalizeResultColumn(key) === normalized)
  return sourceKey === undefined ? undefined : row[sourceKey]
}

/** 从响应列和实际行中取交集，最终严格按业务顺序输出。 */
export function getVisibleResultColumns(
  columns: string[],
  rows: Record<string, unknown>[] = [],
) {
  const available = new Set([
    ...columns.map(normalizeResultColumn),
    ...rows.flatMap((row) => Object.keys(row).map(normalizeResultColumn)),
  ])
  return visibleResultColumnOrder.filter((column) => available.has(column))
}

/** 保留后端稳定字段名，仅将查询结果中的表头转换为用户可读中文。 */
export function getResultColumnLabel(column: string) {
  const normalized = normalizeResultColumn(column)
  return resultColumnLabels[normalized] ?? column
}

const monetaryValueColumns = new Set([
  "metric_value",
  "current_value",
  "base_value",
  "difference",
  "left_value",
  "right_value",
])

const numericResultColumns = new Set([...monetaryValueColumns, "rank", "change_rate"])

export function isResultValueColumn(column: string) {
  return monetaryValueColumns.has(normalizeResultColumn(column))
}

/** 原值展示仅省略全零小数部分，不经 Number 换算，保留大数和非零小数精度。 */
export function formatRawResultValue(value: unknown, column: string) {
  if (!numericResultColumns.has(normalizeResultColumn(column))) return null
  if (typeof value !== "string" && typeof value !== "number") return null
  return String(value).replace(/^([+-]?\d+)\.0+$/, "$1")
}

/** 按字符串给整数部分加千分位，不经过 Number，避免大数或长小数丢精度；非普通十进制文本原样返回。 */
function groupThousands(text: string) {
  const match = /^([+-]?)(\d+)(\.\d+)?$/.exec(text)
  if (!match) return text
  const [, sign = "", integer = "", fraction = ""] = match
  return `${sign}${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction}`
}

/** 正文与图表使用的服务端展示；明细中的指标值独立读取原始数值。 */
export function resultValuePresentation(row: Record<string, unknown>) {
  const value = row.value_presentation
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const presentation = value as Record<string, unknown>
  return typeof presentation.display === "string" && typeof presentation.value === "string"
    && typeof presentation.unit === "string" ? presentation as { display: string; value: string; unit: string } : null
}

export function formatResultTableValue(value: unknown, column: string, row: Record<string, unknown>) {
  const normalized = normalizeResultColumn(column)
  if (!isResultValueColumn(normalized) && normalized !== "rank") return null
  if (normalized === "metric_value" && (typeof row.raw_value === "string" || typeof row.raw_value === "number")) {
    return formatRawResultValue(row.raw_value, normalized)
  }
  if (typeof value !== "string" && typeof value !== "number") return null
  const text = String(value)
  if (normalized === "rank" && row.rank_position === "bottom") return `后序第${text}位`
  if (!/^[+-]?\d+\.\d+$/.test(text)) return groupThousands(text)
  return groupThousands(text.replace(/0+$/, "").replace(/\.$/, ""))
}

/** 数值列右对齐并使用等宽数字，便于纵向比较大小；表头与单元格共用同一对齐。 */
export function getResultColumnAlignClass(column: string) {
  return numericResultColumns.has(normalizeResultColumn(column)) ? "text-right tabular-nums" : "text-left"
}

/**
 * 所有行的某列取值完全相同且非空时返回该值，否则返回 null。
 * 用于把整表一致的指标名称提到表头说明，避免每行重复；多指标结果仍保留该列。
 */
export function getSharedResultValue(rows: Record<string, unknown>[], column: string) {
  if (!rows.length) return null
  const first = getResultCellValue(rows[0]!, column)
  if (typeof first !== "string" || !first.trim()) return null
  return rows.every((row) => getResultCellValue(row, column) === first) ? first : null
}

export function getResultColumnClass(column: string) {
  const normalized = normalizeResultColumn(column)
  if (normalized === "metric_name") return "w-64 min-w-64 max-w-64"
  if (normalized === "org_name") return "w-56 min-w-56 max-w-56"
  if (["left_org", "right_org", "higher_org"].includes(normalized)) {
    return "w-44 min-w-44 max-w-44"
  }
  if (["stat_date", "current_date", "base_date"].includes(normalized)) {
    return "w-32 min-w-32 max-w-32"
  }
  if (normalized === "status") return "w-52 min-w-52 max-w-52"
  // 经营报告比较值同时含增量、增幅和来源标识，不能按普通单值列宽展示。
  if (["mom_change", "yoy_change", "ytd_change"].includes(normalized)) return "w-80 min-w-80 max-w-80"
  if (visibleResultColumns.has(normalized)) return "w-36 min-w-36 max-w-36"
  return "w-40 min-w-40 max-w-40"
}

export function shouldTruncateResultColumn(column: string) {
  return ["metric_name", "org_name", "left_org", "right_org", "higher_org", "status", "mom_change", "yoy_change", "ytd_change"]
    .includes(normalizeResultColumn(column))
}

const amountFormatter = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

const integerFormatter = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 0,
})

/** 单位与数值以新后端响应为准；前端只做千分位和显示精度处理。 */
export function formatResultCellValue(
  value: unknown,
  column: string,
  row: Record<string, unknown>,
) {
  const presentation = normalizeResultColumn(column) === "metric_value" ? resultValuePresentation(row) : null
  if (presentation) return presentation.display
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return null
  const normalizedColumn = column.trim().replace(/`/g, "").toLowerCase()
  const isStoredRankingMetric = normalizedColumn === "metric_value" && String(row.metric_name ?? "").includes("排名")
  if (normalizedColumn === "rank" || isStoredRankingMetric || (monetaryValueColumns.has(normalizedColumn) && String(row.unit) === "户")) {
    return integerFormatter.format(numeric)
  }
  if (monetaryValueColumns.has(normalizedColumn) && ["元", "万元"].includes(String(row.unit))) {
    return amountFormatter.format(numeric)
  }
  return null
}
