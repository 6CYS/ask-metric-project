import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"

import ChatResultContent from "../src/components/chat/ChatResultContent.vue"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"
import { resolveResultVisualization } from "../src/lib/resultVisualization"
import type { ChatResponse } from "../src/types/api"

// 隔离展示决策，不作为业务数据或真实问数验收。
const rows = ["甲行", "乙行", "丙行"].map((org_name, index) => ({
  org_name, metric_name: "存款余额", stat_date: "2026-08-27", metric_value: String(100000000 * (index + 1)), unit: "元",
}))

function response(tableRows: Record<string, unknown>[] = rows, type = "metric_ranking"): ChatResponse {
  return {
    message_id: "chart-message", answer: "机构余额如下。", intent: type,
    result: { type, table: { columns: ["org_name", "metric_name", "stat_date", "metric_value"], rows: tableRows } },
    metric_definition: null, clarification: null, debug: null,
  }
}

describe("按真实结果选择图表", () => {
  it.each([
    ["metric_query", "top"], ["metric_query", "bottom"], ["metric_ranking", "top"], ["metric_ranking", "bottom"],
  ])("%s 只按已签发的 %s 名次绘制榜单，参照机构保留在原表", (type, position) => {
    const ranked = [
      { ...rows[0]!, rank: 2, rank_position: position },
      rows[1]!,
      { ...rows[2]!, rank: 1, rank_position: position },
    ]
    const input = response(ranked, type)
    const decision = resolveResultVisualization(input)
    expect(decision.allowedViews).toContain("horizontal_bar")
    expect(decision.points.map(point => point.label)).toEqual(["丙行", "甲行"])
    expect(input.result?.table?.rows).toEqual(ranked)

    const one = response([rows[0]!, rows[1]!, ranked[2]!], type)
    expect(resolveResultVisualization(one).allowedViews).toEqual(["table"])
    const mixed = response([
      { ...rows[0]!, rank: 2, rank_position: "top" }, rows[1]!,
      { ...rows[2]!, rank: 1, rank_position: "bottom" },
    ], type)
    expect(resolveResultVisualization(mixed).points).toHaveLength(3)
  })
  it("机构排名和三个时间点分别默认柱图、折线图", () => {
    expect(resolveResultVisualization(response()).defaultView).toBe("horizontal_bar")
    const trend = rows.map((row, index) => ({ ...row, org_name: "甲行", stat_date: `2026-0${index + 6}-27` }))
    expect(resolveResultVisualization(response(trend, "metric_trend")).defaultView).toBe("line")
    expect(resolveResultVisualization(response(trend, "business_report")).defaultView).toBe("line")
  })

  it.each(["同比环比如何呢", "请画柱状图"])("不同口径的单机构明细只提供表格：%s", async (question) => {
    const mixed = ["各项存款余额当日数", "各项存款余额较上月", "各项存款余额较同期"].map((metric_name, index) => ({
      ...rows[index]!, org_name: "甲行", metric_name, value_role: "分析时点",
    }))
    const input = response(mixed, "metric_query")
    expect(resolveResultVisualization(input).allowedViews).toEqual(["table"])
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input, question }))
    expect(html).not.toContain('aria-label="结果展示方式"')
    expect(html).not.toContain('role="img"')
    expect(html).toContain("数据明细")
  })

  it("单值与两个数字不自动画图，两家机构可手动切换柱图", () => {
    expect(resolveResultVisualization(response(rows.slice(0, 1))).defaultView).toBe("table")
    const decision = resolveResultVisualization(response(rows.slice(0, 2)))
    expect(decision.defaultView).toBe("table")
    expect(decision.allowedViews).toContain("horizontal_bar")
  })

  it("旧回执的默认图不受原问中的“表格”字样影响", async () => {
    const html = await renderToString(createSSRApp(ChatResultContent as Component, {
      response: response(), question: "不要表格，只要柱状图",
    }))
    expect(html).toContain('role="img"')
  })

  it("报告行使用原始数值字段，不从带单位的文案猜数值", () => {
    const reportRows = rows.map((row, index) => ({ ...row, metric_value: `${index + 1}.00亿元`, raw_value: row.metric_value }))
    expect(resolveResultVisualization(response(reportRows, "business_report")).points.map(point => point.value)).toEqual([1, 2, 3])
    expect(resolveResultVisualization(response(reportRows, "business_report")).unit).toBe("亿元")
    expect(resolveResultVisualization(response(reportRows.map(({ raw_value: _raw, ...row }) => row), "business_report")).defaultView).toBe("table")
  })

  it.each([
    ["混合单位", rows.map((row, index) => ({ ...row, unit: index ? "元" : "万元" }))],
    ["未知单位", rows.map(row => ({ ...row, unit: "" }))],
    ["不同统计日期", rows.map((row, index) => ({ ...row, stat_date: index ? "2026-08-27" : "2026-07-27" }))],
    ["不同指标", rows.map((row, index) => ({ ...row, metric_name: index ? "存款余额" : "贷款余额" }))],
    ["缺少统计日期", rows.map((row, index) => ({ ...row, stat_date: index ? row.stat_date : "" }))],
    ["缺少指标名称", rows.map((row, index) => ({ ...row, metric_name: index ? row.metric_name : "" }))],
    ["重复机构", rows.map(row => ({ ...row, org_name: "甲行" }))],
    ["部分缺数", rows.map((row, index) => ({ ...row, metric_value: index ? row.metric_value : "" }))],
  ])("%s不生成误导性机构排名图", (_reason, invalidRows) => {
    expect(resolveResultVisualization(response(invalidRows)).defaultView).toBe("table")
  })

  it("原始金额按同一单位缩放，表格数值不变", () => {
    const input = response()
    const decision = resolveResultVisualization(input)
    expect(decision.unit).toBe("亿元")
    expect(decision.points.map(point => point.value)).toEqual([1, 2, 3])
    expect(input.result?.table?.rows[0]?.metric_value).toBe("100000000")
  })

  it.each(["%", "比例"])("未明确编码的%s原值不作为图表百分数", (unit) => {
    const percentageRows = rows.map(row => ({ ...row, unit, metric_value: "0.025" }))
    const decision = resolveResultVisualization(response(percentageRows))
    expect(decision.defaultView).toBe("table")
    expect(decision.allowedViews).toEqual(["table"])
    expect(decision.points).toEqual([])
  })
})

describe("图表默认交付", () => {
  it("排名明细显示签发的后序方向，常规名次沿用数字", async () => {
    const input = response()
    input.result = { type: "metric_query", table: { columns: ["rank"], rows: [
      { rank: 1, rank_position: "bottom" }, { rank: 2, rank_position: "top" }, { rank: 3 },
    ] } }
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html).toContain(">后序第1位<")
    expect(html).toContain(">2<")
    expect(html).toContain(">3<")
  })

  it("跨页同名机构在明细中显示各自编码，唯一机构和重复观测保留原名", async () => {
    const data = [
      { org_name: "同名行", org_code: "o1" }, { org_name: "唯一行", org_code: "o3" },
      ...Array.from({ length: 8 }, () => ({ org_name: "唯一行", org_code: "o3" })),
      { org_name: "同名行", org_code: "o2" },
    ]
    const input = response()
    input.result = { type: "metric_period_compare", table: { columns: ["org_name"], rows: data } }
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html).toContain("同名行（o1）")
    expect(html).toContain("唯一行")
    expect(html).not.toContain("唯一行（o3）")
    expect(data[0]?.org_name).toBe("同名行")
  })

  it("普通排名结果直接呈现图表，原始表格仍可展开", async () => {
    const html = await renderToString(createSSRApp(ChatResultContent, { response: response() }))
    expect(html).toContain("role=\"img\"")
    expect(html).toContain("查看 3 条数据明细")
    expect(html).not.toContain("<table")
  })

  it("分析正文的明细收起时也呈现图表", async () => {
    const input = response()
    input.analysis_report = { summary: "机构比较如下。", sections: [], scope: "2026-08-27", source_notices: [], limitations: [], gaps: [], partial: false, body_mode: "narrative" }
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html).toContain("role=\"img\"")
    expect(html).toContain("查看 3 条数据明细")
  })

  it("已交付的区间筛选名单按回执默认保留表格，仍可手动切换机构比较图", async () => {
    const input = response(rows, "metric_query")
    input.analysis_report = businessReportPresentation({
      kind: "business_report", status: "succeeded",
      report: {
        summary: "| 机构 | 存款余额 |\n|---|---|\n|甲行|1亿元|\n|乙行|2亿元|\n|丙行|3亿元|",
        plans: [], sections: [],
        presentation: { version: 1, scope: "2026-08-27", source_notices: [], limitations: [],
          body_mode: "narrative", default_result_view: "table" },
      },
    })
    const question = "哪些机构的存款余额在1亿到3亿元之间？"
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input, question }))
    expect(html).not.toContain('role="img"')
    expect(html).toContain("横向柱状图")
    expect(html).toContain("查看 3 条数据明细")
    expect(html.match(/<table\b/g)).toHaveLength(1)
    const explicit = await renderToString(createSSRApp(ChatResultContent, {
      response: input, question: question + "用柱状图展示。",
    }))
    expect(explicit).not.toContain('role="img"')
    expect(explicit).toContain("横向柱状图")
  })

  it("报告明确不配图时不从明细自动补图", async () => {
    const input = response()
    input.analysis_report = businessReportPresentation({
      kind: "business_report", status: "succeeded",
      report: {
        summary: "机构排名如下。", plans: [], sections: [], charts: [],
        presentation: { version: 1, scope: "2026-08-27", source_notices: [], limitations: [] },
      },
    })
    const html = await renderToString(createSSRApp(ChatResultContent as Component, {
      response: input, question: "柱状图免了",
    }))
    expect(html).not.toContain('role="img"')
    expect(html).toContain("<table")
    expect(html).toContain("横向柱状图")
  })

  it("已经交付结构饼图时不再自动追加柱图", async () => {
    const input = response()
    input.analysis_report = {
      summary: "结构如下。", sections: [], scope: "2026-08-27", source_notices: [], limitations: [], gaps: [], partial: false, body_mode: "narrative",
      default_result_view: "table",
      charts: [{ type: "pie", title: "结构", unit: "元", date: "2026-08-27", source_refs: ["a", "b"], points: [{ name: "甲", value: "6", share: "60%", display: "6元" }, { name: "乙", value: "4", share: "40%", display: "4元" }] }],
    }
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html.match(/role="img"/g)).toHaveLength(1)
  })
})
