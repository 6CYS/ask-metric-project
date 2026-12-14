import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import AgentMessageDiagnostics from "../src/components/chat/AgentMessageDiagnostics.vue"
import { toolCallSummary, type ToolCallStep } from "../src/lib/toolCallSummary"
import type { RoundExecutionSnapshot } from "../src/types/roundExecution"

function render(tools: ToolCallStep[], props: Record<string, unknown> = {}) {
  return renderToString(
    createSSRApp(AgentMessageDiagnostics as Component, {
      question: "查询指标",
      taskIds: [],
      pending: false,
      tools,
      ...props,
    }),
  )
}

const execution: RoundExecutionSnapshot = {
  schema_version: 1,
  request_id: "request",
  operation_id: "operation",
  started_at: 1000,
  ended_at: 23000,
  observed_at: 23000,
  total_ms: 22000,
  model_ms: 19000,
  model_calls: 2,
  capture_complete: true,
  model_phase: null,
  slow_phase: null,
  timeouts: [],
}

describe("执行过程展示", () => {
  it("执行中默认展开已结束的步骤，标题只显示当前动作", async () => {
    const html = await render(
      [
        { tool: "metric_search", status: "done" },
        { tool: "metric_query", status: "running" },
      ],
      { pending: true },
    )
    expect(html).toContain('aria-label="执行过程" aria-expanded="true"')
    expect(html).toContain("正在查询指标数据")
    expect(html).not.toContain("个步骤")
    expect(html).toContain("<ol")
    expect(html).toContain("查找相关指标")
  })

  it("历史记录默认展开，展示同轮服务端终态耗时，旧观测与未结束请求不补算", async () => {
    const tools = [
      { tool: "metric_search", status: "done" },
      { tool: "metric_query", status: "done" },
    ]
    const html = await render(tools, { execution })
    expect(html).toContain('aria-label="执行过程" aria-expanded="true"')
    expect(html).not.toContain("个步骤")
    expect(html).toContain("查找相关指标")
    expect(html).toContain("查询指标数据")
    expect(html).toContain("本轮总耗时 22 秒 · 其中模型耗时 19 秒")
    for (const props of [
      { runTimings: { total_ms: 22000 } },
      { execution, pending: true },
      { execution: { ...execution, ended_at: null } },
      { execution: { ...execution, ended_at: 500 } },
    ]) {
      expect(await render(tools, props)).not.toContain('aria-label="本轮耗时"')
    }
    const noModel = await render(tools, {
      execution: { ...execution, total_ms: null, model_ms: 0, model_calls: 0 },
    })
    expect(noModel).toContain("其中模型耗时 0 秒")
    expect(noModel).not.toContain("本轮总耗时")
  })

  it("只归并相邻目录步骤，内部重试隔开归并", async () => {
    const search = (id: string, candidateCount: number) => ({
      id,
      tool: "metric_search",
      status: "done",
      elapsedMs: 10,
      summary: toolCallSummary({
        kind: "analysis_catalog",
        status: "succeeded",
        search_summary: {
          candidate_count: candidateCount,
          has_more: false,
          reused: false,
          exhausted: false,
        },
      }),
    })
    const tools = [
      search("first", 2),
      search("second", 0),
      {
        id: "error",
        tool: "metric_search",
        status: "error",
        summary: { note: "指标查找未完成", failed: true },
      },
      search("last", 0),
    ]
    const html = await render(tools)
    expect(html).toContain("找到可能相关的指标")
    expect(html).toContain("暂未找到符合问题的指标")
    expect(html).toContain("累计耗时 20 毫秒")
    expect(html).not.toContain("指标查找未完成")
    expect(html.match(/<li class="relative py-1">/g)).toHaveLength(2)
    expect(tools).toHaveLength(4)
  })

  it("不展开内部失败和参数修正，按正式状态保留权限拒绝", async () => {
    const tools = [
      {
        id: "binding",
        tool: "metric_query",
        status: "error",
        summary: toolCallSummary(
          {
            kind: "inquiry_query_error",
            status: "error",
            code: "ANALYSIS_BINDING_INVALID",
          },
          true,
        ),
      },
      { id: "unknown", tool: "metric_query", status: "error" },
      {
        id: "denied",
        tool: "metric_query",
        status: "error",
        summary: toolCallSummary({
          kind: "analysis_evidence",
          tasks: [{ error_code: "ORG_SCOPE_FORBIDDEN", message: "内部异常" }],
        }),
      },
    ]
    const html = await render(tools)
    expect(html).toContain("当前账号无权查询这项数据")
    expect(html).not.toContain("指标选择需调整")
    expect(html).not.toContain("内部异常")
    expect(html).not.toContain("执行失败")
    expect(html.match(/<li class="relative py-1">/g)).toHaveLength(1)
    expect(tools[0]?.summary?.failed).toBe(true)
  })

  it.each([true, false])(
    "仅用真实取数说明后续进展，不用复用或失败冒充取数（执行中 %s）",
    async (pending) => {
      const evidence = { kind: "analysis_evidence", status: "succeeded", row_count: 60 }
      const query = (details: object, status = "done") => ({
        tool: "metric_query",
        status,
        summary: toolCallSummary(details, status === "error"),
      })
      const before = [
        query({ ...evidence, result_reused: true }),
        query({ kind: "inquiry_query_error", status: "error" }, "error"),
      ]
      const html = await render([...before, query(evidence)], { pending })
      expect(html).toContain("已读取 60 条已有数据")
      expect(html).toContain("已取得 60 条数据")
      expect(html).not.toContain("这一步没有返回结果")
      for (const after of [
        [],
        [query({ ...evidence, row_count: 0 })],
        [query({ ...evidence, result_reused: true })],
        [query(evidence, "running")],
        [query(evidence, "error")],
      ]) {
        expect(await render([...before, ...after], { pending })).not.toContain("已取得 60 条数据")
      }
    },
  )
})

describe("共享模型等待提示", () => {
  it("首次渲染先显示普通模型等待，工具执行保留真实动作", async () => {
    const props = { pending: true, modelWait: "first_response" }
    const html = await render([], props)
    expect(html).toContain("正在处理问题…")
    expect(html).not.toContain("仍在处理，耗时较长")
    expect(html).not.toContain("正在排队")
    expect(html).not.toContain("本轮总耗时")
    const querying = await render([{ tool: "metric_query", status: "running" }], props)
    expect(querying).toContain("正在查询指标数据")
    expect(querying).not.toContain("仍在处理，耗时较长")
  })

  it("模型重试展示实际阶段及已有超时事实，恢复和终态使用服务端快照", async () => {
    const timeout = {
      id: "timeout",
      code: "MODEL_FIRST_RESPONSE_TIMEOUT",
      occurred_at: 4000,
      recovery: "retrying",
    }
    const tools = [{ tool: "metric_query", status: "done" }]
    const html = await render(tools, {
      pending: true,
      execution: { ...execution, ended_at: null, model_phase: "retry_wait", timeouts: [timeout] },
    })
    expect(html).toContain("本次响应超时，即将重试…")
    expect(html).toContain("模型响应超时，即将重试")
    expect(html).not.toContain("重试后已恢复")
    const retrying = await render(tools, {
      pending: true,
      execution: { ...execution, ended_at: null, model_phase: "waiting", timeouts: [timeout] },
    })
    expect(retrying).toContain("本次响应超时，正在重试…")
    expect(retrying).toContain("模型响应超时，正在重试")
    const recovered = await render(tools, {
      execution: { ...execution, timeouts: [{ ...timeout, recovery: "recovered" }] },
    })
    expect(recovered).toContain("模型响应超时，重试后已恢复")
    expect(recovered).not.toContain("本次响应超时，正在重试…")
    const activity = await render(tools, {
      pending: true,
      activities: [{ id: "model-retry:step", label: "重试模型服务", status: "running" }],
    })
    expect(activity).toContain("正在重试…")
    expect(activity).not.toContain("仍在处理，耗时较长")
  })

  it("超时后因其他原因再次重试，时间线只保留历史超时事实", async () => {
    const html = await render([], {
      pending: true,
      execution: {
        ...execution,
        ended_at: null,
        model_phase: "retry_wait",
        retry_reason: "other",
        timeouts: [
          {
            id: "first",
            code: "MODEL_FIRST_RESPONSE_TIMEOUT",
            occurred_at: 4000,
            recovery: "retrying",
          },
        ],
      },
    })
    expect(html).toContain("正在重试…")
    expect(html).toContain("模型响应超时")
    expect(html).not.toContain("超时，即将重试")
  })
})
