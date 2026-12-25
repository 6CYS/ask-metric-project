import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as api from "../src/lib/api"
import type { SamplingDraft } from "../src/lib/agentModelDraft"
import type {
  AgentRuntimeSnapshot,
  ConfigVersion,
  ModelEndpointConfig,
  PromptTemplateConfig,
  SmartConfigResponse,
} from "../src/types/api"
import LlmView from "../src/views/LlmView.vue"
import AgentRuntimePanel from "../src/components/llm/AgentRuntimePanel.vue"

vi.mock("@/components/AppShell.vue", () => ({ default: { render: () => null } }))

async function setup<T>(
  component: Component,
  props = {},
  beforeRender?: (state: T) => Promise<void>,
) {
  const app = createSSRApp(component, props)
  let state: T | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$parent === null) state = Reflect.get(this.$, "setupState") as T
    },
    // SSR 完成后 Vue 会释放同步侦听器，依赖实时输入的测试在渲染完成前执行。
    async serverPrefetch(this: ComponentPublicInstance) {
      if (this.$parent === null && state && beforeRender) await beforeRender(state)
    },
  })
  await renderToString(app)
  if (!state) throw new Error("未挂载配置页")
  return state
}

function prompt(system: string): PromptTemplateConfig {
  return {
    system,
    version: "1",
    display_name: "提示",
    description: "",
    editable_fields: ["system"],
    enable_thinking: false,
  }
}

function config(system = "初始", revision = "r1"): SmartConfigResponse {
  const endpoint: ModelEndpointConfig = {
    enabled: true,
    base_url: "",
    path: "",
    model: "",
    send_model: true,
    api_key_env: "",
    authentication: { type: "none", header: "", prefix: "" },
    timeout_seconds: 60,
    extra_body: {},
  }
  return {
    config: {
      provider: "isolated",
      schema_version: 2,
      models: {
        chat: {
          ...endpoint,
          temperature: null,
          max_tokens: null,
          response_format: "text",
          send_response_format: false,
          enable_thinking: false,
          send_enable_thinking: false,
          user_message_suffix: "",
          chat_template_kwargs: { enable_thinking: false },
        },
        embedding: { ...endpoint, dimensions: null, encoding_format: null, user: null },
        reranker: {
          ...endpoint,
          top_n: 5,
          return_documents: false,
          send_top_n: false,
          send_return_documents: false,
          documents_field: "texts",
        },
      },
    },
    model_revision: "m1",
    api_key_configured: { chat: false, embedding: false, reranker: false },
    prompts: { schema_version: 1, prompts: { a: prompt(system), b: prompt("乙") } },
    prompt_revisions: { a: revision, b: "b1" },
    write_enabled: true,
    write_token_required: false,
  }
}
const version: ConfigVersion = {
  id: "old",
  resource_key: "a",
  resource_type: "prompt",
  version_number: 1,
  action: "publish",
  created_at: "2026-01-01T00:00:00Z",
  created_by: "test",
}
type Panel = {
  configResponse: SmartConfigResponse
  promptDraft: PromptTemplateConfig
  modelDraft: SmartConfigResponse["config"]
  selectedPromptName: string
  versions: ConfigVersion[]
  message: string
  errorMessage: string
  historyError: string
  revisionMissing: boolean
  loadAll(refresh?: boolean): Promise<void>
  requestRefresh(): Promise<void>
  confirmAction(): Promise<void>
  pending: { kind: string } | null
  saveModel(): Promise<void>
  savePrompt(): Promise<void>
  rollbackPrompt(version: ConfigVersion): Promise<void>
  selectPrompt(name: string): void
  initializeMissing(): Promise<void>
}
async function panel() {
  const read = vi.spyOn(api, "getSmartConfig").mockImplementation(() => Promise.resolve(config()))
  vi.spyOn(api, "getConfigurationSetupStatus").mockResolvedValue({
    missing_resources: ["agent-runtime"],
    write_enabled: true,
    write_token_required: false,
  })
  const history = vi.spyOn(api, "listPromptVersions").mockResolvedValue([version])
  const page = await setup<Panel>(LlmView as Component)
  await page.loadAll()
  return { page, read, history }
}

afterEach(() => vi.restoreAllMocks())

describe("智能配置的写入与回读", () => {
  it("发布成功后历史不可用时仍独立更新修订，不把读取故障当作写入失败", async () => {
    const { page, read, history } = await panel()
    page.promptDraft.system = "新内容"
    const write = vi.spyOn(api, "updatePromptConfig").mockResolvedValue(prompt("新内容"))
    history.mockRejectedValueOnce(new Error("历史不可用"))
    read.mockResolvedValueOnce(config("新内容", "r2"))
    await page.savePrompt()
    expect(write).toHaveBeenCalledWith("a", prompt("新内容"), "", "r1")
    expect(page.message).toContain("发布")
    expect(page.errorMessage).toBe("")
    expect(page.historyError).toContain("历史")
    expect(page.versions).toEqual([])
    expect(page.configResponse.prompt_revisions?.a).toBe("r2")
  })
  it("回滚成功后修订不可用时显示回执、禁止再写，刷新成功后才能使用新修订", async () => {
    const { page, read } = await panel()
    const rollback = vi.spyOn(api, "rollbackPromptConfig").mockResolvedValue(prompt("恢复"))
    const write = vi.spyOn(api, "updatePromptConfig").mockResolvedValue(prompt("后续"))
    read.mockRejectedValueOnce(new Error("读取失败"))
    await page.rollbackPrompt(version)
    expect(page.message).toContain("回滚")
    expect(page.errorMessage).toBe("")
    expect(page.promptDraft.system).toBe("恢复")
    expect(page.revisionMissing).toBe(true)
    await page.rollbackPrompt(version)
    await page.savePrompt()
    expect(rollback).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    read.mockResolvedValueOnce(config("恢复", "r2")).mockResolvedValueOnce(config("后续", "r3"))
    await page.loadAll(true)
    page.promptDraft.system = "后续"
    await page.savePrompt()
    expect(write).toHaveBeenCalledWith("a", prompt("后续"), "", "r2")
  })
  it("并发改写后不能把远端新修订绑定到本地回执，不能放宽已有修订约束", async () => {
    const { page, read } = await panel()
    page.promptDraft.system = "本地"
    vi.spyOn(api, "updatePromptConfig").mockResolvedValue(prompt("本地"))
    read.mockResolvedValueOnce(config("远端", "other"))
    await page.savePrompt()
    expect(page.promptDraft.system).toBe("本地")
    expect(page.revisionMissing).toBe(true)
  })
  it("保存模型时不提升未发布提示词的修订，发布冲突保留草稿", async () => {
    const { page } = await panel()
    page.promptDraft.system = "待发布"
    vi.spyOn(api, "updateSmartModel").mockResolvedValue(config("其他人修改", "r2"))
    await page.saveModel()
    const write = vi.spyOn(api, "updatePromptConfig").mockRejectedValue(new Error("版本冲突"))
    await page.savePrompt()
    expect(write).toHaveBeenCalledWith("a", prompt("待发布"), "", "r1")
    expect(page.errorMessage).toContain("版本冲突")
    expect(page.message).toBe("")
    expect(page.promptDraft.system).toBe("待发布")
  })
  it("重新激活页面保留未保存的草稿与修订，恢复权限重新读取", async () => {
    const { page, read } = await panel()
    page.promptDraft.system = "草稿"
    page.modelDraft.provider = "本地"
    page.selectPrompt("a")
    read.mockResolvedValueOnce({
      ...config("远端", "r2"),
      model_revision: "m2",
      write_enabled: false,
    })
    await page.loadAll()
    expect(page.promptDraft.system).toBe("草稿")
    expect(page.modelDraft.provider).toBe("本地")
    expect(page.configResponse.prompt_revisions?.a).toBe("r1")
    expect(page.configResponse.model_revision).toBe("m1")
    expect(page.configResponse.write_enabled).toBe(false)
  })
  it("切回原节点后先前的历史响应不得覆盖新列表", async () => {
    const { page, history } = await panel()
    let resolveHistory: (result: ConfigVersion[]) => void = () => {
      throw new Error("尚未请求历史")
    }
    const delayed = new Promise<ConfigVersion[]>((resolve) => {
      resolveHistory = resolve
    })
    history
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...version, id: "new" }])
    for (const name of ["b", "a", "b", "a"]) page.selectPrompt(name)
    await Promise.resolve()
    resolveHistory([version])
    await delayed
    expect(page.versions.map((v) => v.id)).toEqual(["new"])
  })
  it("刷新和切换节点先确认，刷新失败保留草稿，回滚不可覆盖待发布的修改", async () => {
    const { page, read } = await panel()
    const rollback = vi.spyOn(api, "rollbackPromptConfig")
    page.promptDraft.system = "未保存"
    await page.rollbackPrompt(version)
    expect(rollback).not.toHaveBeenCalled()
    page.selectPrompt("b")
    expect(page.pending?.kind).toBe("select")
    expect(page.selectedPromptName).toBe("a")
    page.pending = null
    await page.requestRefresh()
    expect(page.pending).toEqual({ kind: "refresh" })
    expect(read).toHaveBeenCalledTimes(1)
    read.mockRejectedValueOnce(new Error("重读失败"))
    await page.confirmAction()
    expect(page.errorMessage).toContain("重读失败")
    expect(page.promptDraft.system).toBe("未保存")
    page.selectPrompt("b")
    await page.confirmAction()
    expect(page.promptDraft.system).toBe("乙")
  })
  it("只读和令牌缺失时不得写入，历史只能用于当前节点", async () => {
    const { page } = await panel()
    const write = vi.spyOn(api, "updatePromptConfig")
    const rollback = vi.spyOn(api, "rollbackPromptConfig")
    const model = vi.spyOn(api, "updateSmartModel")
    page.configResponse.write_enabled = false
    await Promise.all([page.savePrompt(), page.saveModel(), page.rollbackPrompt(version)])
    page.configResponse.write_enabled = true
    page.configResponse.write_token_required = true
    await Promise.all([page.savePrompt(), page.saveModel(), page.rollbackPrompt(version)])
    page.configResponse.write_token_required = false
    page.selectPrompt("b")
    await Promise.resolve()
    await page.rollbackPrompt(version)
    expect(write).not.toHaveBeenCalled()
    expect(rollback).not.toHaveBeenCalled()
    expect(model).not.toHaveBeenCalled()
  })
  it("发布期间禁止重复写入、刷新和切换，回读缺少既有修订时停止写入", async () => {
    const { page, read } = await panel()
    page.promptDraft.system = "新版本"
    const write = vi.spyOn(api, "updatePromptConfig").mockResolvedValue(prompt("新版本"))
    read.mockResolvedValueOnce({ ...config("新版本"), prompt_revisions: {} })
    const saving = page.savePrompt()
    page.selectPrompt("b")
    await Promise.all([saving, page.savePrompt(), page.loadAll(true)])
    expect(write).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(2)
    expect(page.selectedPromptName).toBe("a")
    expect(page.revisionMissing).toBe(true)
    expect(page.promptDraft.system).toBe("新版本")
  })
  it("原本没有修订的存储仍可发布和回滚", async () => {
    const { page, read } = await panel()
    page.configResponse.prompt_revisions = {}
    const write = vi.spyOn(api, "updatePromptConfig").mockResolvedValue(prompt("新"))
    const rollback = vi.spyOn(api, "rollbackPromptConfig").mockResolvedValue(prompt("原"))
    read
      .mockResolvedValueOnce({ ...config("新"), prompt_revisions: {} })
      .mockResolvedValueOnce({ ...config("原"), prompt_revisions: {} })
    page.promptDraft.system = "新"
    await page.savePrompt()
    await page.rollbackPrompt(version)
    expect(write).toHaveBeenCalledWith("a", prompt("新"), "", undefined)
    expect(rollback).toHaveBeenCalledWith("a", version.id, "", undefined)
    expect(page.revisionMissing).toBe(false)
    expect(page.promptDraft.system).toBe("原")
  })
  it("初始化成功后无法读取配置时明确提示已完成写入", async () => {
    const { page, read } = await panel()
    vi.spyOn(api, "initializeManagementConfiguration").mockResolvedValue({
      missing_resources: [],
      created_resources: ["agent-runtime"],
    })
    read.mockRejectedValueOnce(new Error("配置暂时不可用"))
    await page.initializeMissing()
    expect(page.message).toContain("已初始化")
    expect(page.message).toContain("刷新")
    expect(page.errorMessage).toBe("")
  })
})

function agentSnapshot(): AgentRuntimeSnapshot {
  return {
    storage: "nacos",
    api_key_configured: true,
    version_id: "v1",
    revision: "r1",
    document: {
      schema_version: 1,
      model: {
        name: "isolated",
        baseUrl: "https://gateway.test/v1",
        apiKeyEnv: "AGENT_MODEL_API_KEY",
        authHeader: "Authorization",
        authPrefix: "Bearer",
        userMessageSuffix: "",
        extraBody: {},
        contextWindow: 256,
        maxTokens: 64,
      },
      modelRetry: { enabled: false, maxRetries: 1, baseDelayMs: 20 },
      modelStreamIdleTimeoutMs: 300,
      modelFirstResponseTimeoutMs: 300,
      answerStreaming: true,
      topicQueryEnabled: false,
      compaction: { enabled: false, reserveTokens: 32, keepRecentTokens: 32 },
    },
  }
}

type AgentPanel = {
  load(): Promise<void>
  save(): Promise<void>
  test(): Promise<void>
  requestRefresh(): Promise<void>
  deactivate(): void
  apiKey: string
  error: string
  message: string
  dirty: boolean
  keyStatus: string
  snapshot: AgentRuntimeSnapshot
  sampling: SamplingDraft
  confirmRefresh: boolean
}

it("问数模型刷新期间不可重复保存，读取失败保留旧快照并清理过期成功信息", async () => {
  const previous = agentSnapshot()
  const read = vi.spyOn(api, "getAgentRuntime").mockResolvedValue(previous)
  const write = vi
    .spyOn(api, "updateAgentRuntime")
    .mockResolvedValue({ ...previous, revision: "r2" })
  const agent = await setup<AgentPanel>(AgentRuntimePanel as Component, {
    canWrite: true,
    adminToken: "",
  })
  await agent.load()
  await agent.save()
  expect(agent.message).toContain("保存")
  read.mockRejectedValueOnce(new Error("读取失败"))
  await Promise.all([agent.load(), agent.save()])
  expect(write).toHaveBeenCalledTimes(1)
  expect(agent.message).toBe("")
  expect(agent.error).toContain("读取失败")
  expect(agent.snapshot.revision).toBe("r2")
  agent.snapshot.document.model.name = "未保存"
  await agent.requestRefresh()
  expect(agent.confirmRefresh).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  expect(agent.snapshot.document.model.name).toBe("未保存")
})

describe("问数模型管理", () => {
  async function loadAgent(snapshot = agentSnapshot(), canWrite = true) {
    vi.spyOn(api, "getAgentRuntime").mockResolvedValue(snapshot)
    const agent = await setup<AgentPanel>(AgentRuntimePanel as Component, {
      canWrite,
      adminToken: "",
    })
    await agent.load()
    return agent
  }

  it("从 Nacos 反显思考模式，测试与保存使用同一份草稿，成功后采用新的版本和清空密钥输入", async () => {
    const current = agentSnapshot()
    current.document.model.extraBody = { thinking: { type: "disabled" }, seed: 99 }
    const agent = await loadAgent(current)
    expect(agent.keyStatus).toBe("已配置")
    expect(agent.sampling.mode).toBe("disabled")
    expect(agent.dirty).toBe(false)
    expect(agent.apiKey).toBe("")
    const test = vi
      .spyOn(api, "testAgentRuntime")
      .mockResolvedValue({ ok: true, duration_ms: 5, summary: "OK" })
    const write = vi
      .spyOn(api, "updateAgentRuntime")
      .mockImplementation((document) => Promise.resolve({ ...current, document, revision: "next" }))
    agent.sampling.mode = "enabled"
    agent.sampling.temperature = 0.2
    agent.apiKey = "isolated-input"
    expect(agent.dirty).toBe(true)
    await Promise.all([agent.test(), agent.save()])
    expect(write).not.toHaveBeenCalled()
    expect(agent.message).toContain("草稿尚未保存")
    expect(agent.snapshot.revision).toBe("r1")
    expect(agent.apiKey).toBe("isolated-input")
    await agent.save()
    expect(write.mock.calls[0]?.slice(0, 4)).toEqual(test.mock.calls[0]?.slice(0, 4))
    expect(write.mock.calls[0]?.[0].model.extraBody).toEqual({
      thinking: { type: "enabled" },
      temperature: 0.2,
      seed: 99,
    })
    expect(write.mock.calls[0]?.[3]).toBe("isolated-input")
    expect(agent.snapshot.revision).toBe("next")
    expect(agent.message).toContain("Nacos")
    expect(agent.dirty).toBe(false)
    expect(agent.apiKey).toBe("")
  })

  async function withLiveAgent(check: (agent: AgentPanel) => Promise<void>) {
    vi.spyOn(api, "getAgentRuntime").mockResolvedValue(agentSnapshot())
    let report: unknown
    let checked = false
    await setup<AgentPanel>(
      AgentRuntimePanel as Component,
      { canWrite: true, adminToken: "" },
      async (agent) => {
        try {
          await agent.load()
          await check(agent)
          checked = true
        } catch (error) {
          report = error
        }
      },
    )
    if (report instanceof Error) throw report
    expect(checked).toBe(true)
  }
  it("地址变化立即清空旧地址的输入，禁止携带旧密钥测试和发布，切换页签只丢弃新密钥", () =>
    withLiveAgent(async (agent) => {
      const test = vi.spyOn(api, "testAgentRuntime")
      const write = vi.spyOn(api, "updateAgentRuntime")
      agent.apiKey = "isolated-input"
      agent.snapshot.document.model.baseUrl = "https://other.test/v1"
      expect(agent.apiKey).toBe("")
      await agent.test()
      await agent.save()
      expect(test).not.toHaveBeenCalled()
      expect(write).not.toHaveBeenCalled()
      expect(agent.error).toContain("新地址")
      agent.apiKey = "new-input"
      agent.deactivate()
      expect(agent.apiKey).toBe("")
      expect(agent.dirty).toBe(true)
    }))

  it("草稿测试失败不发布、不回显错误携带的密钥，编辑后去掉旧检测状态", () =>
    withLiveAgent(async (agent) => {
      vi.spyOn(api, "testAgentRuntime").mockRejectedValue(new Error("失败 isolated-input"))
      const save = vi.spyOn(api, "updateAgentRuntime")
      agent.apiKey = "isolated-input"
      await agent.test()
      expect(save).not.toHaveBeenCalled()
      expect(agent.error).toContain("操作未完成")
      expect(agent.error).not.toContain("isolated-input")
      agent.apiKey = ""
      expect(agent.error).toBe("")
    }))

  it("超出新限制的历史超时和重试参数可以原样保留，新值须在范围内", async () => {
    const current = agentSnapshot()
    current.document.modelFirstResponseTimeoutMs = 700000
    current.document.modelStreamIdleTimeoutMs = 800000
    current.document.modelRetry = { enabled: true, maxRetries: 9, baseDelayMs: 70000 }
    const agent = await loadAgent(current)
    const test = vi
      .spyOn(api, "testAgentRuntime")
      .mockResolvedValue({ ok: true, duration_ms: 5, summary: "OK" })
    agent.snapshot.document.model.name = "alternative"
    await agent.test()
    expect(test).toHaveBeenCalledTimes(1)
    const doc = agent.snapshot.document
    doc.modelRetry.maxRetries = 7
    await agent.test()
    expect(agent.error).toContain("重试次数")
    doc.modelRetry.maxRetries = 2
    doc.modelRetry.baseDelayMs = 65000
    await agent.test()
    expect(agent.error).toContain("重试间隔")
    doc.modelRetry.baseDelayMs = 60000
    doc.modelFirstResponseTimeoutMs = 630000
    await agent.test()
    expect(agent.error).toContain("首响应")
    doc.modelFirstResponseTimeoutMs = 600000
    doc.modelStreamIdleTimeoutMs = 690000
    await agent.test()
    expect(agent.error).toContain("流式空闲")
    expect(test).toHaveBeenCalledTimes(1)
    doc.modelStreamIdleTimeoutMs = 30000
    await agent.test()
    expect(test).toHaveBeenCalledTimes(2)
  })

  it("只读状态拒绝保存和测试，过期测试返回不能污染草稿", async () => {
    const test = vi
      .spyOn(api, "testAgentRuntime")
      .mockResolvedValue({ ok: true, duration_ms: 5, summary: "OK" })
    const save = vi.spyOn(api, "updateAgentRuntime")
    const readonly = await loadAgent(agentSnapshot(), false)
    await Promise.all([readonly.test(), readonly.save()])
    expect(test).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    const agent = await loadAgent()
    const pending = agent.test()
    agent.deactivate()
    await pending
    expect(test.mock.calls[0]?.[4]?.aborted).toBe(true)
    expect(agent.message).toBe("")
  })

  it("管理读取显式申请状态，空白密钥不发送，只有测试或保存草稿才发送新密钥", async () => {
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(Response.json(agentSnapshot())))
    const { document, revision } = await api.getAgentRuntime()
    await api.updateAgentRuntime(document, revision, "", " ")
    await api.testAgentRuntime(document, revision, "isolated", "input")
    expect(request.mock.calls[0]?.[0]).toMatch(/agent-runtime\?management=true$/)
    expect(request.mock.calls[1]?.[1]?.method).toBe("PUT")
    expect(request.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ document, revision }))
    expect(request.mock.calls[2]?.[0]).toMatch(/agent-runtime\/test$/)
    expect(request.mock.calls[2]?.[1]).toMatchObject({
      method: "POST",
      headers: { "X-Model-Admin-Token": "isolated" },
      redirect: "error",
      body: JSON.stringify({ document, revision, api_key: "input" }),
    })
  })
})
