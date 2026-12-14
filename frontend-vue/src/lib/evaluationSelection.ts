import { executionMode, indexedRun } from "./evaluation"
import { confirmedScore, reviewVerdict } from "./evaluationScoring"
import type { EvaluationDataset, EvaluationGroup, EvaluationRun } from "../types/evaluation"

export function groupLabels(group: EvaluationGroup) {
  const [ability, difficulty, ...rest] = group.name.split("｜").map((s) => s.trim())
  // 旧正式包是序号、业务分类、用例编号。只有明确的基础查询归到基础难度。
  const legacy = ability?.replace(/^【[^】]*】/u, "")
  if (legacy === "追问" && difficulty && /^TC-\d+$/iu.test(rest[rest.length - 1] ?? ""))
    return { ability: "追问", difficulty: "未分级", topic: [difficulty, ...rest].join("｜") }
  if (legacy && /^\d+$/.test(legacy) && difficulty)
    return {
      ability: difficulty,
      difficulty: difficulty === "基础查询" ? "基础" : "未分级",
      topic: rest.join("｜") || group.name,
    }
  return ability && difficulty && rest.join("｜")
    ? { ability, difficulty, topic: rest.join("｜") }
    : { ability: "未分类", difficulty: "未分级", topic: group.name }
}
export function offlineDataset(dataset: EvaluationDataset) {
  return executionMode(dataset.execution_mode, dataset.name, dataset.description) === "offline"
}

// 每个能力集合只取当前题集同源、同前文的记录。后来的待复核或执行跳过不能清除旧失败。
export function groupHistory(dataset: EvaluationDataset, runs: EvaluationRun[]) {
  const offline = offlineDataset(dataset)
  const historical = runs
    .filter((r) => r.dataset.id === dataset.id && r.status !== "deleting")
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((run) => ({ run, ...indexedRun(run) }))
  return dataset.groups.map((group) => {
    const known = new Map<string, "failed" | "deducted" | "passed">()
    let latest = "",
      streak = 0,
      continuous = true
    for (const { run, actual, frozen } of historical) {
      let complete = true,
        any = false
      for (const [i, item] of group.turns.entries()) {
        const entry = frozen.get(item.id)
        const turn = actual.get(item.id)
        if (
          !turn ||
          !entry?.valid ||
          !entry.completePrefix ||
          entry.index !== i ||
          turn.group_id !== group.id ||
          turn.question !== item.question ||
          turn.expected !== item.expected
        ) {
          complete = false
          break
        }
        const verdict = reviewVerdict(turn)
        const failed = turn.status === "failed" || verdict === "failed"
        const deduction = !failed && (confirmedScore(turn) ?? 100) < 100
        if (failed || verdict === "passed") {
          if (!known.has(item.id))
            known.set(item.id, failed ? "failed" : deduction ? "deducted" : "passed")
        }
        if (turn.status === "failed" || turn.status === "completed") any = true
        if (failed || deduction || verdict !== "passed") complete = false
      }
      if (!any) continue
      if (!latest) latest = run.created_at
      if (!complete) continuous = false
      if (continuous) streak++
    }
    const failures = group.turns.filter((t) => known.get(t.id) === "failed").map((t) => t.id)
    const deducted = group.turns.filter((t) => known.get(t.id) === "deducted").map((t) => t.id)
    const labels = groupLabels(group)
    return {
      group,
      ...labels,
      latest,
      failures,
      deducted,
      offline: offline || executionMode(group.execution_mode, group.name) === "offline",
      stable:
        streak >= 2 && ["简单", "基础", "易", "低", "低难度", "L1"].includes(labels.difficulty),
    }
  })
}

export interface SelectionFilter {
  mode: "sample" | "all" | "failed" | "deducted" | "stable"
  ability: string
  difficulty: string
  scope: string
  limit: number
}
export function chooseGroups(history: ReturnType<typeof groupHistory>, filter: SelectionFilter) {
  const terms = filter.scope
    .trim()
    .toLowerCase()
    .split(/[、，,\s]+/u)
    .filter(Boolean)
  const pool = history.filter(
    (g) =>
      !g.offline &&
      (!filter.ability || filter.ability === g.ability) &&
      (!filter.difficulty || filter.difficulty === g.difficulty) &&
      (!terms.length ||
        terms.some((word) =>
          (
            g.ability +
            " " +
            g.topic +
            " " +
            g.group.id +
            " " +
            g.group.turns.map((t) => t.id).join(" ")
          )
            .toLowerCase()
            .includes(word),
        )) &&
      (filter.mode !== "deducted" || g.deducted.length) &&
      (filter.mode !== "failed" || g.failures.length) &&
      (filter.mode !== "stable" || g.stable),
  )
  const sample = filter.mode === "sample" || filter.mode === "stable"
  if (sample && (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 100))
    return []
  // 保留原始执行顺序，仅以最近执行时间决定抽中哪些组，不截断多轮组。
  const selected = new Set<string>()
  let remaining = filter.limit
  for (const g of [...pool].sort((a, b) => a.latest.localeCompare(b.latest))) {
    if (sample && g.group.turns.length > remaining) continue
    selected.add(g.group.id)
    remaining -= g.group.turns.length
  }
  return pool
    .filter((g) => selected.has(g.group.id))
    .map((g) => {
      const matches = filter.mode === "deducted" ? g.deducted : g.failures
      const last = matches[matches.length - 1]
      const turns =
        filter.mode === "failed" || filter.mode === "deducted"
          ? g.group.turns.slice(0, g.group.turns.findIndex((t) => t.id === last) + 1)
          : g.group.turns
      return { ...g, turns }
    })
}
