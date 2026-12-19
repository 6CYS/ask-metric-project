import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"

import ChatResultContent from "../src/components/chat/ChatResultContent.vue"
import type { ChatResponse } from "../src/types/api"

// 仅验证展示切换契约，不作为真实业务数据或浏览器节点复用验收。
const response: ChatResponse = {
  message_id: "answer-continuity",
  intent: "business_report",
  answer: "正式核验正文。",
  result: { type: "metric_query", table: { columns: ["metric_value"], rows: [{ metric_value: "12.3400" }] } },
  metric_definition: null,
  clarification: null,
  debug: null,
  analysis_report: {
    summary: "正式核验正文。", sections: [], scope: "样例范围 · 2026-08-27",
    source_notices: [], limitations: [], gaps: [], partial: false, body_mode: "narrative",
  },
}

function render(props: Record<string, unknown>) {
  return renderToString(createSSRApp(ChatResultContent as Component, props))
}

describe("预览与正式正文的连续展示", () => {
  it("等待中只显示本轮预览，已收到的正式附件不提前重复正文", async () => {
    const html = await render({ response, pending: true, provisionalText: "已到达的**第一段**。" })
    expect(html).toContain("已到达的<strong>第一段</strong>。")
    expect(html).toContain("data-provisional-answer")
    expect(html).not.toContain("正式核验正文")
    expect(html).not.toContain("样例范围")
    expect(html).not.toContain("数据明细")
    expect(html).not.toContain("复制回答")
  })

  it("尚无结果时显示实际预览，不补造查询结果", async () => {
    const html = await render({ pending: true, provisionalText: "正在输出的正文。" })
    expect(html).toContain("正在输出的正文。")
    expect(html).not.toContain("查询完成")
    expect(html).not.toContain("数据明细")
  })

  it("无结构化结果的停止或错误仍显示原始说明", async () => {
    const html = await render({ fallbackText: "本次查询未完成，请稍后重试。" })
    expect(html).toContain("本次查询未完成，请稍后重试。")
    expect(html).not.toContain("data-provisional-answer")
    expect(html).not.toContain("复制回答")
  })

  it("正式自然报告只展示一次正文，并保留范围和数据操作", async () => {
    const html = await render({ response })
    expect(html.match(/正式核验正文。/g)).toHaveLength(1)
    expect(html).toContain("样例范围 · 2026-08-27")
    expect(html).toContain("查看 1 条数据明细")
    expect(html).toContain("复制回答")
    expect(html).not.toContain("data-provisional-answer")
  })

  it("正式报告已有缺数说明时，空表不再追加更换查询范围的建议", async () => {
    const summary = "指定日期缺少余额，请向财务部门补充同日数据。"
    const html = await render({
      response: {
        ...response,
        answer: summary,
        analysis_report: { ...response.analysis_report, summary, partial: true },
        result: { type: "metric_query", table: { columns: ["metric_value"], rows: [] } },
      },
    })
    expect(html).toContain(summary)
    expect(html).toContain("样例范围")
    expect(html).toContain("复制回答")
    expect(html).not.toContain("当前条件下暂未查询到数据")
    expect(html).not.toContain("扩大时间范围")
  })

  it("普通查询空表保留缺数说明及可选时间口径指引", async () => {
    const empty = {
      ...response,
      analysis_report: undefined,
      intent: "metric_query",
      answer: "",
      result: { type: "metric_query", table: { columns: ["metric_value"], rows: [] } },
    }
    expect(await render({ response: empty })).toContain("当前条件下暂未查询到数据")
    const timeVariants = [{ label: "上期", start: "2026-07-31", end: "2026-07-31" }]
    expect(await render({ response: { ...empty, time_variants: timeVariants } })).toContain("切换下方备选口径")
  })

  it("旧结构化报告保留摘要标题和独立分析区块", async () => {
    const html = await render({ response: { ...response, analysis_report: {
      ...response.analysis_report, body_mode: undefined,
      sections: [{ title: "已核验分析", text: "分析区块正文。" }],
    } } })
    expect(html).toContain("主要结论")
    expect(html).toContain("已核验分析")
    expect(html).toContain("分析区块正文。")
    expect(html).toContain("数据明细")
  })

  it("部分期间有值时，表格说明保留该值及未核实状态", async () => {
    const html = await render({ response: { ...response, analysis_report: undefined, result: {
      type: "metric_query", table: { columns: ["current_value", "status"],
        rows: [{ current_value: "120", status: "unconfirmed" }] },
    } } })
    expect(html).toContain("120")
    expect(html).toContain("期间数据未能完整核实")
  })
})
