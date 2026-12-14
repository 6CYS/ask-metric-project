import { reviewVerdict,confirmedScore } from "./evaluationScoring"
import type { ChatResponse } from "../types/api"
import { businessReportPresentation } from "./businessReportPresentation"
import type {
  DatasetInput,
  EvaluationGroup,
  EvaluationMode,
  EvaluationRun,
  EvaluationTurn,
  RunStatus,
  TurnStatus,
} from "../types/evaluation"

export const runStatusLabels: Record<RunStatus, string> = {
  running: "执行中",
  cancelling: "停止中",
  completed: "执行结束",
  failed: "执行失败",
  cancelled: "已停止",
  interrupted: "已中断",
  deleting: "删除未完成",
}
export const turnStatusLabels: Record<TurnStatus, string> = {
  pending: "待执行",
  running: "执行中",
  completed: "执行完成",
  failed: "执行失败",
  cancelled: "已停止",
  skipped: "已跳过",
}
export function isActiveRun(run: EvaluationRun | null) {
  return run?.status === "running" || run?.status === "cancelling"
}
export function cancellationUnconfirmed(run: EvaluationRun) {
  return (
    run.status === "cancelling" &&
    run.turns.some((turn) => turn.result?.error_code === "EVALUATION_CANCEL_UNCONFIRMED")
  )
}
export function reviewLabel(turn?: EvaluationTurn | null) {
  if (!turn) return "—"
  if (turn.status !== "completed") return "未形成可复核结果"
  return reviewVerdict(turn) === "passed"
    ? "业务通过"
    : reviewVerdict(turn) === "failed"
      ? "业务未通过"
      : "待复核"
}
// 题集冻结时确定分母。缺失、重复或与原题不符的执行记录均不能补成业务通过。
export function indexedRun(run: EvaluationRun) {
  const actual = new Map<string, EvaluationTurn | null>()
  for (const turn of run.turns) actual.set(turn.id, actual.has(turn.id) ? null : turn)
  const order = new Map(run.turns.map((turn,i)=>[turn.id,i]))
  const frozen = new Map<string, {
    group: EvaluationGroup
    index: number
    question: string
    valid: boolean
    completePrefix: boolean
  }>()
  for (const group of run.dataset.groups) {
    let completePrefix = true
    let last=-1
    const session=actual.get(group.turns[0]?.id??"")?.session_id
    for (const [index, item] of group.turns.entries()) {
      const turn = actual.get(item.id)
      const position=order.get(item.id)??-1
      const valid = turn?.group_id === group.id && turn.question === item.question && turn.expected === item.expected &&
        position>last && (turn.status!=="completed" || (!!session && turn.session_id===session))
      if(position>=0) last=position
      frozen.set(item.id, {group, index, question: item.question, valid, completePrefix})
      completePrefix = completePrefix && valid && turn?.status === "completed"
    }
  }
  return {actual, frozen}
}
export function evaluationSummary(run: EvaluationRun) {
  const {actual, frozen} = indexedRun(run)
  const valid = run.turns.filter(turn => frozen.get(turn.id)?.valid)
  const completed = valid.filter((turn) => turn.status === "completed")
  const reviewable=completed.filter(turn=>frozen.get(turn.id)?.completePrefix)
  return {
    total: frozen.size,
    missing: [...frozen.keys()].filter(id => !actual.has(id)),
    inconsistent: [...actual.keys()].filter(id => !frozen.get(id)?.valid),
    completed: completed.length,
    passed: reviewable.filter((turn) => reviewVerdict(turn) === "passed").length,
    failed: reviewable.filter((turn) => reviewVerdict(turn) === "failed").length,
    pendingReview: completed.filter(
      (turn) => !frozen.get(turn.id)?.completePrefix || !turn.review || reviewVerdict(turn) === "needs_review",
    ).length,
    executionFailed: valid.filter((turn) => turn.status === "failed").length,
  }
}
export function recordedKnowledgeVersions(run: EvaluationRun) {
  const versions = new Set<string>()
  for (const {result} of run.turns) {
    const revision = result?.status !== "running" && result?.usage?.knowledge_revision
    if (revision) versions.add(revision)
  }
  return [...versions].sort()
}

export function groupSummary(run: EvaluationRun) {
  const {actual, frozen} = indexedRun(run)
  const multi = run.dataset.groups.filter(group => group.turns.length > 1)
  const passed = run.dataset.groups.filter(group => group.turns.length && group.turns.every(question => {
    const turn = actual.get(question.id)
    return frozen.get(question.id)?.valid && turn?.status === "completed" && reviewVerdict(turn) === "passed"
  }))
  return { total: run.dataset.groups.length, passed: passed.length, multi: multi.length,
    multiPassed: passed.filter(group => group.turns.length > 1).length }
}

export function evaluationDate(value: string | null) {
  if (!value) return "—"
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false })
}
export function turnDuration(turn?: EvaluationTurn | null) {
  if (!turn?.started_at || !turn.finished_at) return "—"
  const elapsed = Date.parse(turn.finished_at) - Date.parse(turn.started_at)
  return Number.isFinite(elapsed) && elapsed >= 0 ? `${(elapsed / 1000).toFixed(1)} 秒` : "—"
}
// 行内 HTTP 和既有浏览器目标也能使用 getRandomValues，题目身份不依赖安全上下文的 randomUUID。
export function createEvaluationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export function datasetTurnCount(input: DatasetInput) {
  return input.groups.reduce((count, group) => count + group.turns.length, 0)
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function text(value: unknown, field: string, required = false, maxLength?: number): string {
  if (typeof value !== "string" || (required && !value.trim()))
    throw new Error(`${field}不能为空或格式不正确`)
  if (maxLength !== undefined && value.length > maxLength)
    throw new Error(`${field}不能超过 ${maxLength} 字。`)
  return value
}
// 仅兼容旧包的名称后缀和独立用途声明。已有用途时，改名称、说明都不会改变执行范围。
export function executionMode(value: unknown, name: string, description = ""): EvaluationMode {
  if (value === "online" || value === "offline") return value
  if (value !== undefined) throw new Error("测评用途须为 online 或 offline。")
  const labels = ["题面演练", "仅供隔离演练", "仅供离线", "仅限离线", "仅用于离线"]
  const clauses = [name, description].join("\n").split(/[。；;！!，,：:｜\n]/u)
  const rehearsal = /(?:^隔离|[-·｜]\s*)题面演练$/u.test(name.trim())
  return rehearsal || clauses.some((part) => labels.includes(part.trim())) ? "offline" : "online"
}

export function parseDatasetInput(source: unknown): DatasetInput {
  let value: unknown = source
  if (typeof source === "string") {
    try {
      value = JSON.parse(source)
    } catch {
      throw new Error("JSON 格式不正确，请检查后再导入。")
    }
  }
  if (!isRecord(value) || !Array.isArray(value.groups) || !value.groups.length)
    throw new Error("问题集至少需要一个会话分组。")
  const name = text(value.name, "问题集名称", true)
  const description = text(value.description ?? "", "说明", false, 2000)
  const mode = executionMode(value.execution_mode, name, description)
  // 旧演练包只有整包声明，单独导出组时仍要带上离线用途。
  const legacyGroupMode = value.execution_mode === undefined && mode === "offline" ? mode : undefined
  const groupIds = new Set<string>()
  const turnIds = new Set<string>()
  const groups = value.groups.map((group: unknown) => {
    if (!isRecord(group) || !Array.isArray(group.turns) || !group.turns.length)
      throw new Error("每个分组至少需要一轮问题。")
    const id = text(group.id, "分组 ID", true)
    if (groupIds.has(id)) throw new Error(`分组 ID 重复：${id}`)
    groupIds.add(id)
    const groupName = text(group.name, "分组名称", true)
    return {
      id,
      name: groupName,
      execution_mode: executionMode(
        group.execution_mode === undefined ? legacyGroupMode : group.execution_mode,
        groupName,
      ),
      turns: group.turns.map((turn: unknown) => {
        if (!isRecord(turn)) throw new Error("问题格式不正确。")
        const turnId = text(turn.id, "轮次 ID", true)
        if (turnIds.has(turnId)) throw new Error(`轮次 ID 重复：${turnId}`)
        turnIds.add(turnId)
        return {
          id: turnId,
          question: text(turn.question, "问题", true),
          expected: text(turn.expected ?? "", "人工期望"),
        }
      }),
    }
  })
  const input = {
    name,
    description,
    execution_mode: mode,
    groups,
  }
  if (datasetTurnCount(input) > 100) throw new Error("每个问题集最多支持 100 轮问题。")
  return input
}

export interface EvaluationComparisonRow {
  id: string
  frozenQuestion?: string
  before: EvaluationTurn | null
  after: EvaluationTurn | null
  comparable: boolean
  changes: string[]
  regression?: "business" | "execution" | "unreviewed" | "unfinished"
}
export function compareEvaluationRuns(before: EvaluationRun, after: EvaluationRun) {
  const contextDifferences: string[] = []
  if (before.dataset.id !== after.dataset.id) contextDifferences.push("问题集不同")
  if (
    before.dataset_hash !== after.dataset_hash ||
    before.dataset.version !== after.dataset.version
  )
    contextDifferences.push("问题集版本或内容不同")
  if (before.model !== after.model) contextDifferences.push("模型不同")
  if (before.config_hash !== after.config_hash) contextDifferences.push("运行配置不同")
  if (before.data_label !== after.data_label) contextDifferences.push("人工登记的数据条件不同")
  if (before.actor.id !== after.actor.id || before.actor.org_code !== after.actor.org_code ||
      before.actor.role_code !== after.actor.role_code) contextDifferences.push("账号、机构或角色不同")
  if (before.configuration_versions?.inquiryPromptVersion !== after.configuration_versions?.inquiryPromptVersion)
    contextDifferences.push("提示词版本不同或缺失")
  if (before.configuration_versions?.businessSkillVersion !== after.configuration_versions?.businessSkillVersion)
    contextDifferences.push("Skill 版本不同或缺失")
  if (recordedKnowledgeVersions(before).join(",") !== recordedKnowledgeVersions(after).join(","))
    contextDifferences.push("已记录的知识修订不同或缺失")
  const previous = indexedRun(before)
  const next = indexedRun(after)
  const ids = new Set([...previous.frozen.keys(), ...next.frozen.keys(), ...previous.actual.keys(), ...next.actual.keys()])
  const rows: EvaluationComparisonRow[] = [...ids].map(
    (id) => {
      const left = previous.actual.get(id) ?? null
      const right = next.actual.get(id) ?? null
      const a = previous.frozen.get(id)
      const b = next.frozen.get(id)
      const changes: string[] = []
      if (before.dataset.id !== after.dataset.id) changes.push("题集来源不同")
      if (!a && b) changes.push("仅对比批次")
      if (!b && a) changes.push("仅基准批次")
      if (a && !previous.actual.has(id)) changes.push("基准缺执行记录")
      if (b && !next.actual.has(id)) changes.push("对比缺执行记录")
      if (previous.actual.has(id) && !a?.valid) changes.push("基准记录与冻结题目不符")
      if (next.actual.has(id) && !b?.valid) changes.push("对比记录与冻结题目不符")
      if (left && right) {
        if (left.group_id !== right.group_id) changes.push("会话分组变化")
        if (left.question !== right.question) changes.push("问题变化")
        if (left.expected !== right.expected) changes.push("人工期望变化")
        if (a && b && (a.index !== b.index || a.group.turns.slice(0, a.index).some((prior, i) => {
          const other = b.group.turns[i]
          return other?.id !== prior.id || other.question !== prior.question || other.expected !== prior.expected
        }))) changes.push("前序会话变化")
        else if (a && b && (!a.completePrefix || !b.completePrefix)) changes.push("前序执行不完整")
      }
      const row: EvaluationComparisonRow = {
        id, before: left, after: right, comparable: changes.length === 0, changes,
        frozenQuestion: b?.question ?? a?.question,
      }
      if (row.comparable && left?.status === "completed" && reviewVerdict(left) === "passed" && right) {
        if (right.status === "failed") row.regression = "execution"
        else if (right.status !== "completed") row.regression = "unfinished"
        else if (reviewVerdict(right) === "failed") row.regression = "business"
        else if (reviewVerdict(right) !== "passed") row.regression = "unreviewed"
      }
      return row
    },
  )
  const reviewed = rows.filter(row=>row.comparable && [row.before,row.after].every(turn=>{
    const verdict=reviewVerdict(turn)
    return verdict==="passed" || verdict==="failed"
  }))
  // 只在两侧均已复核且适用维度一致时比较分数。历史无分项结论仍单独显示。
  const scores = reviewed.flatMap(({before,after})=>{
    const a=confirmedScore(before), b=confirmedScore(after)
    const left=before?.review?.scorecard?.scores, right=after?.review?.scorecard?.scores
    if(a===null || b===null || !left || !right || !Object.entries(left).every(([k,v])=>
      (v==="na")===(Reflect.get(right,k)==="na"))) return []
    return [{a,b}]
  })
  return { contextDifferences, rows, reviewed, scores }
}

export function downloadDataset(input: DatasetInput) {
  const portable = {
    name: input.name,
    description: input.description,
    execution_mode: input.execution_mode,
    groups: input.groups,
  }
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(portable, null, 2)], { type: "application/json" }),
  )
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = `evaluation-dataset-${new Date().toISOString().slice(0, 10)}.json`
  anchor.click()
  URL.revokeObjectURL(url)
}

/** 正式回执沿用聊天的展示契约；不从正文重建图表或补造来源。 */
export function evaluationEvidenceResponse(
  details: unknown,
  messageId: string,
): ChatResponse | null {
  if (!isRecord(details)) return null
  // 回执的报告结构与图表由公共转换器统一校验，避免测评维护另一套展示规则。
  const report =
    details.kind === "business_report" &&
    typeof details.status === "string" &&
    isRecord(details.report)
      ? businessReportPresentation({ ...details, kind: "business_report", status: details.status })
      : undefined
  const table =
    Array.isArray(details.columns) &&
    details.columns.every((column): column is string => typeof column === "string") &&
    Array.isArray(details.rows) &&
    details.rows.every(isRecord)
      ? { columns: details.columns, rows: details.rows }
      : null
  if (!table && !report) return null
  return {
    message_id: messageId,
    intent: report ? "business_report" : "metric_query",
    answer: "",
    result: table ? { type: "metric_query", table } : null,
    metric_definition: null,
    clarification: null,
    debug: {},
    ...(report ? { analysis_report: report } : {}),
  }
}
