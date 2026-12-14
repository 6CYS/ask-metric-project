import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import * as api from "../src/lib/api"
import { useAuth } from "../src/composables/useAuth"
import { groupBusinessSteps } from "../src/lib/toolCallSummary"
import BackendNextChatPanel from "../src/components/chat/BackendNextChatPanel.vue"
import AgentMessageDiagnostics from "../src/components/chat/AgentMessageDiagnostics.vue"
import { mergeConversationHistory } from "../src/lib/conversationHistory"
import {
  cancelAgentOperation,
  cancelAgentRequest,
  getAgentSession,
  observeAgentSession,
  promptAgentSession,
  type AgentSessionDetail,
  type AgentSnapshot,
  type AgentStreamEvent,
} from "../src/lib/agentApi"
import type { RoundExecutionSnapshot } from "../src/types/roundExecution"

// 只隔离HTTP响应，真实SSE解析与取消边界均通过公开观察入口执行。
afterEach(() => vi.unstubAllGlobals())

function block(event: AgentStreamEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

const lateDelta = { type: "answer_delta", call_seq: 1, mode: "text", text: "不应晚到" } as const
const terminal = { type: "run_terminal", run_status: "completed", answer_status: "ok" } as const

describe("显式停止接口", () => {
  it.each([
    { status: 202, expected: "queued" },
    { status: 204, expected: "confirmed" },
  ])("接纳 $status 空响应，不要求代理补充 Content-Length", async ({ status, expected }) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(new Response(null, { status })))
    vi.stubGlobal("fetch", fetcher)

    await expect(cancelAgentRequest("session/a", "request-a")).resolves.toBe(expected)
    await expect(cancelAgentOperation("session/a", "operation-a")).resolves.toBe(expected)
    expect(
      fetcher.mock.calls.map(([url, init]) => ({ url, method: init?.method, body: init?.body })),
    ).toEqual([
      {
        url: "/agent-api/sessions/session%2Fa/cancel",
        method: "POST",
        body: '{"request_id":"request-a"}',
      },
      {
        url: "/agent-api/sessions/session%2Fa/cancel",
        method: "POST",
        body: '{"operation_id":"operation-a"}',
      },
    ])
  })

  it("停止被服务端拒绝时仍保留错误和状态码", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ detail: "无权访问该会话" }, { status: 403 })),
    )
    await expect(cancelAgentRequest("session", "request")).rejects.toMatchObject({
      status: 403,
      message: "无权访问该会话",
    })
  })

  it("未知成功状态不能被误认成已停止", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null)))
    await expect(cancelAgentOperation("session", "operation")).rejects.toMatchObject({
      status: 200,
    })
  })

  it("详情接口仍要求 JSON，不把缺少正文当成有效详情", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null)))
    await expect(getAgentSession("session")).rejects.toBeInstanceOf(SyntaxError)
  })
})

type ChatState = {
  conversations: Array<{
    id: string
    serverId: string
    title: string
    preview: string
    loaded: boolean
    persisted: boolean
    running: boolean
    checking?: boolean
    activeOperationId: string
    questionStates: []
    messages: Array<{
      id: string
      role: string
      content: string
      status: string
      nativeAnswer: boolean
      execution?: RoundExecutionSnapshot
      toolCalls?: Array<{ id?: string; elapsedMs?: number; tool: string; status: string; summary?: { note?: string; conditions?: Array<{ label: string; value: string }> } }>
      activities?: Array<{ id: string; label: string; status: string; startedAt: number; summary?: { note?: string; conditions?: Array<{ label: string; value: string }> } }>
      retryable?: boolean
    }>
  }>
  message: string
  conversationFromDetail(detail: AgentSessionDetail): { messages: ChatState["conversations"][number]["messages"] }
  activeConversationId: string
  prepareQuestionRetry(message: ChatState["conversations"][number]["messages"][number]): Promise<void>
  activeConversationIsStopping: boolean
  isConversationLoading: boolean
  historyUnavailable: boolean
  queryReadiness: { status: string }
  selectConversation(id: string): Promise<void>
  handleSubmit(text: string): void
  refreshRunningSessions(signal: AbortSignal): Promise<void>
  abortControllers: Map<string, AbortController>
  markConversationSending(id: string, sending: boolean): void
  stopActiveConversation(): Promise<void>
  failMessage(conversationId: string, messageId: string, error: unknown): void
  handleStreamEvent(id: string, assistantId: string, event: AgentStreamEvent): void
}

async function chat() {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  )
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
  let state: ChatState | undefined
  const component = BackendNextChatPanel as Component
  const app = createSSRApp(component)
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (
        this.$.type === component ||
        this.$.type.__file === (component as { __file?: string }).__file
      ) {
        state = Reflect.get(this.$, "setupState") as ChatState
      }
    },
  })
  // 使用真实组件处理器；只隔离 HTTP，SSR 不启动真实模型、目录预取或浏览器定时轮询。
  await renderToString(app)
  if (!state) throw new Error("未捕获聊天组件状态")
  state.conversations = ["one", "two"].map((id) => ({
    id,
    serverId: id,
    title: "隔离会话",
    preview: "",
    loaded: true,
    persisted: true,
    running: true,
    activeOperationId: `operation-${id}`,
    questionStates: [],
    messages: [
      { id: "answer", role: "assistant", content: "", status: "pending", nativeAnswer: true },
    ],
  }))
  state.activeConversationId = "one"
  state.markConversationSending("one", true)
  const controller = new AbortController()
  state.abortControllers.set("one", controller)
  return { state, controller }
}

describe("未加载完成的历史会话", () => {
  afterEach(() => {
    useAuth().clearAuth()
    vi.restoreAllMocks()
  })

  it.each([200, 404])("A→B→A 忽略过期的 %s，最新详情失败后不向空会话提交", async status => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
    vi.spyOn(api, "ssoLoginUser").mockResolvedValue({
      user: { id: "1", username: "user", display_name: "测试", org_code: "HQ", org_name: "总行", role_code: "SYSTEM_ADMIN" },
      access_token: "unit-test", token_type: "bearer", expires_in: 60,
    })
    await useAuth().loginWithSso("unit-test")
    const { state } = await chat()
    state.markConversationSending("one", false)
    state.queryReadiness.status = "ready"
    state.conversations.forEach(item => { item.running = false })
    const target = state.conversations[0]!
    target.loaded = false
    target.messages = []
    let respond!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
      .mockResolvedValueOnce(Response.json({ session_id: "two", running: false, messages: [] }))
      .mockResolvedValueOnce(Response.json({ session_id: "one", running: false, messages: [] }))
    vi.stubGlobal("fetch", fetcher)
    const previous = state.selectConversation("one")
    await state.selectConversation("two")
    await state.selectConversation("one")
    respond(Response.json({ session_id: "one", messages: [], running: false }, { status }))
    await previous
    expect(state.isConversationLoading).toBe(false)
    expect(state.conversations[0]).toMatchObject({ id: "one", loaded: false })
    expect(state.historyUnavailable).toBe(true)
    state.handleSubmit("继续")
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(target.messages).toEqual([])
    await state.selectConversation("one")
    expect(state.historyUnavailable).toBe(false)
  })
})

describe("后台会话运行状态同步", () => {
  it("列表在终态之前发出、之后返回，不复活后台会话的转圈", async () => {
    const { state } = await chat()
    const started = new Set(state.conversations)
    const stale = state.conversations.map((item) => ({ ...item }))
    state.activeConversationId = "two"
    state.handleStreamEvent("one", "answer", terminal)
    state.markConversationSending("one", false)
    const merged = mergeConversationHistory(state.conversations, stale, "two", new Set(), started)
    expect(merged.find((item) => item.id === "one")?.running).toBe(false)
  })

  it("未打开的会话结束后自动停转，正常接收事件的另一会话不受影响", async () => {
    const { state } = await chat()
    state.conversations[1]!.loaded = false
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ active: [] }))
    vi.stubGlobal("fetch", fetcher)
    await state.refreshRunningSessions(new AbortController().signal)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe("/agent-api/sessions?view=active")
    expect(state.conversations.map((item) => item.running)).toEqual([true, false])
  })

  it("断线后先保持待确认，恢复时只读回填最终结果，不重发提问", async () => {
    const { state } = await chat()
    state.activeConversationId = "two"
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ active: [] }))
      .mockResolvedValueOnce(Response.json({
        session_id: "two", running: false, operation_id: null,
        messages: [{ role: "assistant", business_protocol: "frame_v1", text: "已完成" }],
      }))
    vi.stubGlobal("fetch", fetcher)
    const { signal } = new AbortController()
    await state.refreshRunningSessions(signal)
    expect(state.conversations[1]).toMatchObject({ checking: true, running: true })
    await state.refreshRunningSessions(signal)
    expect(state.conversations[1]).toMatchObject({
      running: false, activeOperationId: null, messages: [{ content: "已完成", status: "done" }],
    })
    expect(state.conversations[1]?.checking).toBeFalsy()
    expect(fetcher.mock.calls[2]?.[0]).toBe("/agent-api/sessions/two?resume=false")
  })

  it("迟到的空闲回执不能中断新一轮执行", async () => {
    const { state } = await chat()
    let respond!: (value: Response) => void
    const response = new Promise<Response>((resolve) => { respond = resolve })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockReturnValue(response))
    const request = state.refreshRunningSessions(new AbortController().signal)
    state.markConversationSending("two", true)
    state.conversations[1]!.activeOperationId = "new-operation"
    respond(Response.json({ active: [] }))
    await request
    expect(state.conversations[1]).toMatchObject({ running: true, activeOperationId: "new-operation" })
  })

  it("旧操作的结束事件不能清除正在执行的新操作", async () => {
    const { state } = await chat()
    state.handleStreamEvent("one", "answer", { ...terminal, operation_id: "previous-operation" })
    expect(state.conversations[0]).toMatchObject({
      running: true, activeOperationId: "operation-one", messages: [{ status: "pending" }],
    })
  })

  it("旧服务列表仍可确认运行状态，缺失字段不能判为结束", async () => {
    const { state } = await chat()
    state.conversations[1]!.loaded = false
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ active: [{ session_id: "two" }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ session_id: "two", running: true }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ session_id: "two", running: false }] }))
    vi.stubGlobal("fetch", fetcher)
    const { signal } = new AbortController()
    await state.refreshRunningSessions(signal)
    expect(state.conversations[1]).toMatchObject({ checking: true, running: true })
    await state.refreshRunningSessions(signal)
    expect(state.conversations[1]).toMatchObject({ checking: false, running: true })
    await state.refreshRunningSessions(signal)
    expect(state.conversations[1]?.running).toBe(false)
  })

  it("当前会话断线后，已有消息不能让旧的运行状态盖过新列表", async () => {
    const { state } = await chat()
    const current = state.conversations
    const fresh = current.map((item) => ({ ...item, running: false, loaded: false, messages: [] }))
    const merged = mergeConversationHistory(current, fresh, "two", new Set(["one"]), new Set(current))
    expect(merged.find((item) => item.id === "two")).toMatchObject({ running: false, loaded: false })
    expect(merged.find((item) => item.id === "one")?.running).toBe(true)
  })
})

describe("聊天停止的异步确认", () => {
  it("202 保留观察与待完成状态，重复点击不重发，终态才清除停止提示", async () => {
    const { state, controller } = await chat()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }))
    vi.stubGlobal("fetch", fetcher)
    await Promise.all([state.stopActiveConversation(), state.stopActiveConversation()])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(false)
    expect(state.activeConversationIsStopping).toBe(true)
    expect(state.conversations[0]).toMatchObject({
      running: true,
      messages: [{ status: "pending", content: "" }],
    })
    state.handleStreamEvent("one", "answer", {
      type: "run_terminal",
      run_status: "aborted",
      answer_status: "idle",
    })
    expect(state.activeConversationIsStopping).toBe(false)
    expect(state.conversations[0]).toMatchObject({ running: false, messages: [{ status: "done" }] })
  })

  it("204 结束观察后只读回填真实终态，保留已经完成的回答", async () => {
    const { state, controller } = await chat()
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 })),
    )
    await state.stopActiveConversation()
    expect(controller.signal.aborted).toBe(true)
    expect(state.activeConversationIsStopping).toBe(false)
    expect(state.conversations[0]?.checking).toBe(true)
    state.markConversationSending("one", false)
    state.conversations[1]!.running = false
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ active: [] }))
      .mockResolvedValueOnce(Response.json({ session_id: "one", running: false,
        messages: [{ role: "assistant", business_protocol: "frame_v1", text: "已正常完成" }] }))
    vi.stubGlobal("fetch", fetcher)
    await state.refreshRunningSessions(new AbortController().signal)
    expect(fetcher.mock.calls[1]?.[0]).toBe("/agent-api/sessions/one?resume=false")
    expect(state.conversations[0]?.messages[0]?.content).toBe("已正常完成")
  })

  it("停止中切换会话不把提示带到其他会话，流出错后清除原提示", async () => {
    const { state } = await chat()
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 })),
    )
    await state.stopActiveConversation()
    state.activeConversationId = "two"
    expect(state.activeConversationIsStopping).toBe(false)
    expect(() =>
      state.handleStreamEvent("one", "answer", { type: "error", message: "观察连接中断" }),
    ).toThrow("观察连接中断")
    state.activeConversationId = "one"
    expect(state.activeConversationIsStopping).toBe(false)
  })

  it.each([202, 204, 500])("终态早于停止回执时，迟到的 %s 不影响结果", async status => {
    const { state, controller } = await chat()
    let respond: (value: Response) => void = () => {
      throw new Error("停止请求尚未发出")
    }
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(
        () =>
          new Promise((resolve) => {
            respond = resolve
          }),
      ),
    )
    const stopping = state.stopActiveConversation()
    expect(state.activeConversationIsStopping).toBe(true)
    state.handleStreamEvent("one", "answer", terminal)
    respond(new Response(null, { status }))
    await stopping
    expect(state.activeConversationIsStopping).toBe(false)
    expect(controller.signal.aborted).toBe(false)
    expect(state.conversations[0]?.running).toBe(false)
  })

  it("上一轮迟到的停止确认不能清除下一轮正在等待的停止状态", async () => {
    const { state } = await chat()
    let confirm: (value: Response) => void = () => {
      throw new Error("未发送停止请求")
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            confirm = resolve
          }),
      )
      .mockResolvedValue(new Response(null, { status: 202 }))
    vi.stubGlobal("fetch", fetcher)
    const previous = state.stopActiveConversation()
    state.handleStreamEvent("one", "answer", terminal)
    state.conversations[0]!.running = true
    state.conversations[0]!.activeOperationId = "next-operation"
    const current = new AbortController()
    state.abortControllers.set("one", current)
    await state.stopActiveConversation()
    confirm(new Response(null, { status: 204 }))
    await previous
    expect(current.signal.aborted).toBe(false)
    expect(state.activeConversationIsStopping).toBe(true)
  })
})

describe("SSE观察取消", () => {
  it("同一网络块的首个事件触发停止后，不继续交付已缓冲正文", async () => {
    const controller = new AbortController()
    const events: AgentStreamEvent[] = []
    const response = new Response(block({ type: "progress" }) + block(lateDelta) + block(terminal))
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    vi.stubGlobal("fetch", fetcher)
    await expect(
      observeAgentSession("session", {
        signal: controller.signal,
        onEvent: (event) => {
          events.push(event)
          controller.abort()
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(events.map((event) => event.type)).toEqual(["progress"])
  })

  it("等待读取期间取消后，随后到达的数据不进入消息状态", async () => {
    const controller = new AbortController()
    const events: AgentStreamEvent[] = []
    let incoming: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start: (stream) => {
        incoming = stream
      },
    })
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body)))
    const result = observeAgentSession("session", {
      signal: controller.signal,
      onEvent: (event) => events.push(event),
    })
    await Promise.resolve()
    controller.abort()
    incoming?.enqueue(new TextEncoder().encode(block(lateDelta) + block(terminal)))
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    expect(events).toEqual([])
  })

  it("终态之后同块中的晚到预览不能再覆盖正式结果", async () => {
    const events: AgentStreamEvent[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(block(terminal) + block(lateDelta))),
    )
    await observeAgentSession("session", { onEvent: (event) => events.push(event) })
    expect(events).toEqual([terminal])
  })

  it("正式提问声明流式能力并接收服务端累计正文", async () => {
    const events: AgentStreamEvent[] = []
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(block(lateDelta) + block(terminal)))
    vi.stubGlobal("fetch", fetcher)
    await promptAgentSession("session", { request_id: "req", message: "查询" }, { onEvent: event => events.push(event) })
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(url).toBe("/agent-api/sessions/session/prompt")
    expect(init?.method).toBe("POST")
    expect(new Headers(init?.headers).get("X-Agent-Answer-Streaming")).toBe("v1")
    expect(events).toEqual([lateDelta, terminal])
  })

  it("刷新恢复只GET观察原会话，不重新提交问题", async () => {
    const events: AgentStreamEvent[] = []
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(block(terminal)))
    vi.stubGlobal("fetch", fetcher)
    await observeAgentSession("original-session", { onEvent: (event) => events.push(event) })
    expect(events).toEqual([terminal])
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(url).toBe("/agent-api/sessions/original-session/stream")
    expect(init?.method).toBe("GET")
    expect(new Headers(init?.headers).get("X-Agent-Answer-Streaming")).toBe("v1")
    expect(init?.body).toBeUndefined()
  })
})


describe("模型故障的消息收尾", () => {
  it.each([
    { run_status: "failed", answer_status: "error" },
    { run_status: "aborted", answer_status: "idle" },
  ])("$run_status 不将未结束步骤伪装成已完成", async (terminal) => {
    const { state } = await chat()
    state.conversations[0]!.messages[0]!.toolCalls = [{ tool: "metric_query", status: "running" }]
    state.conversations[0]!.messages[0]!.activities = [{ id: "model", label: "模型服务连接恢复", status: "running", startedAt: Date.now() }]
    state.handleStreamEvent("one", "answer", { type: "run_terminal", ...terminal })
    expect(state.conversations[0]!.messages[0]).toMatchObject({
      toolCalls: [{ status: "interrupted" }], activities: [{ status: "interrupted" }],
    })
  })

  it("429 保留已正式交付正文，给出繁忙原因而不再报整轮执行失败", async () => {
    const { state } = await chat()
    state.conversations[0]!.messages[0]!.content = "已经核验并交付的第一部分。"
    state.handleStreamEvent("one", "answer", {
      type: "run_terminal", run_status: "failed", answer_status: "error", error_code: "MODEL_RATE_LIMITED",
    })
    expect(state.conversations[0]!.messages[0]!.content).toContain("已经核验并交付的第一部分。")
    expect(state.conversations[0]!.messages[0]!.content).toContain("请求较多")
    expect(state.conversations[0]!.running).toBe(false)
  })

  it("重新提问只回填末轮问题，不自动发起模型请求", async () => {
    const { state } = await chat()
    state.markConversationSending("one", false)
    state.conversations[0]!.running = false
    state.conversations[0]!.messages.unshift({ id: "question", role: "user", content: "原问题", status: "done", nativeAnswer: true })
    const answer = state.conversations[0]!.messages[1]!
    answer.status = "error"
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetcher)
    await state.prepareQuestionRetry(answer)
    expect(state.message).toBe("原问题")
    expect(fetcher).not.toHaveBeenCalled()
    expect(state.conversations[0]!.messages).toHaveLength(2)
    state.message = "尚未发送的草稿"
    await state.prepareQuestionRetry(answer)
    expect(state.message).toBe("尚未发送的草稿")
    state.message = ""
    state.conversations[0]!.running = true
    await state.prepareQuestionRetry(answer)
    expect(state.message).toBe("")
    state.conversations[0]!.running = false
    answer.retryable = false
    await state.prepareQuestionRetry(answer)
    expect(state.message).toBe("")
    answer.retryable = true
    state.conversations[0]!.messages.push({ id: "later-question", role: "user", content: "后续问题", status: "done", nativeAnswer: true })
    await state.prepareQuestionRetry(answer)
    expect(state.message).toBe("")
  })
})


describe("停止后的进展文案", () => {
  it.each(["terminal-aborted", "terminal-failed", "local-aborted", "local-failed"])("%s 清除未结束动作的动态提示，保留条件和已完成记录", async (path) => {
    const { state } = await chat()
    const conditions = [{ label: "机构", value: "已选机构" }]
    const answer = state.conversations[0]!.messages[0]!
    answer.activities = [
      { id: "model-retry", label: "重试模型服务", status: "running", startedAt: Date.now(), summary: { note: "正在进行第 1 次重试，可停止等待。", conditions } },
      { id: "confirmed", label: "确认条件", status: "done", startedAt: Date.now(), summary: { note: "已确认查询条件" } },
    ]
    answer.toolCalls = [{ tool: "metric_query", status: "running", summary: { note: "正在查询", conditions } }]
    if (path.startsWith("terminal")) state.handleStreamEvent("one", "answer", {
      type: "run_terminal", run_status: path.endsWith("aborted") ? "aborted" : "failed", answer_status: path.endsWith("aborted") ? "idle" : "error",
    })
    else state.failMessage("one", "answer", path.endsWith("aborted") ? new DOMException("停止", "AbortError") : new Error("连接中断"))
    const result = state.conversations[0]!.messages[0]!
    expect(result.activities?.[0]).toMatchObject({ status: "interrupted", summary: { conditions } })
    expect(result.activities?.[0]?.summary?.note).toBeUndefined()
    expect(result.toolCalls?.[0]).toMatchObject({ status: "interrupted", summary: { conditions } })
    expect(result.toolCalls?.[0]?.summary?.note).toBeUndefined()
    expect(result.activities?.[1]?.summary?.note).toBe("已确认查询条件")
  })
})

describe("重连与历史详情恢复模型重试", () => {
  const execution: RoundExecutionSnapshot = {
    schema_version: 1,
    request_id: "current-request",
    operation_id: "operation-one",
    started_at: 1000,
    observed_at: 31000,
    ended_at: null,
    total_ms: 30000,
    model_ms: 30000,
    model_calls: 1,
    model_phase: "retry_wait",
    slow_phase: null,
    timeouts: [{ id: "call", code: "MODEL_FIRST_RESPONSE_TIMEOUT", occurred_at: 31000, recovery: "retrying" }],
    capture_complete: true,
  }
  const snapshot: AgentSnapshot = {
    running: true,
    operation_id: execution.operation_id,
    messages: [{ role: "user", text: "查询指标", request_id: execution.request_id, timestamp: 1000 }],
    executions: [{ ...execution, request_id: "previous-request", ended_at: 1000 }, execution],
  }
  const failure = {
    role: "assistant", text: "响应超时，本轮未能生成完整回答。请稍后重试。",
    error: "响应超时，本轮未能生成完整回答。请稍后重试。",
    error_code: "MODEL_FIRST_RESPONSE_TIMEOUT", business_protocol: "frame_v1", timestamp: 31000,
  } as const
  const retry = {
    type: "activity", activity_id: "model-retry:step", status: "running", label: "重试模型服务",
  } as const

  it.each(["accepted", "snapshot"] as const)("%s 按本轮请求恢复待答消息的执行统计", async (type) => {
    const { state } = await chat()
    state.handleStreamEvent("one", "answer", type === "accepted" ? { type, snapshot } : { type, ...snapshot })
    expect(state.conversations[0]?.messages.slice(-1)[0]).toMatchObject({
      id: "answer",
      role: "assistant",
      status: "pending",
      requestId: execution.request_id,
      execution,
    })
  })

  it.each([true, false])("详情和观察流只将本轮还原为待答，保留历史失败和终态（含失败尝试 %s）", async (withAttempt) => {
    const { state } = await chat()
    const messages = [
      { role: "user", text: "上轮问题", timestamp: 0, request_id: "previous-request" },
      { ...failure, timestamp: 500 },
      ...snapshot.messages,
      ...(withAttempt ? [failure] : []),
    ]
    const detail = { ...snapshot, messages, session_id: "one", created_at: 0 }
    state.handleStreamEvent("one", "answer", { type: "snapshot", ...detail })
    for (const restored of [state.conversationFromDetail(detail), state.conversations[0]]) {
      expect(restored?.messages).toHaveLength(4)
      expect(restored?.messages[1]).toMatchObject({ status: "error", content: failure.text, requestId: "previous-request" })
      expect(restored?.messages[3]).toMatchObject({ status: "pending", requestId: execution.request_id, execution })
    }
    const finished = { ...execution, model_phase: null, ended_at: 32000, timeouts: [] }
    state.handleStreamEvent("one", "answer", {
      type: "snapshot", ...detail, running: false, messages: [...messages.slice(0, 3), failure], executions: [finished],
    })
    state.handleStreamEvent("one", "answer", {
      type: "run_terminal", run_status: "failed", answer_status: "failed", error_code: failure.error_code,
    })
    expect(state.conversations[0]?.messages[3]).toMatchObject({ status: "error", content: failure.text, execution: finished })
  })

  it("断线错过重试结束后按恢复快照展示实际查询，终态不补造重试成功", async () => {
    const { state } = await chat()
    const send = (event: AgentStreamEvent) => state.handleStreamEvent("one", "answer", event)
    send({ type: "snapshot", ...snapshot })
    send({ ...retry, activity_id: "confirmed", label: "确认条件", status: "done" })
    send(retry)
    const recovered: RoundExecutionSnapshot = {
      ...execution, model_phase: "waiting", retry_reason: null,
      timeouts: execution.timeouts.map(item => ({ ...item, recovery: "recovered" })),
    }
    send({ type: "snapshot", ...snapshot, executions: [recovered] })
    send({ type: "tool_start", tool: "metric_query", tool_call_id: "query" })
    const answer = state.conversations[0]?.messages[1]
    const html = await renderToString(createSSRApp(AgentMessageDiagnostics as Component, {
      question: "查询指标", taskIds: [], pending: answer?.status === "pending",
      execution: answer?.execution, tools: answer?.toolCalls, activities: answer?.activities,
    }))
    expect(html).toContain("正在查询指标数据")
    expect(html).toContain("模型响应超时，重试后已恢复")
    expect(html).not.toContain("正在重试…")
    expect(answer?.activities?.map(item => item.id)).toEqual(["confirmed"])
    // 共享流可能在恢复快照之后又重放旧的活动，整轮成功不能替代单次重试回执。
    send(retry)
    send(terminal)
    expect(state.conversations[0]?.messages[1]?.activities?.map(item => item.id)).toEqual(["confirmed"])
  })
})

describe("批量工具进度在实时流和会话快照中的一致性", () => {
  const call = { tool: "metric_query", tool_call_id: "call" }
  const success = {
    kind: "analysis_evidence", status: "succeeded", row_count: 1,
    actual_dates: ["2026-06-30"], org_names: ["甲行"], metric_names: ["指标甲"],
  }
  const failure = { kind: "analysis_evidence", status: "failed", error_code: "ANALYSIS_BATCH_FAILED" }
  const denied = { ...failure, http_status: 403 }
  const details = { kind: "semantic_results", status: "partial", results: [success, failure, denied] }
  const end = { type: "tool_end", ...call, isError: false, details, occurred_at: 800 } as const
  const snapshot = {
    type: "snapshot", running: true, operation_id: "operation-one",
    messages: [
      { role: "user", text: "查询多个指标", request_id: "request", timestamp: 0 },
      { role: "assistant", text: "", tool_calls: [{ tool: call.tool, id: call.tool_call_id }], timestamp: 100 },
      { role: "tool", ...call, details, is_error: false, elapsed_ms: 700, timestamp: 800 },
    ],
  } satisfies AgentStreamEvent

  it("同一次查询保留各批结果，失败不覆盖已有数据，重连重放不追加步骤", async () => {
    const { state } = await chat()
    const send = (event: AgentStreamEvent) => state.handleStreamEvent("one", "answer", event)
    const calls = () => state.conversations[0]?.messages.slice(-1)[0]?.toolCalls ?? []
    const visible = () => groupBusinessSteps(calls()).map(({ id, summary }) => ({ id, summary }))
    send({ type: "tool_start", ...call })
    send(end)
    const live = visible()
    expect(live).toMatchObject([
      { summary: { note: "已取得 1 条数据", conditions: [
        { label: "指标", value: "指标甲" }, { label: "机构", value: "甲行" }, { label: "数据日期", value: "2026-06-30" },
      ] } },
      { summary: { note: "当前账号无权查询这项数据" } },
    ])
    expect(calls().map(step => step.status)).toEqual(["done", "error", "error"])
    expect(new Set(calls().map(step => step.id)).size).toBe(3)
    send(snapshot)
    expect(visible()).toEqual(live)
    expect(calls().filter(step => step.elapsedMs !== undefined).map(step => step.elapsedMs)).toEqual([700])
    send({ type: "tool_start", ...call })
    send(end)
    expect(calls()).toHaveLength(3)
    expect(visible()).toEqual(live)
    send({ ...snapshot, running: false })
    expect(visible()).toEqual(live)
  })

  it("无新增证据的复用结束真实步骤，空失败批次不冒充成功", async () => {
    const { state } = await chat()
    const send = (event: AgentStreamEvent) => state.handleStreamEvent("one", "answer", event)
    send({ type: "tool_start", ...call })
    send({ ...end, details: { kind: "semantic_results", status: "succeeded", reused: true, results: [] } })
    send({ type: "tool_start", ...call, tool_call_id: "failed" })
    send({ ...end, tool_call_id: "failed", details: { kind: "semantic_results", status: "failed", results: [] } })
    const calls = state.conversations[0]?.messages[0]?.toolCalls ?? []
    expect(calls).toMatchObject([{ status: "done", summary: { note: "已读取已有查询结果" } }, { status: "error" }])
    expect(groupBusinessSteps(calls)).toHaveLength(1)
  })

  it("整轮终态不能补造没有收到结束回执的查询成功", async () => {
    const { state } = await chat()
    state.handleStreamEvent("one", "answer", { type: "tool_start", ...call })
    state.handleStreamEvent("one", "answer", terminal)
    expect(groupBusinessSteps(state.conversations[0]?.messages[0]?.toolCalls ?? [])).toEqual([])
  })
})

it("SSE 逐字节跨块接收 UTF-8 多字节正文与 CRLF 时仍按原顺序投影", async () => {
  const bytes = new TextEncoder().encode((block(lateDelta) + block(terminal)).replace(/\n/g, "\r\n"))
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body)))
  const events: AgentStreamEvent[] = []
  await observeAgentSession("session", { onEvent: event => events.push(event) })
  expect(events).toEqual([lateDelta, terminal])
})
