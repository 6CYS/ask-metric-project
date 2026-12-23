import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import BackendNextChatPanel from "../src/components/chat/BackendNextChatPanel.vue"
import * as agentApi from "../src/lib/agentApi"
import type { AgentSessionDetail } from "../src/lib/agentApi"

const profile = vi.hoisted(() => ({
  id: "test", role_code: "USER", org_name: "甲行", can_query_all_organizations: false,
}))
vi.mock("../src/composables/useAuth", () => ({
  useAuth: () => ({ user: { value: profile } }),
}))
afterEach(() => { vi.restoreAllMocks() })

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
  let verify = () => Promise.resolve(false)
  let examples: string[] = []
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$parent !== null) return
      const state = Reflect.get(this.$, "setupState") as {
        conversations: unknown[]
        exampleQuestions: string[]
        verifyExport(message: unknown): Promise<boolean>
        conversationFromDetail(detail: AgentSessionDetail): { messages: { id: string; role: string; content: string }[] }
      }
      const detail = state.conversationFromDetail(session)
      const original = detail.messages.find(item => item.role === "assistant" && item.content.startsWith(source))
      if (!original) throw new Error("缺少原回答")
      sourceId = original.id
      state.conversations = [{ id: session.session_id, serverId: session.session_id, loaded: true, title: "对比", ...detail }]
      verify = () => state.verifyExport(original)
      examples = state.exampleQuestions
    },
  })
  const html = await renderToString(app)
  return { html, sourceId, session, verify, examples }
}

describe("追问下载上一条回答", () => {
  it("刷新后下载仍指向已展示的原回答，即使会话中已有更新的回答", async () => {
    const { html, sourceId } = await replay("read")
    expect(html).toContain('aria-controls="chat-answer-' + sourceId + '"')
    expect(html).toContain('id="chat-answer-' + sourceId + '"')
    expect(html.match(/下载 PDF/g)).toHaveLength(1)
    expect(html).not.toContain("导出查询结果")
    expect(html).toContain(reply)
  })

  it("服务端确认没有可导出的上一条回答时，提示本身也不提供导出", async () => {
    const { html } = await replay(null)
    expect(html).not.toContain("下载 PDF")
    expect(html).not.toContain("导出查询结果")
  })

  it.each([["missing", false], ["export", false], ["later", false], ["read", true]] as const)(
    "原回答无法使用时不会改为导出其他气泡 %s / %s", async (reference, failed) => {
      const { html } = await replay(reference, failed)
      expect(html).toContain("原回答当前无法导出")
      expect(html).not.toContain("下载 PDF")
    },
  )
})

describe("按当前权限展示和导出", () => {
  it("下载前只读复核原轮次，其他轮次可见不能代替原轮次", async () => {
    const { session, verify } = await replay("read")
    const load = vi.spyOn(agentApi, "getAgentSession").mockResolvedValueOnce(session)
    expect(await verify()).toBe(true)
    expect(load).toHaveBeenCalledWith("comparison", { resume: false })
    const denied: AgentSessionDetail = { ...session, messages: [
      { role: "user", text: "比较两家银行", timestamp: 1 },
      { role: "assistant", text: "此轮历史结果当前不可访问。", timestamp: 2 },
      ...session.messages.slice(2),
    ] }
    load.mockResolvedValueOnce(denied)
    expect(await verify()).toBe(false)
    load.mockResolvedValueOnce({ ...session, session_id: "other" })
    await expect(verify()).rejects.toThrow("会话详情不完整")
  })

  it.each([["USER", true], ["USER", false], ["SYSTEM_ADMIN", false]] as const)(
    "推荐问题使用后端范围 %s %s", async (role, full) => {
      profile.role_code = role
      profile.can_query_all_organizations = full
      const { examples } = await replay("read")
      expect(examples.some(text => text.includes("各家农商行"))).toBe(full)
      expect(examples.every(text => text.includes(profile.org_name))).toBe(!full)
    },
  )
})
