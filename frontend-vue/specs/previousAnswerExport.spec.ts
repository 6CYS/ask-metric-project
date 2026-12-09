import { describe, expect, it } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import BackendNextChatPanel from "../src/components/chat/BackendNextChatPanel.vue"
import type { AgentSessionDetail } from "../src/lib/agentApi"

const source = "对比结果：甲行增加，乙行减少。"
const reply = "可以下载刚才的回答。"

async function replay(reference: string | null, originalFailed = false) {
  const details = {
    kind: "conversation_reply", status: "answered", reply_type: "export_previous_pdf",
    ...(reference ? { export_action: { format: "pdf", source_request_id: reference } } : {}),
  }
  const session: AgentSessionDetail = {
    session_id: "comparison", created_at: 1, running: false,
    messages: [
      { role: "user", request_id: "read", text: "比较两家银行", timestamp: 1 },
      { role: "assistant", text: source, error: originalFailed ? "执行中断" : undefined, timestamp: 2 },
      { role: "user", request_id: "export", text: "导出成 PDF", timestamp: 3 },
      { role: "assistant", text: "", tools: ["conversation_reply"], timestamp: 4 },
      { role: "tool", tool: "conversation_reply", details, is_error: false, timestamp: 5 },
      { role: "assistant", text: reply, timestamp: 6 },
      { role: "user", request_id: "later", text: "其他查询", timestamp: 7 },
      { role: "assistant", text: "另一条回答。", timestamp: 8 },
    ],
  }
  const app = createSSRApp(BackendNextChatPanel as Component)
  let sourceId = ""
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$parent !== null) return
      const state = Reflect.get(this.$, "setupState") as {
        conversations: unknown[]
        conversationFromDetail(detail: AgentSessionDetail): { messages: { id: string; role: string; content: string }[] }
      }
      const detail = state.conversationFromDetail(session)
      const original = detail.messages.find(item => item.role === "assistant" && item.content.startsWith(source))
      if (!original) throw new Error("缺少原回答")
      sourceId = original.id
      state.conversations = [{ id: session.session_id, loaded: true, title: "对比", ...detail }]
    },
  })
  const html = await renderToString(app)
  return { html, sourceId }
}

describe("追问下载上一条回答", () => {
  it("刷新后下载仍指向已展示的原回答，即使会话中已有更新的回答", async () => {
    const { html, sourceId } = await replay("read")
    expect(html).toContain('aria-controls="chat-answer-' + sourceId + '"')
    expect(html).toContain('id="chat-answer-' + sourceId + '"')
    expect(html).toContain("下载 PDF")
    expect(html).toContain(reply)
  })

  it("服务端确认没有可导出的上一条回答时，提示本身也不提供导出", async () => {
    const { html } = await replay(null)
    expect(html).not.toContain("下载 PDF")
    expect(html.match(/导出查询结果/g)).toHaveLength(2)
  })

  it.each([["missing", false], ["export", false], ["later", false], ["read", true]] as const)(
    "原回答无法使用时不会改为导出其他气泡 %s / %s", async (reference, failed) => {
      const { html } = await replay(reference, failed)
      expect(html).toContain("原回答当前无法导出")
      expect(html).not.toContain("下载 PDF")
    },
  )
})
