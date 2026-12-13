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
