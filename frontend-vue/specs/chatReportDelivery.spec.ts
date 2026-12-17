import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import BackendNextChatPanel from "../src/components/chat/BackendNextChatPanel.vue"
import type { AgentStreamEvent, MetricAskDetails } from "../src/lib/agentApi"

const scope = "测试银行 · 2026-07-31"
const summary = "经核对的正式结论。"
const text = [scope, summary].join("\n\n")
const table = { columns: ["metric_value"], rows: [{ metric_value: "12.34" }], row_count: 1 }
const report: MetricAskDetails = {
  kind: "business_report",
  status: "succeeded",
  public_answer: text,
  ...table,
  report: {
    summary,
    sections: [],
    plans: [],
    presentation: {
      version: 1,
      scope,
      body_mode: "narrative",
      source_notices: [],
      limitations: [],
    },
  },
}
const receipt = (details: MetricAskDetails): AgentStreamEvent => ({
  type: "tool_end",
  tool: details.kind === "business_report" ? "analysis_answer" : "metric_ask",
  tool_call_id: "step",
  isError: false,
  details,
})
const preview: AgentStreamEvent = { type: "answer_delta", mode: "text", call_seq: 1, text: summary }
const done: AgentStreamEvent = { type: "message_done", text }

afterEach(() => vi.unstubAllGlobals())

// 在消息仍为 pending 的两个事件边界分别渲染面板，覆盖临时结果区与主正文的组合。
function renderEvents(...events: AgentStreamEvent[]) {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  )
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
  const app = createSSRApp(BackendNextChatPanel as Component)
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$parent !== null) return
      const state = Reflect.get(this.$, "setupState") as {
        conversations: unknown[]
        handleStreamEvent(
          conversationId: string,
          assistantId: string,
          event: AgentStreamEvent,
        ): void
      }
      state.conversations = [
        {
          id: "session",
          title: "测试会话",
          loaded: true,
          running: true,
          questionStates: [],
          messages: [
            {
              id: "answer",
              role: "assistant",
              content: "",
              nativeAnswer: true,
              status: "pending",
              toolCalls: [],
            },
          ],
        },
      ]
      for (const event of events) state.handleStreamEvent("session", "answer", event)
    },
  })
  return renderToString(app)
}

describe("聊天面板收到正式报告", () => {
  it("保留工具允许的扩展汉字，超过上限的调查不进入折叠区", async () => {
    if (!report.report) throw Error("report")
    const question = "𠮷".repeat(300)
    const approach = "核".repeat(499) + "𠮷"
    const details: MetricAskDetails = {...report, report: {...report.report, investigations: [
      {status: "unverified", scope, purpose: "hypothesis", question, approach},
      {status: "unverified", scope, purpose: "follow_up", question: question + "字", approach},
      {status: "unverified", scope, purpose: "follow_up", question, approach: approach + "字"},
    ]}}
    const html = await renderEvents(receipt(details), done)
    expect(html).toContain("调查设想（1 项，尚未核实）")
    expect(html).toContain("可继续核查 " + scope)
    expect(html).not.toContain(question)
  })

  it("模型说明核查优先级，只在正式消息展示建议并保持问题和查法折叠", async () => {
    if (!report.report) throw Error("report")
    const condition = "到期款只是在次月续作。"
    const rationale = "建议将续作和流出分开看，才能判断是否需要调整留存安排。"
    const details: MetricAskDetails = {...report, report: {...report.report, investigations: [
      {status:"unverified", scope, purpose:"follow_up", question:"资金是否留存？", approach:"逐笔核对", condition, rationale},
    ]}}
    const html = await renderEvents(preview, receipt(details), done)
    expect(html).toContain("分析建议")
    expect(html).toContain(rationale)
    expect(html).toContain(condition)
    expect(html.indexOf(condition)).toBeLessThan(html.indexOf("若假设成立"))
    expect(html.indexOf("若假设成立")).toBeLessThan(html.indexOf(rationale))
    const unpaired: MetricAskDetails = {...report, report: {...report.report, investigations: [
      {status:"unverified", scope, purpose:"follow_up", question:"资金是否留存？", approach:"逐笔核对", rationale},
    ]}}
    expect(await renderEvents(receipt(unpaired), done)).not.toContain(rationale)
    expect(html).not.toContain("逐笔核对")
    expect(await renderEvents(preview)).not.toContain(rationale)
    expect(html.indexOf(rationale)).toBeGreaterThan(html.indexOf("经核对的正式结论。"))
    expect(html.indexOf(rationale)).toBeLessThan(html.indexOf("调查设想"))
    const other: MetricAskDetails = {...report, report: {...report.report, investigations: [
      {status:"unverified", scope, purpose:"follow_up", question:"留存？", approach:"按期限分组"},
      {status:"unverified", scope, purpose:"follow_up", question:"去向？", approach:"按客户分组", condition, rationale},
    ]}}
    expect(await renderEvents(receipt(other), done)).toContain("第 2 项 · 前提待核实")
  })

  it("后续判断沿用调查编号和核查范围，未完成时不显示、不作 Markdown 结论", async () => {
    if (!report.report) throw Error("report")
    const decision = "该先核对跨月续作，还是排查客户转出？"
    const plan = { status: "unverified" as const, scope, purpose: "follow_up" as const,
      question: "资金是否留存？", approach: "按客户和日期核对" }
    const details: MetricAskDetails = {...report, report: {...report.report, investigations: [
      plan, {...plan, decision}, {...plan, decision: "<em>不解析</em>"},
      {...plan, decision: "𠮷".repeat(161)},
    ]}}
    expect(await renderEvents(preview)).not.toContain(decision)
    for (const events of [[receipt(details), done], [preview, receipt(details), done]]) {
      const html = await renderEvents(...events)
      expect(html).toContain("第 2 项")
      expect(html).toContain("尚未核实")
      expect(html.split(decision)).toHaveLength(2)
      expect(html).toContain("&lt;em&gt;不解析&lt;/em&gt;")
      expect(html).not.toContain("𠮷".repeat(161))
      expect(html.indexOf(decision)).toBeGreaterThan(html.indexOf("经核对的正式结论。"))
      expect(html.indexOf(decision)).toBeLessThan(html.indexOf("调查设想"))
      expect(html).not.toContain(plan.approach)
    }
  })

  it("独立调查只在正式回执中可展开，不进入预览、报告正文或打印区", async () => {
    if (!report.report) throw Error("report")
    const details: MetricAskDetails = {...report, report: {...report.report, investigations: [
      {status: "unverified", scope, purpose: "hypothesis", question: "合同是否集中续存", approach: "按期限核对"},
      {status: "unverified", scope, purpose: "follow_up", question: "结息日与转出时间是否一致", approach: "按日对照"},
    ]}}
    expect(await renderEvents(preview)).not.toContain("调查设想")
    for (const events of [[receipt(details), done], [preview, receipt(details), done]]) {
      const html = await renderEvents(...events)
      expect(html).toContain("调查设想（2 项，尚未核实）")
      expect(html).not.toContain("按期限核对")
      expect(html.match(/经核对的正式结论。/g)).toHaveLength(1)
    }
  })

  it.each([
    { stage: "工具回执后", events: [preview, receipt(report)] },
    { stage: "完整消息后、终态快照前", events: [preview, receipt(report), done] },
    { stage: "没有实时预览时", events: [receipt(report), done] },
  ])("$stage只保留一个正文和一份范围", async ({ events }) => {
    const html = await renderEvents(...events)
    expect(html.match(/经核对的正式结论。/g)).toHaveLength(1)
    expect(html.match(/测试银行 · 2026-07-31/g)).toHaveLength(1)
    expect(html.match(/data-answer-content/g)).toHaveLength(1)
    expect(html).not.toContain("已取得步骤结果")
    expect(html).not.toContain("导出查询结果")
  })

  it("普通查数的步骤表格仍可先展示，不提前填写正式结论", async () => {
    const html = await renderEvents(
      receipt({ kind: "metric_ask", status: "succeeded", public_answer: text, ...table }),
    )
    expect(html).toContain("已取得步骤结果")
    expect(html).toContain("数据明细")
    expect(html).not.toContain(summary)
  })
})
