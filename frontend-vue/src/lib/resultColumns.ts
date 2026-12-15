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

/** 单值、多指标、排名和比较明细统一使用四列表头，单指标也不折叠指标名称。 */
export const RESULT_DETAIL_COLUMNS = ["org_name", "metric_name", "stat_date", "metric_value"] as const

const visibleResultColumns = new Set<string>(RESULT_DETAIL_COLUMNS)

export function normalizeResultColumn(column: string) {
  return column.trim().replace(/`/g, "").toLowerCase()
}

export function getResultCellValue(row: Record<string, unknown>, column: string) {
  if (Object.prototype.hasOwnProperty.call(row, column)) return row[column]
  const normalized = normalizeResultColumn(column)
  const sourceKey = Object.keys(row).find((key) => normalizeResultColumn(key) === normalized)
  return sourceKey === undefined ? undefined : row[sourceKey]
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

const numericResultColumns = new Set([...monetaryValueColumns, "rank", "change_rate", "share", "ratio"])
const tooltipNumberColumns = new Set([...numericResultColumns, "metric_increment", "metric_count", "date_count"])
const detailNumberPattern = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i

export function isResultValueColumn(column: string) {
  return monetaryValueColumns.has(normalizeResultColumn(column))
}

/** 只截取展示字符串：绝对值 >= 1 保留三位小数，非零小值保留三位有效数字。 */
function formatDetailNumber(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null
  const match = detailNumberPattern.exec(String(value).trim())
  if (!match) return null
  const [, sign = "", whole = "", fraction = "", fractionalOnly = "", power = "0"] = match
  const digits = whole + (fraction || fractionalOnly)
  if (!/[1-9]/.test(digits)) return "0"
  // 指数只用于定位小数点，不将整个数值转为 Number；极端指数保留原文，避免无界展开。
  const exponent = Number(power)
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 10_000) return null
  const point = whole.length + exponent
  const integer = (point > 0 ? digits.slice(0, point).padEnd(point, "0") : "0").replace(
    /^0+(?=\d)/,
    "",
  )
  const decimals = point < 0 ? "0".repeat(-point) + digits : digits.slice(point)
  const places = integer === "0" ? decimals.search(/[1-9]/) + 3 : 3
  const kept = decimals.slice(0, places).replace(/0+$/, "")
  return `${sign}${integer}${kept ? `.${kept}` : ""}`
}

/** SQL 明细不添加千分位；精度与问数明细共用，不修改调用方的原始值。 */
export function formatRawResultValue(value: unknown, column: string) {
  if (!numericResultColumns.has(normalizeResultColumn(column))) return null
  if (typeof value !== "string" && typeof value !== "number") return null
  return formatDetailNumber(value) ?? String(value)
}

function resultSourceValue(value: unknown, column: string, row: Record<string, unknown>) {
  return normalizeResultColumn(column) === "metric_value" &&
    (typeof row.raw_value === "string" || typeof row.raw_value === "number")
    ? row.raw_value
    : value
}

/** 所有数值都可查看完整原值，保留来源字符串中的精度和尾零。 */
export function getResultOriginalNumber(
  value: unknown,
  column: string,
  row: Record<string, unknown> = {},
) {
  const normalized = normalizeResultColumn(column)
  if (!tooltipNumberColumns.has(normalized)) return undefined
  // 报告行的 metric_value 可能已取整，旧快照缺少原值时不能用展示数字补足。
  const source = normalized === "metric_value" && "value_role" in row
    ? row.source_metric_value ?? row.raw_value
    : resultSourceValue(value, normalized, row)
  if (typeof source !== "string" && typeof source !== "number") return undefined
  const raw = String(source)
  return detailNumberPattern.test(raw.trim()) ? raw : undefined
}

export function getResultValueTooltip(value: unknown, column: string, row: Record<string, unknown> = {}) {
  const raw = getResultOriginalNumber(value, column, row)
  return raw === undefined ? undefined : `完整原值：${raw}`
}

/** 按字符串给整数部分加千分位，不经过 Number，避免大数或长小数丢精度；非普通十进制文本原样返回。 */
export function groupThousands(text: string) {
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
  const source = resultSourceValue(value, normalized, row)
  const text = formatRawResultValue(source, normalized)
  if (text === null) return null
  if (normalized === "rank" && row.rank_position === "bottom") return `后序第${text}位`
  return normalized === "metric_value" &&
    (typeof row.raw_value === "string" || typeof row.raw_value === "number")
    ? text
    : groupThousands(text)
}

/** 数值列右对齐并使用等宽数字，便于纵向比较大小；表头与单元格共用同一对齐。 */
export function getResultColumnAlignment(column: string) {
  return numericResultColumns.has(normalizeResultColumn(column)) ? "right" : "left"
}

export function getResultColumnAlignClass(column: string) {
  return getResultColumnAlignment(column) === "right" ? "text-right tabular-nums" : "text-left"
}

export function getResultColumnClass(column: string) {
  const normalized = normalizeResultColumn(column)
  if (normalized === "metric_name") return "w-64 min-w-64 max-w-64"
  if (normalized === "org_name") return "w-56 min-w-56 max-w-56"
  if (["left_org", "right_org", "higher_org"].includes(normalized)) {
    return "w-44 min-w-44 max-w-44"
  }
  // 四列布局为比较区间留出宽度，避免把一个日期从连字符处拆开。
  if (normalized === "stat_date") return "w-52 min-w-52 max-w-52"
  if (["current_date", "base_date"].includes(normalized)) {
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
  const normalizedColumn = normalizeResultColumn(column)
  const presentation = normalizedColumn === "metric_value" ? resultValuePresentation(row) : null
  if (presentation) return presentation.display
  if (typeof value !== "number" && (typeof value !== "string" || !detailNumberPattern.test(value.trim()))) return null
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return null
  const isRank = normalizedColumn === "rank"
  if (!isRank && !monetaryValueColumns.has(normalizedColumn)) return null
  const unit = typeof row.unit === "string" ? row.unit.trim() : ""
  if (!isRank && ["元", "万元", "亿元"].includes(unit)) return amountFormatter.format(numeric)
  if (isRank || unit === "户" || unit === "名" || (!unit && row.quantity_kind === "ranking")) {
    // 数量或名次的异常小数保留原值，不能四舍五入成另一个名次。
    return Number.isSafeInteger(numeric) ? integerFormatter.format(numeric) : groupThousands(String(value).trim())
  }
  return null
}
