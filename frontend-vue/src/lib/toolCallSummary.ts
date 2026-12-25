/** 执行过程中每个步骤的用户可读摘要：已确定的查询条件与一句结果说明。 */
export type ToolCallSummary = {
  conditions?: { label: string; value: string; organizations?: string[] }[]
  cohortReuse?: boolean
  /** 本轮可见的数据范围说明，按回执条目计数，单条说明可能包含换行。 */
  scopeNotes?: string[]
  note?: string
  /** 部分历史回执未同步传输失败标记，按已知回执状态恢复展示。 */
  failed?: boolean
  permissionDenied?: boolean
  answerIncomplete?: boolean
  /** 目录状态用于合并进度，不从展示文案或累计候选快照反推结果。 */
  catalogSearch?: CatalogSearchSummary
  chart?: { label: string; key?: string }
}

type CatalogSearchSummary = {
  outcome: "matched" | "empty" | "unknown"
  candidateCount?: number
  hasMore?: boolean
  reused: boolean
  exhausted: boolean
}

export type ToolCallStep = {
  id?: string
  /** 一次调用可能展开多批结果。批次共享回执身份，独立保留各自条件。 */
  receiptId?: string
  tool: string
  status: string
  elapsedMs?: number
  summary?: ToolCallSummary
  label?: string
  count?: number
  batchCount?: number
  entries?: (ToolCallSummary & { occurrences: number })[]
  occurredAt?: number
}

const toolLabels: Record<string, string> = {
  metric_search: "查找相关指标",
  metric_query: "查询指标数据",
  metric_availability: "查看数据可用范围",
  analysis_read: "读取已有查询结果",
  analysis_cohort: "分析机构集合",
  analysis_answer: "生成回答",
  analysis_partial_present: "说明已取得的部分结果",
  analysis_chart: "准备分析图表",
  business_knowledge_search: "查阅业务说明",
  respond_without_business_action: "说明或澄清问题",
  business_skill_read: "确认查询方法",
  business_topic_read: "读取业务主题与指标关系",
  business_report_present: "生成经营分析报告",
  analysis_catalog: "发现指标与分析方法",
  analysis_report_present: "生成分析报告",
  runtime_finalize_turn: "整理查询结果",
  business_capability_explain: "说明当前能力",
  answer_evidence_check: "核验回答依据",
  answer_present: "交付回答",
  resolve_business_turn: "解析查询条件",
  analysis_plan_repair: "补齐分析查询步骤",
  business_context_read: "读取查询历史",
  execute_business_frame: "执行指标查询",
  read_business_result: "读取历史结果",
  data_availability: "查看数据可用范围",
  catalog_overview: "查看目录概览",
  catalog: "目录查询",
  read: "读取任务、结果与历史",
  metric_catalog_search: "查找相关指标",
  metric_catalog_overview: "查看可查询指标",
  org_catalog_search: "检索机构目录",
  metric_ask: "解析问题并查询指标",
  metric_query_structured: "按指标、机构和日期查询",
  metric_read: "回读查询结果",
  session_history_read: "回读会话历史",
  metric_calculate: "调用可靠计算工具",
  analysis_calculate: "计算已有结果",
}

const issueFieldLabels: Record<string, string> = { metrics: "指标", organizations: "机构", time: "日期" }

const metricResultKinds = new Set(["metric_ask", "metric_query_structured", "metric_read"])

const queryFailureNotes = new Map([
  ["ANALYSIS_BINDING_INVALID", "指标选择需调整，本次未执行"],
  ["INQUIRY_TARGET_REQUIRED", "这一步尚未确定要查询的对象"],
  ["INQUIRY_TARGET_INCOMPLETE", "补充查询需要等主问题的数据查完"],
  ["INQUIRY_TARGET_INVALID", "这一步的查询条件还需核对"],
  ["INQUIRY_TARGET_STALE", "这一步沿用的查询条件还需核对"],
  ["INQUIRY_TARGET_CHANGED", "这一步的查询条件与已确定的条件不一致"],
  ["ANALYSIS_SCOPE_INVALID", "这一步尚未确定要查询的机构"],
  ["ANALYSIS_SCOPE_UNRESOLVED", "这一步尚未确定要查询的机构"],
  ["INQUIRY_TARGET_SCOPE_CHANGED", "这一步的机构与已确定的查询范围不一致"],
  ["ANALYSIS_DATE_UNRESOLVED", "这一步尚未确定统计日期"],
  ["ANALYSIS_RANGE_LIMIT", "这一步的统计期间超出了单次查询范围"],
  ["ANALYSIS_DATE_AMBIGUOUS", "这一步尚未确定统计日期"],
  ["ANALYSIS_DATE_GROUPS_REQUIRED", "这一步需要按各项数据的统计期间分别查询"],
  ["INQUIRY_TARGET_METHOD_REQUIRED", "这一步需要按机构排名查询"],
  ["INQUIRY_FORBIDDEN", "当前账号无权查询这项数据"],
  ["BACKEND_UNAVAILABLE", "查询服务暂时不可用"],
])

const calculationFailureNotes = new Map([
  ["ANALYSIS_CALCULATION_IDENTITY", "公式仅引用已有数据，无需另算"],
  ["ANALYSIS_CALCULATION_FORMULA", "公式实际使用的输入不足，请核对计算条件"],
  ["ANALYSIS_CALCULATION_SOURCE", "指标口径或数据来源不符合计算要求"],
  ["ANALYSIS_CALCULATION_FACT_REQUIRED", "缺少可用于计算的原始数据"],
  ["ANALYSIS_CALCULATION_METRIC_MISMATCH", "所选指标或口径不同，不能直接比较"],
  ["ANALYSIS_CALCULATION_UNIT_UNCONFIRMED", "指标单位或百分比口径尚未确认"],
  ["ANALYSIS_CALCULATION_SCOPE_MISMATCH", "机构和日期同时变化，需先对齐比较范围"],
])

export function toolFailureNote(code: string) {
  return calculationFailureNotes.get(code) ?? queryFailureNotes.get(code)
}

type Details = {
  kind?: unknown
  status?: unknown
  outcome?: unknown
  reply_type?: unknown
  execution_mode?: unknown
  row_count?: unknown
  truncated?: unknown
  issues?: unknown
  delivery?: unknown
  display_conditions?: unknown
  org_codes?: unknown
  org_count?: unknown
  data_availability?: unknown
  org_name?: unknown
  org_names?: unknown
  metric_descriptors?: unknown
  metric_names?: unknown
  actual_dates?: unknown
  analysis_date?: unknown
  requested_date?: unknown
  table_rows?: unknown
  rows?: unknown
  result_reused?: unknown
  reused?: unknown
  complete?: unknown
  partial?: unknown
  partial_analysis?: unknown
  entries?: unknown
  results?: unknown
  tasks?: unknown
  inputs?: unknown
  code?: unknown
  error_code?: unknown
  retryable?: unknown
  repeated_failure?: unknown
  gaps?: unknown
  topic_execution?: unknown
  query_execution?: unknown
  coverage_checks?: unknown
  inquiry_issues?: unknown
  search_summary?: unknown
  search_pages?: unknown
  selection?: unknown
  source_refs?: unknown
}

function asDetails(value: unknown): Details {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function catalogSearchSummary(details: Details): CatalogSearchSummary | undefined {
  const source = details.search_summary
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const summary = source as Record<string, unknown>
    if (typeof summary.candidate_count === "number" && Number.isInteger(summary.candidate_count)
      && summary.candidate_count >= 0 && typeof summary.has_more === "boolean"
      && typeof summary.reused === "boolean" && typeof summary.exhausted === "boolean") {
      return {
        outcome: summary.candidate_count > 0 ? "matched" : summary.exhausted || summary.has_more ? "unknown" : "empty",
        candidateCount: summary.candidate_count,
        hasMore: summary.has_more,
        reused: summary.reused,
        exhausted: summary.exhausted,
      }
    }
  }
  // 旧回执的 total 是关键词的总命中数，不能累加成当次返回的唯一候选数。
  const pages: unknown[] = Array.isArray(details.search_pages) ? details.search_pages : []
  const validPages = pages.filter((page): page is { total: number; has_more: boolean } => {
    if (!page || typeof page !== "object" || Array.isArray(page)) return false
    const value = page as Record<string, unknown>
    return typeof value.total === "number" && Number.isInteger(value.total)
      && value.total >= 0 && typeof value.has_more === "boolean"
  })
  const matched = validPages.some(page => page.total > 0)
  const complete = pages.length > 0 && validPages.length === pages.length
  if (!matched && !complete && details.reused !== true) return undefined
  const hasMore = validPages.some(page => page.has_more)
  return {
    outcome: matched ? "matched" : complete && !hasMore ? "empty" : "unknown",
    ...(complete ? { hasMore } : {}),
    reused: details.reused === true,
    exhausted: false,
  }
}

function catalogSearchNote(summary?: CatalogSearchSummary): string {
  if (!summary) return "已完成指标查找"
  if (summary.exhausted) return "已无更多结果，本次未继续查找"
  let note = summary.outcome === "matched"
    ? summary.candidateCount === undefined ? "找到可能相关的指标" : `找到 ${summary.candidateCount} 个可能相关的指标`
    : summary.outcome === "empty" ? "暂未找到符合问题的指标"
    : summary.candidateCount === 0 ? "本页暂未找到相关指标" : "已完成指标查找"
  if (summary.reused) note = summary.outcome === "unknown" && summary.candidateCount === undefined
    ? "已沿用已有指标查找结果" : `已沿用已有指标查找结果，${note}`
  return summary.hasMore ? `${note}，还有后续结果` : note
}

const chartLabels = new Map([
  ["bar", "柱状图"], ["grouped_bar", "分组柱状图"], ["line", "折线图"], ["pie", "饼图"],
])

function summarizeSteps(steps: ToolCallStep[]): ToolCallStep {
  const first = steps[0]!
  if (steps.length === 1) return first
  // 查询的多批明细共享一次调用；只有每次调用都记录了耗时才给出累计值。
  const receipts = new Map<string | number, number | undefined>()
  steps.forEach((step, i) => {
    const id = step.receiptId ?? step.id ?? i
    if (!receipts.has(id) || step.elapsedMs !== undefined) receipts.set(id, step.elapsedMs)
  })
  const times = [...receipts.values()]
  const result: ToolCallStep = {
    ...first,
    count: receipts.size,
    ...(receipts.size < steps.length ? { batchCount: steps.length } : {}),
    elapsedMs: times.every(time => time !== undefined) ? times.reduce((sum, time) => sum + time, 0) : undefined,
  }
  if (first.summary?.permissionDenied || first.summary?.answerIncomplete || first.tool === "model_timeout")
    return result

  let note: string | undefined
  if (steps.every(step => step.tool === "analysis_cohort")) {
    const reused = steps.filter(step => step.summary?.cohortReuse).length
    if (reused) note = `其中复用 ${reused} 次`
  } else if (steps.every(step => step.summary?.chart)) {
    const charts = steps.flatMap(step => step.summary?.chart ?? [])
    const labels = new Set(charts.map(chart => chart.label))
    const count = new Set(charts.map(chart => chart.key ?? chart)).size
    note = `${count} 张${labels.size === 1 ? charts[0]?.label : "图表"}`
  } else if (steps.every(step => ["metric_search", "analysis_catalog", "metric_catalog_search"].includes(step.tool))) {
    // 多次检索可能返回同一候选，不累加候选数。
    const searches = steps.map(step => step.summary?.catalogSearch)
    note = searches.some(search => search?.outcome === "matched") ? "找到可能相关的指标"
      : searches.every(search => search?.outcome === "empty") ? "暂未找到符合问题的指标" : "已完成指标查找"
  } else {
    // 标题相同并不表示查询范围一致。各自的行数、条件与缺口只在对应明细中展示。
    const entries = new Map<string, ToolCallSummary & { occurrences: number }>()
    for (const { summary } of steps) {
      // 仅按可见摘要去重，不能把同名机构或相同行数当作同一批数据。
      const key = JSON.stringify([summary?.note, summary?.conditions, summary?.scopeNotes])
      const entry = entries.get(key)
      if (entry) entry.occurrences++
      else entries.set(key, { ...summary, occurrences: 1 })
    }
    if (entries.size === 1 && !first.summary?.conditions?.length && !first.summary?.scopeNotes?.length)
      note = first.summary?.note
    else result.entries = [...entries.values()]
  }
  result.summary = note ? { note } : undefined
  return result
}

function stepKind(step: ToolCallStep) {
  if (step.summary?.permissionDenied) return "denied"
  if (step.summary?.answerIncomplete) return "incomplete"
  if (step.tool === "model_timeout" && step.status === "info") return "timeout"
  return step.status === "done" && !step.summary?.failed ? "done" : undefined
}

/** 每轮按页面实际标题汇总，位置沿用首次出现顺序。权限拒绝、未完成和超时单独呈现。 */
export function groupCompletedSteps(steps: readonly ToolCallStep[]): ToolCallStep[] {
  const groups = new Map<string | number, ToolCallStep[]>()
  for (const step of steps) {
    const kind = stepKind(step)
    const key = kind ? `${kind}:${step.label ?? toolCallLabel(step.tool)}` : groups.size
    const group = groups.get(key)
    if (group) group.push(step)
    else groups.set(key, [step])
  }
  return Array.from(groups.values(), summarizeSteps)
}

export function groupBusinessSteps(steps: readonly ToolCallStep[]): ToolCallStep[] {
  // 内部重试不计入可见进度，不能把两个同名成功步骤隔成两行。
  return groupCompletedSteps(steps.filter(stepKind))
}

const permissionCodes = new Set(["INQUIRY_FORBIDDEN", "ANALYSIS_FORBIDDEN", "ORG_SCOPE_FORBIDDEN",
  "PERMISSION_DENIED", "FORBIDDEN", "QUERY_FORBIDDEN", "RESULT_FORBIDDEN",
  "HISTORY_SCOPE_FORBIDDEN", "HISTORY_ACCESS_DENIED"])
/** 只依据正式状态和错误字段识别拒绝，不根据正文中的文字作语义判断。 */
export function permissionDenied(details: unknown, depth = 0): boolean {
  if (depth > 6 || !details || typeof details !== "object") return false
  if (Array.isArray(details)) return details.some(item => permissionDenied(item, depth + 1))
  const value = details as Record<string, unknown>
  if ([value.code, value.error_code, value.status].some(code => typeof code === "string" && permissionCodes.has(code))
    || value.http_status === 403 || value.status_code === 403) return true
  return ["tasks", "results", "state", "evidence", "error", "details", "semantic_task"]
    .some(key => permissionDenied(value[key], depth + 1))
}

/** 解析条件后宿主会就地执行查询，此时同一步骤的回执已是查询结果。 */
export function toolCallLabel(tool: string, details?: unknown) {
  const value = asDetails(details)
  if (tool === "topic_query") {
    const execution = value.topic_execution as { topic_name?: unknown } | undefined
    return typeof execution?.topic_name === "string"
      ? `${value.kind === 'inquiry_query_reuse' ? '沿用分析方案结果' : '执行分析方案'}：${execution.topic_name}`
      : value.kind === "inquiry_query_reuse" ? "沿用分析方案结果" : "按分析方案批量取数"
  }
  if (tool === "metric_query" && (value.result_reused === true || value.reused === true || value.kind === "inquiry_query_reuse")) return "读取已有查询结果"
  if (value.kind === "analysis_evidence" && tool !== "metric_query" && tool !== "analysis_read") return "规划并执行分析步骤"
  if (value.kind === "business_overview") return "规划并查询经营指标"
  if (tool === "resolve_business_turn" && typeof value.kind === "string" && metricResultKinds.has(value.kind)) return "解析条件并执行查询"
  return toolLabels[tool] ?? "执行查询步骤"
}

function conditionsOf(details: Details) {
  if (!Array.isArray(details.display_conditions)) return undefined
  const conditions = (details.display_conditions as { label?: unknown; value?: unknown }[]).filter(
    (item): item is { label: string; value: string } => Boolean(item) && typeof item === "object"
      && typeof item.label === "string" && typeof item.value === "string" && Boolean(item.label && item.value))
  return conditions.length ? conditions : undefined
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())))] : []
}

/** 只使用本次回执的实际条件；目录候选和计划目标不代表已经查询的对象。 */
function queryConditions(details: Details, summaryOnly = false) {
  const descriptors = Array.isArray(details.metric_descriptors) ? details.metric_descriptors : []
  const metrics = stringsOf(descriptors.map(item => (item as { name?: unknown } | null)?.name))
  const names = metrics.length ? metrics : stringsOf(details.metric_names)
  const dates = stringsOf(details.actual_dates)
  const conditions: NonNullable<ToolCallSummary["conditions"]> = []
  function add(label: string, values: string[]) {
    if (values.length) conditions.push({ label, value: values.join("、") })
  }
  add("指标", names)
  if (summaryOnly) {
    const count = stringsOf(details.org_codes).length ||
      (typeof details.org_count === "number" && Number.isSafeInteger(details.org_count) && details.org_count > 0 ? details.org_count : 0)
    if (count) add("查询范围", [`${count} 家机构`])
  } else {
    // 同名机构按编号区分。只使用回执中已有的机构列表，不从拼接后的文案反推家数。
    const raw = Array.isArray(details.org_names) ? details.org_names : []
    const codes = details.org_codes
    const orgs = Array.isArray(codes) && codes.length === raw.length &&
      raw.every((v): v is string => typeof v === "string" && !!v.trim()) &&
      codes.every((v): v is string => typeof v === "string" && !!v.trim())
      ? [...new Map(codes.map((code, i) => [code, raw[i]!])).values()] : stringsOf(raw)
    if (orgs.length > 2) conditions.push({ label: "机构", value: `${orgs.length} 家`, organizations: orgs })
    else add("机构", orgs.length ? orgs : stringsOf([details.org_name]))
  }
  add("数据日期", dates.length ? dates : stringsOf([details.analysis_date]))
  if (!dates.length && !details.analysis_date) add("请求日期", stringsOf([details.requested_date]))
  return conditions.length ? conditions : summaryOnly ? undefined : conditionsOf(details)
}

function isRecordList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every((item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item))
}

/** 只汇总正式缺口中的机构编码，不从缺报文案或查询行数推断家数。 */
function gapSummary(availability: unknown): string {
  const codes = new Set<string>()
  const fallback = "部分结果未完整提供，仅展示汇总。"
  if (!availability || typeof availability !== "object" || !("sources" in availability)
    || !isRecordList(availability.sources)) return fallback
  for (const source of availability.sources) {
    if (!isRecordList(source.queries)) return fallback
    for (const query of source.queries) {
      if (query.missing_scope_truncated !== false || !isRecordList(query.missing)) return fallback
      for (const item of query.missing) {
        if (typeof item.org_code !== "string" || !item.org_code.trim()) return fallback
        codes.add(item.org_code)
      }
    }
  }
  return codes.size ? `${codes.size} 家机构存在缺数，仅展示汇总。` : fallback
}

function calculationConditions(details: Details) {
  if (!details.inputs || typeof details.inputs !== "object" || Array.isArray(details.inputs)) return conditionsOf(details)
  const inputs = details.inputs as { current?: unknown; base?: unknown }
  const conditions = ([["current", "比较对象"], ["base", "参照对象"]] as const).flatMap(([key, label]) => {
    const input = inputs[key]
    if (!input || typeof input !== "object" || Array.isArray(input)) return []
    const fact = input as { metric_name?: unknown; org_name?: unknown; date?: unknown }
    const value = stringsOf([fact.metric_name, fact.org_name, fact.date]).join(" · ")
    return value ? [{ label, value }] : []
  })
  return conditions.length ? conditions : conditionsOf(details)
}

function calculationNote(details: Details) {
  if (details.status === "succeeded") return "计算完成"
  // 错误码对应明确的业务拒绝，不将任意后端异常消息直接展示给用户。
  const reason = (typeof details.error_code === "string" ? calculationFailureNotes.get(details.error_code) : undefined)
    ?? (details.retryable === true ? "计算服务暂不可用" : "计算未完成")
  return details.repeated_failure === true ? `相同条件已失败，未重复计算；${reason}` : reason
}

function resultNote(details: Details) {
  const status = typeof details.status === "string" ? details.status.toLowerCase() : ""
  if (status === "succeeded") {
    const rows = typeof details.row_count === "number" ? details.row_count : undefined
    if (rows === undefined) return "查询完成"
    if (rows === 0) return "查询完成"
    return `取得 ${rows} 行数据${details.truncated === true ? "（结果较多，已截断）" : ""}`
  }
  if (status === "clarification_required") return "条件不完整，需要补充"
  return "查询未成功"
}

function analysisRowCount(details: Details) {
  const rows = details.kind === "analysis_evidence" ? details.rows : details.table_rows
  return typeof details.row_count === "number" && Number.isInteger(details.row_count) && details.row_count >= 0
    ? details.row_count : Array.isArray(rows) ? rows.length : undefined
}

function analysisResultNote(details: Details, count: number | undefined) {
  if (details.kind === "business_report") {
    if (details.status !== "succeeded") return "回答尚未生成"
    return details.partial_analysis === true ? "已生成部分结果说明" : "回答与数据明细已生成"
  }
  if (details.status !== "succeeded") return "查询未完成"
  const reused = details.result_reused === true || details.reused === true
  if (count !== undefined && count > 0) return reused ? `已读取 ${count} 条已有数据` : `已取得 ${count} 条数据`
  if (reused) return "已读取已有查询结果"
  return queryExecuted(details) ? "查询完成" : "已整理查询回执"
}

/** 旧 complete 记录数据缺口；只有真实执行回执才能证明本批已经执行。 */
function queryExecuted(details: Details): boolean {
  const execution = asDetails(details.query_execution)
  if (execution.status === "completed") return true
  if (typeof execution.status === "string") return false
  if (Array.isArray(details.inquiry_issues) && details.inquiry_issues.length) return false
  if (Array.isArray(details.coverage_checks) && details.coverage_checks.some(check=>
    Array.isArray(asDetails(check).gaps) && (asDetails(check).gaps as unknown[]).length)) return false
  if (Array.isArray(details.tasks) && details.tasks.length)
    return details.tasks.every(task => asDetails(task).status === "succeeded" && asDetails(task).truncated !== true)
  return (details.topic_execution as {completed?: unknown} | undefined)?.completed === true
    || Array.isArray(details.coverage_checks) && details.coverage_checks.length > 0
    || details.complete === true
}

function batchResultNote(details: Details) {
  if (details.status === "partial") return "已保留可用查询结果"
  if (details.status !== "succeeded") return "查询未完成"
  return details.reused === true ? "已读取已有查询结果" : "查询完成"
}

function businessContextNote(details: Details) {
  const status = typeof details.status === "string" ? details.status : ""
  if (status === "READY") return details.execution_mode === "execute" ? "条件已确定，开始查询" : "条件已保存，暂不查询"
  if (status === "REUSE_RESULT") return "已有相同条件的查询结果，本次沿用"
  if (status === "NEEDS_CLARIFICATION") {
    const fields = Array.isArray(details.issues)
      ? [...new Set(details.issues.map(issue => issueFieldLabels[String((issue as { field?: unknown })?.field)]).filter(Boolean))]
      : []
    return fields.length ? `需要确认${fields.join("、")}` : "需要补充或确认条件"
  }
  if (status === "ARGUMENT_ERROR") return "条件表述需调整，正在重新解析"
  if (status === "TEMPORARY_ERROR") return "目录服务暂时不可用"
  if (status === "failed") return "查询未成功"
  return "未能完成"
}

/**
 * 由工具回执生成步骤摘要；只读取回执里面向用户的状态、行数和已确定条件，
 * 不展示编码、SQL 或模型参数。无法识别的回执只返回失败提示或空摘要。
 */
export function toolCallSummary(details: unknown, isError = false, summaryOnly = false): ToolCallSummary | undefined {
  const value = asDetails(details)
  if (permissionDenied(details)) return {permissionDenied: true, failed: true, note: "当前账号无权查询这项数据"}
  const kind = typeof value.kind === "string" ? value.kind : ""
  let conditions: ToolCallSummary["conditions"] = summaryOnly ? undefined : conditionsOf(value)
  let scopeNotes: string[] | undefined
  let note: string | undefined
  let catalogSearch: CatalogSearchSummary | undefined
  if (metricResultKinds.has(kind)) note = resultNote(value)
  else if (["business_overview", "business_report", "analysis_evidence"].includes(kind)) {
    conditions = queryConditions(value, summaryOnly)
    const count = analysisRowCount(value)
    note = analysisResultNote(value, count)
    if (kind === "business_report" && value.status === "succeeded" && value.partial_analysis === true) {
      // 报告 gaps 已经由服务端转换为可见业务说明，与正式正文使用相同来源。
      const gaps = stringsOf(value.gaps)
      if (gaps.length) scopeNotes = summaryOnly ? [gapSummary(value.data_availability)] : gaps
    }
  }
  else if (kind === "semantic_results") note = batchResultNote(value)
  else if (kind === "cohort_reuse" && !isError && value.status === "succeeded")
    return { cohortReuse: true, note: "复用已有结果" }
  else if (kind === "cohort_result" && value.status === "error") note = "集合分析未完成"
  else if (kind === "tool_schema_error") note = "查询条件正在调整"
  else if (kind === "inquiry_query_error") {
    note = (typeof value.code === "string" ? queryFailureNotes.get(value.code) : undefined)
      ?? "这一步没有返回结果"
  }
  else if (kind === "inquiry_query_reuse") note = value.status === "succeeded" ? "已读取已有查询结果" : "结果读取未完成"
  else if (kind === "analysis_catalog") {
    if (value.status === "succeeded" && !isError) {
      catalogSearch = catalogSearchSummary(value)
      note = catalogSearchNote(catalogSearch)
    } else note = "指标查找未完成"
  }
  else if (kind === "business_skill_read") note = value.status === "ok" ? "已读取业务分析方法" : "分析方法读取未完成"
  else if (kind === "session_history_read") note = value.status === "ok" ? "已读取会话历史" : "会话历史读取未完成"
  else if (kind === "business_knowledge_search") note = value.status === "ok"
    ? (Array.isArray(value.entries) ? (value.entries.length ? `找到 ${value.entries.length} 条参考信息` : "暂未找到相关业务说明") : "已完成业务说明查找")
    : "业务说明暂不可用"
  else if (kind === "inquiry_chart") {
    if (value.status === "succeeded" && !isError) {
      const selection = value.selection
      const type = selection && typeof selection === "object" && "type" in selection ? selection.type : undefined
      const label = typeof type === "string" ? chartLabels.get(type) ?? "图表" : "图表"
      // 与 Agent 选图去重一致，来源重排仍是同一张图。引用只用于分组。
      const refs = stringsOf(value.source_refs).sort()
      const key = refs.length ? JSON.stringify([type, refs]) : undefined
      return { chart: { label, key }, note: `1 张${label}` }
    }
    note = "图表准备未完成"
  }
  else if (kind === "analysis_answer") {
    note = "正在整理回答所需的数据和依据"
    if (value.status === "ARGUMENT_ERROR") note = "回答尚未生成"
  }
  else if (kind === "conversation_reply") {
    if (value.status !== "answered") note = "说明或澄清未完成"
    else if (value.partial === true) note = "已说明已核实部分，仍有待确认项"
    else if (value.reply_type === "organization_scope") note = "已说明可查询的机构范围"
    else if (value.reply_type === "metric_overview") note = "已介绍可查询的指标"
    else note = "已生成说明或澄清问题"
  }
  else if (kind === "business_context") note = businessContextNote(value)
  else if (kind === "data_availability") {
    conditions = queryConditions(value, summaryOnly)
    note = value.status === "succeeded" ? "已查看数据覆盖范围" : "数据覆盖查询未完成"
  }
  else if (kind === "metric_calculate") {
    if (!summaryOnly) conditions = calculationConditions(value)
    note = calculationNote(value)
  }
  else if (kind === "catalog_overview") note = "已读取目录概览"
  else if (kind === "answer_present" && value.status === "delivered") note = "回答已生成"
  else if (kind === "runtime_delivery" && value.status === "delivered") {
    // delivered 只表示正文送达，未完成说明也会正常送达。
    if (value.outcome === "incomplete")
      return { answerIncomplete: true, failed: true, note: "本次回答未完成" }
    note = "已整理正式回执"
  }
  if (isError && !note) note = "执行失败"
  const execution = asDetails(value.query_execution)
  const emptyFailedQueries = ["analysis_evidence", "business_report", "business_overview"].includes(kind)
    && (["failed", "not_executed"].includes(String(execution.status)) ||
      analysisRowCount(value) === 0 && Array.isArray(value.tasks)
      && value.tasks.some(task => ["failed", "unsupported"].includes(String(asDetails(task).status))))
  if (emptyFailedQueries) note = "查询未完成"
  const failed = isError || ["tool_schema_error", "inquiry_query_error"].includes(kind) || emptyFailedQueries
    || (typeof value.status === "string" && ["error", "failed", "ARGUMENT_ERROR", "unsupported", "TEMPORARY_ERROR"].includes(value.status))
  return conditions || note ? { ...(conditions ? { conditions } : {}), ...(note ? { note } : {}),
    ...(scopeNotes ? { scopeNotes } : {}),
    ...(catalogSearch ? { catalogSearch } : {}),
    ...(failed ? { failed: true } : {}),
  } : undefined
}
