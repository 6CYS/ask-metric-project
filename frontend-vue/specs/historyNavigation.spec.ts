import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter } from "vue-router"
import * as api from "../src/lib/agentApi"
import { historyTurnMessages } from "../src/lib/conversationHistory"
import QueryRunsView from "../src/views/QueryRunsView.vue"

vi.mock("../src/composables/useAuth", () => ({
  useAuth: () => ({ user: { value: { id: "admin", role_code: "SYSTEM_ADMIN" } } }),
}))
vi.mock("../src/components/AppShell.vue", () => ({
  default: { template: "<main><slot /></main>" },
}))
afterEach(() => { vi.restoreAllMocks() })

describe("个人问数记录按提问轮次展示", () => {
  const messages = [
    { role: "user", content: "余额" },
    { role: "assistant", content: "第一轮回答", querySqlReferences: ["A"] },
    { role: "user", content: "余额" },
    { role: "assistant", content: "第二轮回答", querySqlReferences: ["B"] },
    { role: "user", content: "上一期呢" },
    { role: "assistant", content: "", status: "pending" },
  ] as const
  const selection = { session_id: "s1", turn: 1, question: "余额", asked_at: 1 }

  it("同名问题只带回对应的回答和查询附件，最后一轮的运行状态不影响前面的回答", () => {
    expect(historyTurnMessages(messages, { ...selection, turn: 0 })).toEqual(messages.slice(0, 2))
    expect(historyTurnMessages(messages, selection)).toEqual(messages.slice(2, 4))
    expect(historyTurnMessages(messages, { ...selection, turn: 2, question: "上一期呢" }))
      .toEqual(messages.slice(4))
  })

  it("缺少回答时不借用下一轮，失效记录不展示别的轮次", () => {
    const unanswered = [messages[0], ...messages.slice(2)]
    expect(historyTurnMessages(unanswered, { ...selection, turn: 0 })).toEqual([messages[0]])
    expect(historyTurnMessages(messages, { ...selection, question: "其他问题" })).toEqual([])
    expect(historyTurnMessages(messages, { ...selection, turn: 3 })).toEqual([])
  })
})

// 保持问数日志组件存在、改变当前路由，模拟 KeepAlive 中非活动的日志页。
async function renderLogAt(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ["query-runs", "chat"].map(name => ({ path: "/" + name, name, component: {} })),
  })
  await router.push(path)
  const offline = new Error("隔离测试")
  const list = vi.spyOn(api, "listQueryLogSessions").mockRejectedValue(offline)
  const logs = vi.spyOn(api, "getQueryLogSession").mockRejectedValue(offline)
  const diagnostics = vi.spyOn(api, "getDiagnosticSession").mockRejectedValue(offline)
  const diagnosticList = vi.spyOn(api, "listDiagnosticRounds").mockRejectedValue(offline)
  await renderToString(createSSRApp(QueryRunsView as Component).use(router))
  return { list, logs, diagnostics, diagnosticList }
}

describe("问数日志的会话详情只响应日志页地址", () => {
  it.each(["/chat?session=s1", "/chat?view=diagnostics&diagnosticSession=s2"])(
    "返回原会话 %s 时不请求日志和诊断",
    async path => {
      const requests = await renderLogAt(path)
      for (const request of Object.values(requests)) expect(request).not.toHaveBeenCalled()
    },
  )

  it("问数日志仍可直接打开会话", async () => {
    const { list, logs } = await renderLogAt("/query-runs?session=s1")
    expect(list).toHaveBeenCalledOnce()
    expect(logs).toHaveBeenCalledWith("s1", expect.any(AbortSignal))
  })

  it("诊断链接仍打开指定的诊断会话", async () => {
    const { diagnosticList, diagnostics } = await renderLogAt("/query-runs?view=diagnostics&diagnosticSession=s2")
    expect(diagnosticList).toHaveBeenCalledOnce()
    expect(diagnosticList).toHaveBeenCalledWith(expect.objectContaining({kind:"attention",page:"1"}),expect.any(AbortSignal))
    expect(diagnostics).toHaveBeenCalledWith("s2", expect.any(AbortSignal))
  })
})
