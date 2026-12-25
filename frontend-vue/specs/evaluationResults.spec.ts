import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import EvaluationRunPanel from "../src/components/evaluation/EvaluationRunPanel.vue"
import EvaluationRunList from "../src/components/evaluation/EvaluationRunList.vue"
import EvaluationComparison from "../src/components/evaluation/EvaluationComparison.vue"
import {
  compareEvaluationRuns,
  evaluationSummary,
  groupSummary,
  parseDatasetInput,
} from "../src/lib/evaluation"
import { effectiveScore, scoreDetails } from "../src/lib/evaluationScoring"
import { chooseGroups, groupHistory } from "../src/lib/evaluationSelection"
import type { EvaluationRun, EvaluationTurn, TurnStatus } from "../src/types/evaluation"
import { runFixture } from "./evaluationFixtures"

function batch(...scores: (0 | 0.5 | 1 | null)[]) {
  const run = runFixture()
  const [first] = run.turns
  const [group] = run.dataset.groups
  if (!first || !group) throw new Error("缺少测试题")
  run.turns = scores.map((score, i) => ({
    ...first,
    id: `q${i}`,
    category: i < 2 ? "取数" : "追问",
    criteria: "核对单位",
    ai_score: { score, reason: "", model: "test", updated_at: "2026-11-02T00:00:05Z" },
  }))
  group.turns = run.turns.map(({ id, question, expected, category, criteria }) => ({
    id,
    question,
    expected,
    category,
    criteria,
  }))
  return run
}
function turn(run: EvaluationRun, index = 0): EvaluationTurn {
  const item = run.turns[index]
  if (!item) throw new Error("缺少轮次")
  return item
}
function renderPanel(run: EvaluationRun) {
  return renderToString(
    createSSRApp(EvaluationRunPanel as Component, {
      run,
      selectedTurnId: "",
      busy: false,
    }),
  )
}

describe("三档评分、失分复测和同题对比", () => {
  it("人工含待复核优先，执行失败及空评分都不作零分", () => {
    const item = turn(batch(1))
    expect(effectiveScore(item)).toBe(1)
    for (const [verdict, score] of [
      ["needs_review", null],
      ["passed", 1],
      ["partial", 0.5],
      ["failed", 0],
    ] as const) {
      item.review = { verdict, note: "", updated_at: "", reviewer: "" }
      expect(effectiveScore(item)).toBe(score)
    }
    item.status = "failed"
    expect(effectiveScore(item)).toBeNull()
    expect(effectiveScore(turn(batch(null)))).toBeNull()
  })
  it("提示同题采用不同 AI 评分模型，人工复核已覆盖时不提示", () => {
    const before = batch(1)
    const after = batch(0.5)
    const other = turn(after).ai_score
    if (!other) throw new Error("缺少 AI 评分")
    other.model = "another"
    expect(compareEvaluationRuns(before, after).contextDifferences).toContain("AI 评分模型不同")
    turn(after).review = { verdict: "passed", note: "人工复核", updated_at: "", reviewer: "" }
    expect(compareEvaluationRuns(before, after).contextDifferences).not.toContain("AI 评分模型不同")
  })
  it("简易人工半分计入双方已复核范围，不误报旧评分卡缺失", () => {
    const before = batch(1)
    const after = batch(1)
    const partial = {
      verdict: "partial",
      simple: true,
      note: "",
      reviewer: "",
      updated_at: "",
    } as const
    turn(before).review = { ...partial, verdict: "passed" }
    turn(after).review = partial
    const compare = compareEvaluationRuns(before, after)
    expect(compare.reviewed).toHaveLength(1)
    expect(compare.rows[0]?.outcome).toBe("lost")
    expect(scoreDetails(partial)).toEqual([])
  })
  it("重复、错序和分裂会话不允许拿到整组满分，旧题沿用组分类", () => {
    const run = batch(1, 1)
    const group = run.dataset.groups[0]
    if (!group) throw new Error("缺少测试分组")
    group.name = "101｜基础查询｜TC-0048"
    for (const item of [...group.turns, ...run.turns]) delete item.category
    expect(evaluationSummary(run).byCategory).toMatchObject([{ category: "基础查询", passed: 2 }])
    const split = structuredClone(run)
    turn(split, 1).session_id = "different"
    const duplicate = structuredClone(run)
    duplicate.turns.push({ ...turn(run, 1) })
    const reversed = structuredClone(run)
    reversed.turns.reverse()
    for (const invalid of [split, duplicate, reversed]) {
      expect(groupSummary(invalid).multiPassed).toBe(0)
      expect(evaluationSummary(invalid).scored).toBeLessThan(2)
      expect(compareEvaluationRuns(run, invalid).paired.total).toBeLessThan(2)
      expect(compareEvaluationRuns(invalid, run).paired.total).toBeLessThan(2)
    }
  })
  it("按冻结题型拆分已评分、未评分与异常，只平均已完成且有耗时的轮次", () => {
    const run = batch(1, 0.5, 0, null, 1, 1)
    const start = "2026-11-02T00:00:00Z"
    for (const [i, item] of run.turns.entries()) {
      item.started_at = start
      item.finished_at = i === 3 ? null : `2026-11-02T00:00:0${i + 1}Z`
    }
    turn(run, 4).status = "failed"
    turn(run, 5).status = "skipped"
    expect(evaluationSummary(run)).toMatchObject({
      total: 6,
      completed: 4,
      passed: 1,
      partial: 1,
      failed: 1,
      scored: 3,
      pendingReview: 1,
      executionFailed: 1,
      scoreRate: 0.5,
      fullRate: 1 / 3,
      averageSeconds: 2,
      timed: 3,
      resumeIds: ["q4", "q5"],
      byCategory: [
        { category: "取数", total: 2, scored: 2, scoreRate: 0.75, fullRate: 0.5 },
        { category: "追问", total: 4, scored: 1, scoreRate: 0, fullRate: 0, executionFailed: 1 },
      ],
    })
    expect(evaluationSummary(batch(null))).toMatchObject({ scoreRate: null, fullRate: null })
    expect(groupSummary(batch(1, 1)).multiPassed).toBe(1)
    expect(groupSummary(batch(1, 0.5)).multiPassed).toBe(0)
    expect(evaluationSummary(batch(1, 0.5)).resumeIds).toEqual([])
  })
  it("半分重测保留前文，复核未定不抹去历史失分，评分标准变更时不复用", () => {
    const run = batch(1, 0.5, 1)
    const latest = structuredClone(run)
    latest.created_at = "2026-11-03"
    turn(latest, 1).review = { verdict: "needs_review", note: "", updated_at: "", reviewer: "" }
    const selected = () =>
      chooseGroups(groupHistory(latest.dataset, [run, latest]), {
        mode: "failed",
        scope: "",
        ability: "",
        difficulty: "",
        limit: 10,
      })
    expect(selected()[0]?.turns.map((t) => t.id)).toEqual(["q0", "q1"])
    const question = latest.dataset.groups[0]?.turns[0]
    if (!question) throw new Error("缺少冻结题目")
    question.criteria = turn(latest).criteria = "核对单位和精度"
    expect(selected()).toEqual([])
    expect(compareEvaluationRuns(run, latest).rows.every((row) => !row.comparable)).toBe(true)
    expect(evaluationSummary(run).scored).toBe(3)
    turn(run).criteria = "不同于冻结要求"
    expect(evaluationSummary(run).scored).toBe(0)
  })
  it("仅同题、同前文且双方有效评分时统计变化，失分和执行异常分开", () => {
    const before = batch(1, 0, 0.5, 0, 1, null, 1)
    const after = batch(0.5, 1, 0, 0.5, 1, 1, 1)
    turn(after, 6).status = "failed"
    const result = compareEvaluationRuns(before, after)
    expect(result.rows.map((r) => r.outcome)).toEqual([
      "lost",
      "recovered",
      "persistent",
      "persistent",
      "maintained",
      "unscored",
      "execution",
    ])
    expect(result.paired).toMatchObject({ total: 5, before: 0.5, after: 0.6 })
    turn(after).question = "不同题目"
    expect(compareEvaluationRuns(before, after).rows[0]?.outcome).toBe("incomparable")
  })
  it("可选题型、评分标准导入时保留并检查长度，旧题不补字段", () => {
    const { dataset } = batch(1)
    const parsed = parseDatasetInput(dataset)
    expect(parsed.groups[0]?.turns[0]).toMatchObject({ category: "取数", criteria: "核对单位" })
    const question = parsed.groups[0]?.turns[0]
    if (!question) throw new Error("缺少冻结题目")
    question.criteria = " "
    question.category = ""
    expect(parseDatasetInput(parsed).groups[0]?.turns[0]).toEqual({
      id: question.id,
      question: question.question,
      expected: question.expected,
    })
    question.category = "题".repeat(65)
    expect(() => parseDatasetInput(parsed)).toThrow("64")
    question.category = ""
    question.criteria = "评".repeat(2001)
    expect(() => parseDatasetInput(parsed)).toThrow("2000")
  })
  it("批次列表、成绩和对比使用同一评分，待复核没有虚构分数", async () => {
    const before = batch(1, 1)
    const after = batch(1, 0.5)
    after.id = "after"
    const runs = [after, before]
    const panel = await renderPanel(after)
    expect(panel).toContain("75%")
    expect(panel).toContain("AI · 0.5 分")
    expect(panel).toContain("按题型")
    expect(panel).not.toContain("继续未完成题")
    const list = await renderToString(
      createSSRApp(EvaluationRunList as Component, { runs, selectedId: "", busy: false }),
    )
    expect(list).toContain("75%")
    const comparison = await renderToString(
      createSSRApp(EvaluationComparison as Component, { runs }),
    )
    expect(comparison).toContain("新增失分 1")
    expect(comparison).toContain("75%")
  })
  it("终态可继续所有未完成状态，运行中、停止中或删除中不开放", async () => {
    const run = batch(1, 1, 1, 1, 1, 1)
    const states: TurnStatus[] = ["pending", "running", "skipped", "cancelled", "failed"]
    states.forEach((status, i) => {
      turn(run, i + 1).status = status
    })
    expect(evaluationSummary(run).resumeIds).toEqual(["q1", "q2", "q3", "q4", "q5"])
    expect(await renderPanel(run)).toContain("继续未完成题")
    for (const status of ["running", "cancelling", "deleting"] as const) {
      run.status = status
      expect(await renderPanel(run)).not.toContain("继续未完成题")
    }
  })
})
