import { describe, expect, it } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import ChatResultContent from "../src/components/chat/ChatResultContent.vue"
import BackendNextChatPanel from "../src/components/chat/BackendNextChatPanel.vue"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"
import type { AgentSessionDetail, MetricAskDetails } from "../src/lib/agentApi"
import type { ChatResponse } from "../src/types/api"

const legacy = "# 经营分析报告\n\n## 经营摘要\n\n经营规模较上年同期增长。"

type ReportOptions = { ready?: boolean; partial?: boolean; pending?: boolean; repaired?: boolean; withRows?: boolean }

async function show(summary: string, kind?: "answer" | "operating_report" | "report", options: ReportOptions = {}) {
  const details: MetricAskDetails = {
    kind: "business_report", status: "succeeded", partial_analysis: options.partial, narrative_repaired: options.repaired,
    report: {
      summary, sections: [], plans: [],
      presentation: {
        version: 1, body_mode: "narrative", scope: "测试银行 · 2026-07-31", source_notices: [], limitations: [],
        ...(kind ? { document_kind: kind } : {}),
      },
    },
  }
  const response: ChatResponse = {
    message_id: "report", intent: "metric_query", answer: summary,
    result: options.withRows ? { type: "metric_query", table: { columns: ["org_name"], rows: [{ org_name: "测试银行" }] } } : null,
    analysis_report: businessReportPresentation(details), metric_definition: null, clarification: null, debug: null,
  }
  return renderToString(createSSRApp(ChatResultContent as Component, {
    response, pending: options.pending, reportExportEnabled: options.ready ?? true,
  }))
}

describe("报告下载入口", () => {
  it.each([true, false])("历史查询的汇总偏好只控制本条回答的附加展示，汇总=%s", async summaryOnly => {
    const text = "授权范围内合计有一家报数。"
    const session: AgentSessionDetail = {
      session_id: "summary", created_at: 1, running: false, messages: [
        { role: "user", text: "核对报数家数", timestamp: 1 },
        { role: "assistant", text: "", tools: ["metric_query"], timestamp: 2 },
        { role: "tool", tool: "metric_query", is_error: false, timestamp: 3, details: {
          kind: "analysis_evidence", status: "succeeded", inquiry_summary_only: summaryOnly, tasks: [{ task_id: "summary-query" }],
        } },
        { role: "assistant", text: "", tools: ["analysis_answer"], timestamp: 4 },
        { role: "tool", tool: "analysis_answer", is_error: false, timestamp: 5, details: {
          kind: "business_report", status: "succeeded", public_answer: text, columns: ["org_name"],
          row_count: 1, rows: [{ org_name: "甲机构" }], report: { summary: text, sections: [], plans: [],
            presentation: { version: 1, body_mode: "narrative", scope: "甲机构 · 2026-07-31",
              source_notices: [], limitations: [] } },
        } },
        { role: "assistant", text, timestamp: 6 },
      ],
    }
    const app = createSSRApp(BackendNextChatPanel as Component)
    app.mixin({ created(this: ComponentPublicInstance) {
      if (this.$parent !== null) return
      const state = Reflect.get(this.$, "setupState") as {
        conversations: unknown[]
        conversationFromDetail(detail: AgentSessionDetail): { messages: unknown[] }
      }
      state.conversations = [{ id: session.session_id, title: "报数", loaded: true, persisted: true,
        questionStates: [], ...state.conversationFromDetail(session) }]
    } })
    const html = await renderToString(app)
    expect(html).toContain(text)
    expect(html.includes("甲机构")).toBe(!summaryOnly)
    expect(html.includes("条数据明细")).toBe(!summaryOnly)
    expect(html.includes("查看执行 SQL")).toBe(!summaryOnly)
    expect(html.match(/导出查询结果/g) ?? []).toHaveLength(summaryOnly ? 0 : 1)
  })
  it("导出读取这条回答的所有行，保留同名机构编码、列对齐和空值", async () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      org_name: "分行", org_code: String(i + 1), metric_name: "余额", metric_value: i === 23 ? null : i,
    }))
    const app = createSSRApp(ChatResultContent as Component, {
      response: { result: { type: "metric_query", table: { columns: Object.keys(rows[0]!), rows } } },
    })
    app.mixin({ created(this: ComponentPublicInstance) {
      if (this.$parent !== null) return
      const state = Reflect.get(this.$, "setupState") as {
        resultPage: number
        readDetailTable(): { rows: string[][]; columnAlignments: string[] }
      }
      const first = state.readDetailTable()
      state.resultPage = 3
      expect(state.readDetailTable()).toEqual(first)
      expect(first.rows).toHaveLength(25)
      expect(first.rows[24]).toEqual(["分行（24）", "余额", "-", "-"])
      expect(first.columnAlignments).toEqual(["left", "left", "left", "right"])
    } })
    await renderToString(app)
  })
  it.each([false, true])("只有执行 SQL 没有明细时随 SQL 展示导出，最终回答失败=%s", async (failed) => {
    const summary = "# 存款专题\n\n存款结构说明。"
    const details: MetricAskDetails = {
      kind: "business_report", status: "succeeded", public_answer: summary,
      report: { summary, plans: [], sections: [], presentation: {
        version: 1, scope: "测试范围", source_notices: [], limitations: [], document_kind: "report",
      } },
    }
    const session: AgentSessionDetail = {
      session_id: "download", created_at: 1, running: false, messages: [
        { role: "user", text: "生成存款专题", timestamp: 1 },
        { role: "assistant", text: "", tools: ["analysis_answer"], timestamp: 2 },
        { role: "tool", tool: "analysis_answer", details: { ...details, tasks: [{ task_id: "query" }] }, is_error: false, timestamp: 3 },
        { role: "assistant", text: failed ? "" : summary, error: failed ? "运行中断" : undefined, timestamp: 4 },
      ],
    }
    const component = BackendNextChatPanel as Component
    const app = createSSRApp(component)
    app.mixin({
      created(this: ComponentPublicInstance) {
        if (this.$parent !== null) return
        const state = Reflect.get(this.$, "setupState") as {
          conversations: unknown[]
          conversationFromDetail(detail: AgentSessionDetail): { messages: unknown[] }
        }
        state.conversations = [{
          id: session.session_id, title: "专题会话", loaded: true, persisted: true, questionStates: [],
          ...state.conversationFromDetail(session),
        }]
      },
    })
    const html = await renderToString(app)
    expect(html).toContain("存款结构说明。")
    expect(html).not.toContain("数据明细")
    expect(html).toContain("查看执行 SQL")
    expect(html.match(/导出查询结果/g) ?? []).toHaveLength(failed ? 0 : 1)
  })
  it.each(["answer", "report", "operating_report", undefined] as const)("没有 SQL 时导出入口跟随可见明细，%s", async kind => {
    const summary = "## 存款结构\n\n本期重心为活期存款。"
    for (const partial of [false, true]) {
      expect(await show(summary, kind, { partial })).not.toContain("导出查询结果")
      const html = await show(summary, kind, { partial, withRows: true })
      expect(html).toContain("查看 1 条数据明细")
      expect(html.match(/导出查询结果/g)).toHaveLength(1)
    }
    expect(await show(summary, kind, { withRows: true, pending: true })).not.toContain("导出查询结果")
    expect(await show(summary, kind, { withRows: true, ready: false })).not.toContain("导出查询结果")
  })
  it("机构范围等纯文字回答和无查询操作的历史报告不单列导出", async () => {
    const text = await renderToString(createSSRApp(ChatResultContent as Component, {
      fallbackText: "当前账号可查询 **2** 家机构的数据。", reportExportEnabled: true,
    }))
    expect(text).toContain("当前账号可查询")
    expect(text).not.toContain("导出查询结果")
    expect(await show(legacy)).not.toContain("导出查询结果")
  })
})
