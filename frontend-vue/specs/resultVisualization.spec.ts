import { describe, expect, it } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"

import ChatResultChart from "../src/components/chat/ChatResultChart.vue"
import ResultContent from "../src/components/chat/ChatResultContent.vue"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"
import { resolveResultVisualization } from "../src/lib/resultVisualization"
import type { ChatResponse } from "../src/types/api"

// 与其他 SSR 测试相同，由 vue-tsc 核对 SFC，挂载时传入 Vue 组件。
const ChatResultContent = ResultContent as Component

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

// 走实际的图表决策和 Vue 提示框，只有悬停事件由测试提供。
async function chartTooltips(input: ChatResponse) {
  const decision = resolveResultVisualization(input)
  expect(decision.allowedViews).toContain("horizontal_bar")
  const app = createSSRApp(ChatResultChart as Component, { decision, view: "horizontal_bar" })
  type ChartState = { chartOption: { tooltip: { formatter(items: unknown): string } } }
  let state: ChartState | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (!this.$parent) state = Reflect.get(this.$, "setupState") as ChartState
    },
  })
  await renderToString(app)
  if (!state) throw new Error("图表组件未初始化")
  const { formatter } = state.chartOption.tooltip
  return decision.points.map(({ value }, dataIndex) => formatter([{ dataIndex, value }]))
}

describe("旧查询图表的数值核验", () => {
  it("排序和缩放后仍能逐个核对相邻分位，展示文案不替代原值", async () => {
    const input = response([
      { ...rows[0], rank: 2, rank_position: "top", metric_value: "80000000000000.01" },
      { ...rows[1], rank: 1, rank_position: "top", metric_value: "约80万亿", raw_value: "80000000000000.02" },
    ])
    const [first, second] = await chartTooltips(input)
    expect(first).toContain("乙行")
    expect(first).toContain("800,000.00 亿元")
    expect(first).toContain("80000000000000.02 元")
    expect(second).toContain("80000000000000.01 元")
    expect(second).not.toContain("80000000000000.02")
  })

  it("旧版左右机构共用一行时各自核对本侧原值和原单位", async () => {
    const [left, right] = await chartTooltips(response([{
      left_org: "甲行", left_value: "12345.0000000000001",
      right_org: "乙行", right_value: "12345.0000000000002", unit: "万元",
    }], "entity_compare"))
    expect(left).toContain("12345.0000000000001 万元")
    expect(right).toContain("12345.0000000000002 万元")
    expect(right).not.toContain("12345.0000000000001")
  })

  it("同单位只显示正确的原金额，普通金额保持千分位和两位小数", async () => {
    const [large, normal] = await chartTooltips(response([
      { ...rows[0], unit: "亿元", metric_value: "80000000000000.01" },
      { ...rows[1], unit: "亿元", metric_value: "1234.5000" },
    ]))
    expect(large).toContain("80,000,000,000,000.01 亿元")
    expect(large).not.toContain("000.02")
    expect(normal).toContain("1,234.50 亿元")
    expect(normal).not.toContain("完整原值")
  })

  it("无缩放时保留异常数量小数，已签发的展示不附加原值或重复单位", async () => {
    const [quantity, signed] = await chartTooltips(response([
      { ...rows[0], unit: "名", metric_value: "2.0000000000000001" },
      { ...rows[1], unit: "名", metric_value: "3.0000000000000001",
        value_presentation: { display: "第3名", value: "3", unit: "名" } },
    ]))
    expect(quantity).toContain("2.0000000000000001 名")
    expect(quantity).not.toContain("2 名")
    expect(signed).toContain("第3名")
    expect(signed).not.toContain("第3名 名")
    expect(signed).not.toContain("3.0000000000000001")
  })
})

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
  it("旧直查按可比结果默认展示排名或趋势图", () => {
    expect(resolveResultVisualization(response()).allowedViews).toContain("horizontal_bar")
    const trend = rows.map((row, index) => ({ ...row, org_name: "甲行", org_code: "A", metric_code: "M", stat_date: `2026-0${index + 6}-27` }))
    expect(resolveResultVisualization(response(trend, "metric_trend")).allowedViews).toContain("line")
    expect(resolveResultVisualization(response(trend, "business_report")).allowedViews).toContain("line")
    expect(resolveResultVisualization(response()).defaultView).toBe("horizontal_bar")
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

  it("单值不画图，两个可比机构可手动展示", () => {
    const single = resolveResultVisualization(response(rows.slice(0, 1)))
    expect(single.allowedViews).toEqual(["table"])
    expect(single.defaultView).toBe("table")
    const pair = resolveResultVisualization(response(rows.slice(0, 2)))
    expect(pair.defaultView).toBe("table")
    expect(pair.allowedViews).toContain("horizontal_bar")
  })

  it("报告行使用原始数值字段，不从带单位的文案猜数值", () => {
    const reportRows = rows.map((row, index) => ({ ...row, metric_value: `${index + 1}.00亿元`, raw_value: row.metric_value }))
    expect(resolveResultVisualization(response(reportRows, "metric_query")).points.map(point => point.value)).toEqual([1, 2, 3])
    expect(resolveResultVisualization(response(reportRows, "metric_query")).unit).toBe("亿元")
    expect(resolveResultVisualization(response(rows.map((row, i) => ({ ...row, metric_value: reportRows[i]?.metric_value })), "business_report")).allowedViews).toEqual(["table"])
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
    expect(resolveResultVisualization(response(invalidRows)).allowedViews).toEqual(["table"])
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

  it.each(["", "只看表格，柱状图免了", "不要表格，只要柱状图", "只要折线图不要柱状图", "不良贷款用柱状图展示"])(
    "旧直查默认图不受原问文字影响，保留手动选择和明细 %s", async question => {
      const input = response()
      const decision = resolveResultVisualization(input)
      expect(decision.defaultView).toBe("horizontal_bar")
      expect(decision.allowedViews).toEqual(["horizontal_bar", "table"])
      const html = await renderToString(createSSRApp(ChatResultContent, { response: input, question }))
      expect(html).toContain('role="img"')
      expect(html).toContain("横向柱状图")
      expect(html).toContain("查看 3 条数据明细")
    },
  )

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
    const html = await renderToString(createSSRApp(ChatResultContent, {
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

describe("同名项目的图表可比性", () => {
  const trend = rows.map((row, index) => ({
    ...row, org_name: "甲行", org_code: "001", metric_code: "M", stat_date: `2026-0${index + 6}-27`,
  }))
  it.each(["metric_query", "business_report", "metric_trend"])("%s 无机构身份时即使要求画图也不串联同名观测值", async (type) => {
    const legacy = trend.map(({ org_name, metric_name, stat_date, metric_value, unit }) =>
      ({ org_name, metric_name, stat_date, metric_value, unit }))
    const input = response(legacy, type)
    expect(resolveResultVisualization(input).allowedViews).toEqual(["table"])
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html).not.toContain('role="img"')
    expect(html).toContain("数据明细")
  })

  it("旧报告只有能确认单一机构的结构化来源才恢复趋势，不从报告标题或正文判断", () => {
    const input = response(trend.map(({ org_name, metric_name, stat_date, metric_value, unit }) =>
      ({ org_name, metric_name, stat_date, metric_value, unit })), "metric_query")
    for (const [org_codes, run_refs, expected] of [
      [["A"], ["r1"], "line"],
      [["A", "B"], ["r1"], "table"],
      [[], ["r1"], "table"],
      [[""], ["r1"], "table"],
      [["A"], ["r1", "r2"], "table"],
      [["A"], [], "table"],
    ] as const) {
      input.analysis_report = businessReportPresentation({
        kind: "business_report", status: "succeeded", org_codes: [...org_codes], run_refs: [...run_refs],
        report: {
          summary: "甲行历史变化。", plans: [], sections: [],
          presentation: { version: 1, scope: "甲行", source_notices: [], limitations: [] },
        },
      })
      expect(resolveResultVisualization(input).allowedViews.includes("line")).toBe(expected === "line")
    }
  })

  it.each(["metric_trend", "metric_query"])("%s 不能跨编码或口径串起同名趋势", async (type) => {
    expect(resolveResultVisualization(response(trend, type)).allowedViews).toContain("line")
    for (const change of [{ org_code: "002" }, { org_code: "" }, { metric_code: "M2" }, { metric_code: "" }, { value_basis: "当日" }]) {
      const input = response(trend.map((row, index) => index ? row : { ...row, ...change }), type)
      expect(resolveResultVisualization(input).allowedViews).toEqual(["table"])
      const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
      expect(html).not.toContain('role="img"')
    }
  })

  it.each(["ORG_CODE", "`org_code`", " ORG_CODE "])("机构编码列 %s 与明细使用同一归一规则", (key) => {
    const renamed = trend.map(({ org_code, ...row }) => ({ ...row, [key]: org_code }))
    expect(resolveResultVisualization(response(renamed, "metric_query")).allowedViews).toContain("line")
    const different = renamed.map((row, index) => ({ ...row, [key]: String(index) }))
    expect(resolveResultVisualization(response(different, "metric_query")).allowedViews).toEqual(["table"])
  })

  it("指标编码别名、重复编码列不能绕开可比性检查", () => {
    const changed = trend.map(({ metric_code, ...row }, index) => ({ ...row, METRIC_CODE: metric_code + index }))
    const ambiguous = trend.map((row, index) => ({ ...row, ORG_CODE: String(index) }))
    for (const input of [changed, ambiguous]) {
      expect(resolveResultVisualization(response(input, "metric_trend")).allowedViews).toEqual(["table"])
    }
  })

  it("混合新旧机构列时不跨两套身份画图，旧版左右值仍可比较", () => {
    const pair = { left_org: "甲行", left_org_code: "A", left_value: "1",
      right_org: "乙行", right_org_code: "B", right_value: "2", unit: "元" }
    const mixed = rows.map(row => ({ ...row, org_code: "C", ...pair }))
    expect(resolveResultVisualization(response(mixed, "entity_compare")).allowedViews).toEqual(["table"])
    expect(resolveResultVisualization(response([pair], "entity_compare")).allowedViews).toContain("horizontal_bar")
  })

  it("名称与编码数量相同也需逐对核实，不能只检查去重计数", () => {
    const ranked = [
      { ...rows[0], org_code: "A", rank: 1, rank_position: "top" },
      { ...rows[1], org_code: "B", rank: 2, rank_position: "top" },
      { ...rows[0], org_code: "B" },
    ]
    expect(resolveResultVisualization(response(ranked)).allowedViews).toEqual(["table"])
    const legacy = [{ left_org: "甲行", left_org_code: "A", left_value: "1",
      right_org: "乙行", right_org_code: "A", right_value: "2", unit: "元" }]
    expect(resolveResultVisualization(response(legacy, "entity_compare")).allowedViews).toEqual(["table"])
  })

  it("机构比较和排名不能把同一编码的别名当作不同机构", () => {
    for (const type of ["entity_compare", "metric_ranking", "metric_query"]) {
      expect(resolveResultVisualization(response(rows.map(row => ({ ...row, org_code: "001" })), type)).allowedViews).toEqual(["table"])
    }
  })
})

describe("图表偏好与签发结果", () => {
  it.each(["只看表格，柱状图免了", "请用柱状图展示", "余额怎样？"])("签发的空图表不从完整明细自动补画 %s", async question => {
    const input = response()
    input.analysis_report = businessReportPresentation({
      kind: "business_report", status: "succeeded", partial_analysis: true,
      report: {
        plans: [], sections: [], charts: [], summary: "所选图表数据范围不一致，未展示。",
        presentation: {version: 1, scope: "范围", source_notices: [], limitations: []},
      },
    })
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input, question }))
    expect(html).not.toContain('role="img"')
    expect(html).toContain('aria-label="结果展示方式"')
    expect(html).toContain("所选图表数据范围不一致")
    expect(html).toContain("数据明细")
  })

  it("服务端默认表格时不因问题文案自动补图，保留明细手动切换", async () => {
    const input = response()
    input.analysis_report = businessReportPresentation({
      kind: "business_report", status: "succeeded",
      report: {
        plans: [], sections: [], charts: [], summary: "请查看明细。",
        presentation: { version: 1, scope: "", source_notices: [], limitations: [], default_result_view: "table" },
      },
    })
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input, question: "请取消之前选的柱状图" }))
    expect(html).not.toContain('role="img"')
    expect(html).toContain("横向柱状图")
  })
})

describe("空明细的展示", () => {
  it.each(["时间预算已用完，无法完成本次分析。", "已检查 8 家机构，0 家符合条件。"])("不将回执解释成无数据 %s", async (summary) => {
    const input = response([], "metric_query")
    input.analysis_report = {
      summary, scope: "", sections: [], source_notices: [], limitations: [], gaps: [], partial: false,
    }
    const html = await renderToString(createSSRApp(ChatResultContent, { response: input }))
    expect(html).toContain(summary)
    expect(html).not.toContain("暂未查询到数据")
    expect(html).not.toContain("扩大时间范围")
  })
})
