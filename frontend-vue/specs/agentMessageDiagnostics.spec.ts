import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import AgentMessageDiagnostics from "../src/components/chat/AgentMessageDiagnostics.vue"
import { toolCallLabel, toolCallSummary, type ToolCallStep } from "../src/lib/toolCallSummary"
import { projectToolReceipt, type ToolCallDisplay } from "../src/lib/chatToolProgress"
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
  it.each([true, false])("合并连续集合分析并折叠长名单，实时和历史一致（回答中 %s）", async pending => {
    const names = Array.from({ length: 55 }, (_, i) => `样本机构${i + 1}`)
    const tools: ToolCallStep[] = [{ tool: "analysis_read", status: "done", summary: toolCallSummary({
      kind: "analysis_evidence", status: "succeeded", org_names: names, actual_dates: ["2026-07-31"],
    }) }]
    for (let i = 0; i < 15; i++) {
      tools.push({ id: String(i), tool: "analysis_cohort", status: "done", elapsedMs: 100,
        summary: toolCallSummary({ kind: i > 12 ? "cohort_reuse" : "cohort_result", status: "succeeded" }) })
    }
    const html = await render(tools, { pending })
    expect(html.match(/分析机构集合/g)).toHaveLength(1)
    expect(html).toContain("15 次")
    expect(html).toContain("其中复用 2 次")
    expect(html).toContain("累计耗时 1.5 秒")
    expect(html).toContain("55 家")
    expect(html).toContain("查看名单")
    expect(html).not.toContain("样本机构")
    expect(html).toContain("2026-07-31")
    expect(tools[0]?.summary?.conditions?.[0]?.organizations).toEqual(names)
    expect(tools).toHaveLength(16)
  })

  it("仅汇总不挂载名单，按编号去重，隐藏的失败不拆行也不计入成功次数", async () => {
    const data = { kind: "analysis_evidence", status: "succeeded",
      org_codes: ["a", "b", "c", "a"], org_names: ["同名机构", "同名机构", "甲、乙", "同名机构"] }
    expect(toolCallSummary(data)?.conditions?.[0]?.organizations).toEqual(["同名机构", "同名机构", "甲、乙"])
    const one = { tool: "analysis_cohort", status: "done", elapsedMs: 12 }
    const html = await render([{ tool: "analysis_read", status: "done", summary: toolCallSummary(data, false, true) },
      one, { tool: "analysis_cohort", status: "error" }, one])
    expect(html).not.toMatch(/查看名单|同名机构/)
    expect(html).toContain("3 家机构")
    expect(html.match(/分析机构集合/g)).toHaveLength(1)
    expect(html).toContain("2 次")
    expect(html).toContain("累计耗时 24 毫秒")
  })

  it("旧步骤按实际展示名合并，未记录用时不虚构累计耗时", async () => {
    const html = await render([{ tool: "old_a", status: "done", elapsedMs: 1 },
      { tool: "old_a", status: "done" }, { tool: "old_b", status: "done" }])
    expect(html.match(/执行查询步骤/g)).toHaveLength(1)
    expect(html).toContain("3 次")
    expect(html).not.toContain("累计耗时")
  })

  it.each([true, false])("同名回读跨工具、跨步骤归并，复用与取数保持独立（回答中 %s）", async pending => {
    let calls: ToolCallDisplay[] = []
    const receipts = [
      { tool: "analysis_read", details: { kind: "analysis_evidence", result_reused: true, row_count: 40 } },
      { tool: "metric_query", details: { kind: "analysis_evidence", row_count: 10 } },
      { tool: "metric_query", details: { kind: "inquiry_query_reuse" } },
      { tool: "metric_availability", details: { kind: "data_availability" } },
      { tool: "data_availability", details: { kind: "data_availability" } },
    ]
    for (const [i, receipt] of receipts.entries()) {
      const id = String(i)
      if (pending) calls.push({ id, tool: receipt.tool, status: "running" })
      const event = { ...receipt, tool_call_id: id, elapsed_ms: 10, isError: false,
        details: { ...receipt.details, status: "succeeded" } }
      calls = projectToolReceipt(calls, event, () => id)!.toolCalls
      expect(projectToolReceipt(calls, event, () => id)).toBeUndefined()
    }
    const html = await render(calls, {pending})
    expect(html.match(/读取已有查询结果/g)).toHaveLength(1)
    expect(html.match(/查看数据可用范围/g)).toHaveLength(1)
    expect(html.match(/2 次/g)).toHaveLength(2)
    expect(html).toContain("已取得 10 条数据")
    expect(html).toContain("查看明细")
    expect(calls).toHaveLength(5)
  })

  it("一次工具多批结果共计一次，默认收起各批查询条件", async () => {
    const results = ["机构甲", "机构乙"].map(org_name => ({
      kind: "analysis_evidence", status: "succeeded", org_name, row_count: 1,
    }))
    const receipt = projectToolReceipt([], {
      tool: "metric_query", details: { kind: "semantic_results", status: "succeeded", results },
      elapsed_ms: 100, isError: false,
    }, () => "batch")
    const calls = receipt!.toolCalls
    const html = await render(calls)
    expect(html.match(/查询指标数据/g)).toHaveLength(1)
    expect(html).toContain("1 次")
    expect(html).toContain("2 批")
    expect(html).toContain("100 毫秒")
    expect(html).not.toMatch(/机构甲|机构乙/)
    expect(calls.map(call => call.summary?.conditions?.[0]?.value)).toEqual(["机构甲", "机构乙"])
  })

  it.each([true, false])("执行过程合并两张柱状图，保留原始回执（回答中 %s）", async pending => {
    const calls = [["a", "b"], ["c", "d"]].flatMap((refs, index) => {
      const receipt = { tool: "analysis_chart", tool_call_id: String(index), isError: false,
        details: { kind: "inquiry_chart", status: "succeeded", selection: { type: "bar", evidence_refs: refs }, source_refs: refs } }
      return projectToolReceipt([], receipt, () => "chart")?.toolCalls ?? []
    })
    const html = await render(calls, { pending })
    expect(html.match(/准备分析图表/g)).toHaveLength(1)
    expect(html).toContain("· 2 张柱状图")
    expect(html).not.toContain("已准备图表展示")
    expect(calls).toHaveLength(2)
  })

  it.each(["respond_without_business_action", "result"])(
    "正式送达的未完成说明在实时和历史步骤均不显示成功（%s）",
    async (tool) => {
      const details = {
        kind: "runtime_delivery",
        version: 1,
        operation_id: "turn",
        status: "delivered",
        outcome: "incomplete",
        public_answer: "本次未能完成回答，请稍后重试。",
      }
      const receipt = { tool, tool_call_id: "reply", details, isError: false }
      const live = projectToolReceipt(
        [{ id: "reply", tool, status: "running" }],
        receipt,
        () => "new",
      )
      const restored = projectToolReceipt([], receipt, () => "history")
      for (const step of [live, restored]) {
        expect(step?.toolCalls[0]?.status).toBe("error")
        const html = await render(step?.toolCalls ?? [])
        expect(html).toContain("本次回答未完成")
        expect(html).toContain("lucide-circle-alert")
        expect(html).not.toMatch(/已整理正式回执|lucide-check/)
      }
    },
  )

  it.each([
    [{ kind: "runtime_delivery", status: "delivered", outcome: "result" }, "已整理正式回执"],
    [{ kind: "runtime_delivery", status: "delivered", outcome: "explanation" }, "已整理正式回执"],
    [{ kind: "runtime_delivery", status: "delivered" }, "已整理正式回执"],
    [{ kind: "conversation_reply", status: "answered" }, "已生成说明或澄清问题"],
    [
      { kind: "conversation_reply", status: "answered", reply_type: "organization_scope" },
      "已说明可查询的机构范围",
    ],
    [
      { kind: "conversation_reply", status: "answered", reply_type: "metric_overview" },
      "已介绍可查询的指标",
    ],
  ] as const)("按已交付的说明类型显示成功步骤（%j）", async (details, note) => {
    const step = projectToolReceipt([], { tool: "result", details, isError: false }, () => "reply")
    const html = await render(step?.toolCalls ?? [])
    expect(html).toContain(note)
    expect(html).toContain("lucide-check")
    expect(html).not.toContain("本次回答未完成")
  })

  it("业务用户汇总回执只保留核实过的机构家数时，查询范围仍可读", async () => {
    const step = projectToolReceipt([], {
      details: { kind: "analysis_evidence", status: "succeeded", inquiry_summary_only: true, org_count: 2 },
      tool: "result", isError: false,
    }, () => "count")
    expect(await render(step?.toolCalls ?? [])).toContain("2 家机构")
  })

  it("补查才收到仅汇总时收起前序名单，后续查询沿用到本轮结束，拒绝状态仍展示", async () => {
    const details = { kind: "analysis_evidence", status: "succeeded", org_names: ["甲机构"] }
    const first = projectToolReceipt([], { details, tool: "metric_query", isError: false }, () => "first")
    const second = projectToolReceipt(first?.toolCalls ?? [], {
      details: { ...details, inquiry_summary_only: true }, tool: "analysis_read", isError: false,
    }, () => "read")
    const next = projectToolReceipt(second?.toolCalls ?? [], {
      details: { ...details, org_names: ["乙机构"] }, tool: "metric_query", isError: false,
    }, () => "next")
    const denied = projectToolReceipt(next?.toolCalls ?? [], {
      details: { kind: "inquiry_query_error", code: "PERMISSION_DENIED" }, tool: "metric_query", isError: true,
    }, () => "denied")
    expect(await render(first?.toolCalls ?? [])).toContain("甲机构")
    const html = await render(denied?.toolCalls ?? [])
    expect(html).not.toMatch(/甲机构|乙机构/)
    expect(html).toContain("当前账号无权查询这项数据")
  })

  it.each([true, false])("数据范围说明默认折叠，保留查询条件和按条去重的计数（回答中 %s）", async pending => {
    const gaps = ["对公存款缺少月份\n未补零", "个人存款缺少月份", "各项存款缺少月份"]
    const details = { kind: "business_report", status: "succeeded", partial_analysis: true,
      metric_names: ["存款余额"], gaps: [...gaps, " ", gaps[0]] }
    const receipt = { details, tool: "analysis_answer", tool_call_id: "answer", isError: false }
    const step = projectToolReceipt(pending ? [{ id: "answer", tool: receipt.tool, status: "running" }] : [],
      receipt, () => "restored")
    const html = await render(step?.toolCalls ?? [], { pending })
    expect(html).toContain("存款余额")
    expect(html).toContain("已生成部分结果说明")
    expect(html).toContain("数据范围与说明（3项）")
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toMatch(/缺少月份|未补零/)
    expect(step?.toolCalls[0]?.summary?.scopeNotes).toEqual(gaps)
  })

  it("无有效说明时不显示折叠入口，后续仅汇总也不会保留之前的具名说明", async () => {
    const details = { kind: "business_report", status: "succeeded", partial_analysis: true }
    const receipt = { tool: "analysis_answer", isError: false }
    const empty = projectToolReceipt([], { ...receipt, details: { ...details, gaps: ["", " "] } }, () => "empty")
    expect(await render(empty?.toolCalls ?? [])).not.toContain("数据范围与说明")
    const first = projectToolReceipt([], { ...receipt, details: { ...details, gaps: ["甲机构缺报"] } }, () => "first")
    expect(first?.toolCalls[0]?.summary?.scopeNotes).toEqual(["甲机构缺报"])
    const next = projectToolReceipt(first?.toolCalls ?? [], { ...receipt, details: {
      kind: "analysis_evidence", status: "succeeded", inquiry_summary_only: true,
    } }, () => "next")
    expect(next?.toolCalls[0]?.summary?.scopeNotes).toBeUndefined()
    expect(await render(next?.toolCalls ?? [])).not.toContain("数据范围与说明")
  })

  it("仅汇总时实时和历史步骤均不列机构，下一轮恢复普通查询与缺报名单", async () => {
    const query = { kind: "analysis_evidence", status: "succeeded", org_codes: ["A", "B"],
      org_names: ["甲机构", "乙机构"], metric_names: ["指标甲"], actual_dates: ["2026-08-31"] }
    const report = { kind: "business_report", status: "succeeded", partial_analysis: true,
      gaps: ["乙机构当日无可用数值"], data_availability: { sources: [{ queries: [
        { missing_scope_truncated: false, missing: [
          { org_code: "B", metric_code: "M" }, { org_code: "B", metric_code: "N" },
        ] },
      ] }] } }
    for (const only of [true, false]) {
      const step = projectToolReceipt([], {
        details: { ...query, ...(only ? { inquiry_summary_only: true } : {}) },
        tool: "metric_query", isError: false,
      }, () => "query")
      const progress = await render(step?.toolCalls ?? [], { pending: true })
      const final = projectToolReceipt(step?.toolCalls ?? [], {
        details: report, tool: "analysis_answer", isError: false,
      }, () => "report")
      const html = await render(final?.toolCalls ?? [])
      expect(html).toContain("指标甲")
      expect(html).toContain("2026-08-31")
      expect(html).toContain("已生成部分结果说明")
      expect(html).toContain("数据范围与说明（1项）")
      expect(html).not.toContain("乙机构当日无可用数值")
      expect(step?.details[0]).toMatchObject(query)
      expect(final?.details[0]).toEqual(report)
      if (only) {
        expect(progress).not.toMatch(/甲机构|乙机构/)
        expect(html).not.toMatch(/甲机构|乙机构/)
        expect(html).toContain("2 家")
        expect(final?.toolCalls.find(call => call.id === "report")?.summary?.scopeNotes)
          .toEqual(["1 家机构存在缺数，仅展示汇总。"])
        const partial = projectToolReceipt(step?.toolCalls ?? [], {
          details: { ...report, data_availability: { sources: [{ queries: [
            { missing_scope_truncated: true, missing: [{ org_code: "B" }] },
          ] }] } }, tool: "analysis_answer", isError: false,
        }, () => "partial")
        const partialHtml = await render(partial?.toolCalls ?? [])
        expect(partialHtml).toContain("数据范围与说明")
        expect(partialHtml).not.toMatch(/甲机构|乙机构|1 家机构/)
        expect(partial?.toolCalls.find(call => call.id === "partial")?.summary?.scopeNotes)
          .toEqual(["部分结果未完整提供，仅展示汇总。"])
      } else {
        expect(progress).toContain("甲机构、乙机构")
        expect(final?.toolCalls.find(call => call.id === "report")?.summary?.scopeNotes).toEqual(report.gaps)
      }
    }
  })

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

  it("同轮目录查找跨内部重试计数，保留已有命中", async () => {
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
    expect(html).not.toContain("暂未找到符合问题的指标")
    expect(html).toContain("3 次")
    expect(html).toContain("累计耗时 30 毫秒")
    expect(html).not.toContain("指标查找未完成")
    expect(html.match(/<li class="relative py-1">/g)).toHaveLength(1)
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
        label: toolCallLabel("metric_query", details),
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
