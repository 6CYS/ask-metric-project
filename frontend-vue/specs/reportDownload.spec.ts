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
  it.each([false, true])("历史回放走完整聊天面板，工具成功后最终回答失败=%s", async (failed) => {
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
        { role: "tool", tool: "analysis_answer", details, is_error: false, timestamp: 3 },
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
    expect(html.match(/下载 PDF/g) ?? []).toHaveLength(failed ? 0 : 1)
  })
  it("正式专题报告只在完成后提供一次下载，普通与部分回答保持原呈现", async () => {
    const summary = "## 存款结构\n\n本期重心为活期存款。"
    expect((await show(summary, "report", { withRows: true })).match(/下载 PDF/g)).toHaveLength(1)
    expect(await show(summary, "report", { partial: true })).not.toContain("下载 PDF")
    expect(await show(summary, "report", { pending: true })).not.toContain("下载 PDF")
    expect(await show(summary, "report", { ready: false })).not.toContain("下载 PDF")
    expect(await show(summary, "answer")).not.toContain("下载 PDF")
    expect(await show(summary)).not.toContain("下载 PDF")
  })
  it("已签发的完整报告不依赖模板标题，旧报告按正文结构兼容", async () => {
    expect(await show("# 年度回顾\n\n经营概况。", "operating_report")).toContain("下载 PDF")
    expect(await show(legacy)).toContain("下载 PDF")
    expect((await show(legacy, undefined, { withRows: true })).match(/下载 PDF/g)).toHaveLength(1)
  })
  it("普通查数、未交付和部分结果不显示下载", async () => {
    expect(await show("已查询经营分析报告的指标。")).not.toContain("下载 PDF")
    expect(await show("# 经营分析报告\n\n## 存款")).not.toContain("下载 PDF")
    expect(await show(legacy, "answer")).not.toContain("下载 PDF")
    expect(await show(legacy, "operating_report", { partial: true })).not.toContain("下载 PDF")
    expect(await show(legacy, "operating_report", { pending: true })).not.toContain("下载 PDF")
    expect(await show(legacy, "operating_report", { ready: false })).not.toContain("下载 PDF")
    expect(await show(legacy, undefined, { repaired: true })).not.toContain("下载 PDF")
  })
})
