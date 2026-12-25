import { describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import EvaluationTurnDetail from "../src/components/evaluation/EvaluationTurnDetail.vue"
import EvaluationDatasetPanel from "../src/components/evaluation/EvaluationDatasetPanel.vue"
import { isRecord } from "../src/lib/evaluation"
import { blankCard } from "../src/lib/evaluationScoring"
import type { EvaluationTurn } from "../src/types/evaluation"
import { runFixture } from "./evaluationFixtures"

// 项目以 SSR 编译组件。通过真实组件处理器验证事件及提交条件。
async function render(component: Component, props: Record<string, unknown>, openDataset = false) {
  const app = createSSRApp(component, props)
  let state: Record<string, unknown> = {}
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$.type !== component && this.$.type.__file !== Reflect.get(component, "__file"))
        return
      const setup: unknown = Reflect.get(this.$, "setupState")
      if (!isRecord(setup)) throw new Error("组件缺少 setup 状态")
      state = setup
      if (openDataset) invoke("open", runFixture().dataset)
    },
  })
  const html = await renderToString(app)
  function invoke(name: string, ...args: unknown[]) {
    const handler = state[name]
    if (typeof handler !== "function") throw new Error("组件缺少事件处理器")
    Reflect.apply(handler, state, args)
  }
  return { html, state, invoke }
}
const judgment = {
  score: 0.5,
  reason: "还需补充比较结论<script>alert(1)</script>",
  model: "test-judge",
  updated_at: "2026-11-02T00:00:00Z",
} as const
async function review(turn: Partial<EvaluationTurn> = {}, props: Record<string, unknown> = {}) {
  const onReview = vi.fn()
  const onRejudge = vi.fn()
  const result = await render(EvaluationTurnDetail as Component, {
    detail: { turn: { ...runFixture().turns[0], ai_score: judgment, ...turn }, messages: [] },
    busy: false,
    loading: false,
    error: "",
    onReview,
    onRejudge,
    ...props,
  })
  return { ...result, onReview, onRejudge }
}
describe("测评题与逐题复核", () => {
  it("题集编辑器可按轮维护题型与评分标准", async () => {
    const { html } = await render(
      EvaluationDatasetPanel as Component,
      { datasets: [], busy: false },
      true,
    )
    expect(html).toContain("题型")
    expect(html).toContain('maxlength="64"')
    expect(html).toContain("自定义评分标准")
    expect(html).not.toContain("人工期望仅供复核")
  })
  it.each([
    [0, "0 分"],
    [0.5, "0.5 分"],
    [1, "1 分"],
    [null, "待复核"],
  ] as const)("显示 AI 评分 %s、依据及自定义标准，保留人工复核入口", async (score, label) => {
    const { html } = await review({
      category: "单项",
      criteria: "检查周期",
      ai_score: { ...judgment, score },
    })
    expect(html).toContain("AI 评分")
    expect(html).toContain(label)
    expect(html).toContain("test-judge")
    expect(html).toContain("还需补充比较结论")
    expect(html).not.toContain("<script>alert")
    expect(html).toContain("检查周期")
    expect(html).toContain("单项")
    expect(html).toContain("重新评分")
    expect(html).toContain("部分正确")
    expect(html).not.toContain("业务正确性与综合评分")
  })
  it("保存精简复核必须明确填写依据，允许半分且不附带空评分卡", async () => {
    const { state, invoke, onReview } = await review()
    state.verdict = "partial"
    state.note = "  "
    invoke("save")
    expect(onReview).not.toHaveBeenCalled()
    state.note = "  缺少依据  "
    invoke("save")
    expect(onReview).toHaveBeenCalledWith({ verdict: "partial", note: "缺少依据", simple: true })
  })
  it("已有否决项不可按精简复核改为通过", async () => {
    const scorecard = { ...blankCard(), vetoes: ["amount"] }
    const { state, invoke, onReview } = await review({
      review: { scorecard, verdict: "failed", note: "错额", updated_at: "", reviewer: "审核员" },
    })
    state.verdict = "passed"
    state.note = "重新核对"
    invoke("save")
    expect(onReview).not.toHaveBeenCalled()
    state.verdict = "failed"
    invoke("save")
    expect(onReview).toHaveBeenCalledWith({ verdict: "failed", note: "重新核对", scorecard })
  })
  it("重评只提交独立请求，不丢失未保存复核或在忙时重复提交", async () => {
    const { state, invoke, onRejudge } = await review()
    invoke("rejudge")
    expect(onRejudge).toHaveBeenCalledTimes(1)
    state.note = "未保存草稿"
    invoke("rejudge")
    expect(onRejudge).toHaveBeenCalledTimes(1)
    for (const props of [{ busy: true }, { rejudgeDisabled: true }]) {
      const blocked = await review({}, props)
      blocked.invoke("rejudge")
      expect(blocked.onRejudge).not.toHaveBeenCalled()
    }
    const missing = await review({ expected: "", criteria: " " })
    missing.invoke("rejudge")
    expect(missing.onRejudge).not.toHaveBeenCalled()
    const custom = await review({ expected: "", criteria: "有明确要求" })
    custom.invoke("rejudge")
    expect(custom.onRejudge).toHaveBeenCalledTimes(1)
    const incomplete = await review({ status: "skipped" })
    incomplete.invoke("rejudge")
    expect(incomplete.onRejudge).not.toHaveBeenCalled()
  })
})
