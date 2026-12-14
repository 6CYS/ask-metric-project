import { describe, it, expect } from "vitest"
import { runFixture } from "./evaluationFixtures"
import { compareEvaluationRuns, groupSummary, parseDatasetInput } from "../src/lib/evaluation"
import {
  chooseGroups,
  groupHistory,
  groupLabels,
  offlineDataset,
  type SelectionFilter,
} from "../src/lib/evaluationSelection"
import {
  blankCard,
  canPassReview,
  scored,
  runConsumption,
  reviewVerdict,
} from "../src/lib/evaluationScoring"
import type { EvaluationRun } from "../src/types/evaluation"

const filter: SelectionFilter = {
  mode: "failed",
  ability: "",
  difficulty: "",
  scope: "",
  limit: 10,
}
function fullCard() {
  const card = blankCard()
  card.scores = {
    data: 30,
    definition: 20,
    coverage: 15,
    analysis: "na",
    clarity: 10,
    chart: "na",
    performance: 5,
  }
  card.quality = {
    compared: "na",
    explained: "na",
    residual: "na",
    mechanical: "no",
    repeated: "no",
    unsupported: "no",
    chartProvided: "na",
    chartPlacement: "na",
    chartScope: "na",
    noRequery: "yes",
    receipt: "yes",
    revision: "na",
    page: "yes",
  }
  return card
}
function sample() {
  const run = runFixture()
  run.dataset.groups[0]!.name = "001｜基础查询｜TC-0001"
  run.turns[0]!.review = {
    verdict: "passed",
    reviewer: "复核",
    updated_at: "",
    note: "",
    scorecard: fullCard(),
  }
  return run
}
function followUp(run: EvaluationRun) {
  const turn = { ...structuredClone(run.turns[0]!), id: "b", question: "同日呢？" }
  run.dataset.groups[0]!.turns.push({
    id: turn.id,
    question: turn.question,
    expected: turn.expected,
  })
  run.turns.push(turn)
  return turn
}
describe("分层抽测与历史回归", () => {
  it("旧包按分类识别基础查询，未知难度的单轮不自动算简单", () => {
    const run = sample(),
      other = structuredClone(run)
    other.id = "other"
    const g = run.dataset.groups[0]!
    expect(groupLabels(g)).toMatchObject({ ability: "基础查询", difficulty: "基础" })
    expect(groupHistory(run.dataset, [run, other])[0]?.stable).toBe(true)
    expect(groupLabels({ ...g, name: "【已替换】013｜基础查询｜TC-0772" })).toMatchObject({
      ability: "基础查询",
      difficulty: "基础",
    })
    expect(groupLabels({ ...g, name: "【已替换第2轮】追问｜上月比较｜TC-0100" })).toMatchObject({
      ability: "追问",
      difficulty: "未分级",
    })
    expect(groupLabels({ ...g, name: "追问｜高难｜上月比较" })).toMatchObject({
      ability: "追问",
      difficulty: "高难",
    })
    g.name = "高难组 B2"
    expect(groupHistory(run.dataset, [run, other])[0]?.stable).toBe(false)
    g.name = "经营分析｜高难｜分析报告"
    expect(
      chooseGroups(groupHistory(run.dataset, [run]), {
        ...filter,
        mode: "sample",
        scope: "分析",
        difficulty: "高难",
      }),
    ).toHaveLength(1)
    expect(offlineDataset({ ...run.dataset, name: "隔离题面演练" })).toBe(true)
  })
  it("执行用途与题集说明分离，旧包只按声明兼容，离线题集优先于组", () => {
    const { dataset } = sample()
    const group = dataset.groups[0]
    if (!group) throw new Error("缺少测试会话")
    expect(offlineDataset({ ...dataset, description: "已剔除题面演练" })).toBe(false)
    expect(offlineDataset({ ...dataset, description: "仅用于离线" })).toBe(true)
    expect(offlineDataset({ ...dataset, description: "用途：仅用于离线" })).toBe(true)
    expect(offlineDataset({ ...dataset, description: "仅用于离线分析后可上线" })).toBe(false)
    const parsed = parseDatasetInput({ ...dataset, name: "分组-题面演练", groups: [group] })
    expect(parsed.execution_mode).toBe("offline")
    expect(parsed.groups[0]?.execution_mode).toBe("offline")
    const edited = {
      ...dataset,
      ...parsed,
      name: "重命名",
      description: "",
      groups: [{ ...group, execution_mode: "online" as const }],
    }
    expect(offlineDataset(edited)).toBe(true)
    expect(chooseGroups(groupHistory(edited, []), { ...filter, mode: "all" })).toHaveLength(0)
    const mixed = {
      ...edited,
      execution_mode: "online" as const,
      description: "仅用于离线",
      groups: [
        { ...group, name: "仅供隔离演练", execution_mode: "online" as const },
        {
          ...group,
          id: "hidden",
          execution_mode: "offline" as const,
          turns: [{ id: "other", question: "演练", expected: "" }],
        },
      ],
    }
    expect(offlineDataset(mixed)).toBe(false)
    expect(
      chooseGroups(groupHistory(mixed, []), { ...filter, mode: "all" }).map((g) => g.group.id),
    ).toEqual([group.id])
    expect(parseDatasetInput(JSON.stringify(mixed)).groups).toEqual(mixed.groups)
    expect(() => parseDatasetInput({ ...dataset, execution_mode: null })).toThrow("用途")
    expect(() =>
      parseDatasetInput({ ...dataset, groups: [{ ...group, execution_mode: "typo" }] }),
    ).toThrow("用途")
  })

  it("只测失败不吸收通过但扣分题，历史失分可单独选择", () => {
    const run = sample()
    run.turns[0]!.review!.scorecard!.scores.clarity = 9
    const history = groupHistory(run.dataset, [run])
    expect(chooseGroups(history, filter)).toHaveLength(0)
    expect(chooseGroups(history, { ...filter, mode: "deducted" })).toHaveLength(1)
  })
  it("失败只带原前文，未复核不会抹掉已知失败，后续复核通过后移除", () => {
    const run = sample(),
      turn = followUp(run)
    turn.review!.verdict = "failed"
    const after = structuredClone(run)
    after.created_at = "2026-11-05"
    after.turns[1]!.review = null
    const g = run.dataset.groups[0]!
    g.turns.push({ id: "c", question: "不相关后问", expected: "" })
    const selected = () => chooseGroups(groupHistory(run.dataset, [run, after]), filter)
    expect(selected()[0]?.turns.map((t) => t.id)).toEqual(["turn-a", "b"])
    after.turns[1]!.review = fullReview()
    expect(selected()).toEqual([])
    after.dataset.groups[0]!.turns[0]!.question = "新前文"
    expect(selected()).toHaveLength(1)
    run.turns[1]!.status = "failed"
    expect(selected()).toHaveLength(1)
  })
  it("抽测优先最久未测组，上限不截断追问或补成全跑", () => {
    const r = sample()
    followUp(r)
    const d = structuredClone(r.dataset)
    d.groups.push({
      id: "new",
      name: "其他",
      turns: [{ id: "c", question: "另一题", expected: "" }],
    })
    const g = chooseGroups(groupHistory(d, [r]), { ...filter, mode: "sample", limit: 2 })
    expect(g.map((i) => i.group.id)).toEqual(["new"])
  })
  it("同号异题集、分裂会话、执行顺序错误不计可比", () => {
    const a = sample()
    followUp(a)
    for (const kind of ["identity", "session", "order"]) {
      const b = structuredClone(a)
      b.turns[1]!.review!.verdict = "failed"
      if (kind === "identity") b.dataset.id = "different"
      if (kind === "session") b.turns[1]!.session_id = "other"
      if (kind === "order") b.turns.reverse()
      expect(compareEvaluationRuns(a, b).rows[1]).toMatchObject({ comparable: false })
      expect(compareEvaluationRuns(a, b).rows[1]?.regression).toBeUndefined()
      expect(groupSummary(b).multiPassed).toBe(0)
    }
  })
})
function fullReview() {
  return sample().turns[0]!.review
}
describe("人工复核与计价", () => {
  it("适用权重归一，未评不计通过，质量异常及否决阻止通过", () => {
    const card = fullCard()
    expect(scored(card)).toBe(100)
    expect(canPassReview(card)).toBe(true)
    card.scores.clarity = 5
    expect(scored(card)).toBe(93.8)
    card.scores.performance = null
    expect(scored(card)).toBeNull()
    for (const q of [
      { repeated: "yes" },
      { residual: "no" },
      { mechanical: "yes" },
      { chartScope: "no" },
    ] as const)
      expect(canPassReview({ ...fullCard(), quality: { ...fullCard().quality, ...q } })).toBe(false)
    const run = sample()
    run.turns[0]!.review!.scorecard!.vetoes = ["amount"]
    expect(reviewVerdict(run.turns[0])).toBe("failed")
  })
  it("只评性能、核心适用维度零分、未核回执均不能判通过", () => {
    const card = fullCard()
    card.scores.data = 0
    expect(canPassReview(card)).toBe(false)
    card.scores.data = card.scores.definition = card.scores.coverage = "na"
    expect(canPassReview(card)).toBe(false)
    const missing = fullCard()
    missing.quality.receipt = "na"
    expect(canPassReview(missing)).toBe(false)
  })
  it("缺价缺用量不报零，两侧适用维度不同不参与均分", () => {
    const r = sample()
    expect(runConsumption(r).cost).toContain("未知")
    r.pricing = { input: 10, output: 20, source: "隔离费率" }
    expect(runConsumption(r).cost).toContain("未知")
    const usage = {
      model_calls: 1,
      tool_calls: 1,
      input_tokens: 10000,
      output_tokens: 5000,
      total_tokens: 15000,
      usage_unknown_calls: 0,
    }
    r.turns[0]!.result = {
      user_entry_id: null,
      operation_id: null,
      status: "completed",
      run_status: null,
      answer_status: null,
      error_code: null,
      error_message: null,
      timings_ms: {},
      usage,
    }
    expect(runConsumption(r).cost).toBe("约 ¥0.2")
    const mismatch = structuredClone(r)
    mismatch.turns[0]!.id = "other"
    expect(runConsumption(mismatch).cost).toContain("未知")
    expect(runConsumption(mismatch).tokens).toContain("轮次不匹配")
    usage.usage_unknown_calls = 1
    expect(runConsumption(r).cost).toContain("未知")
    const b = structuredClone(r)
    expect(compareEvaluationRuns(r, b).scores).toHaveLength(1)
    b.turns[0]!.review!.scorecard!.scores.chart = 5
    expect(compareEvaluationRuns(r, b).scores).toEqual([])
    b.turns[0]!.review!.verdict = "needs_review"
    expect(compareEvaluationRuns(r, b).reviewed).toEqual([])
  })
})
