import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import { describe, expect, it } from "vitest"
import ChatResultContent from "../src/components/chat/ChatResultContent.vue"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"
import type { MetricAskDetails } from "../src/lib/agentApi"
import type { ChatResponse } from "../src/types/api"

const child = {
  metric_code: "PERSONAL",
  metric_name: "个人存款余额",
  change_display: "+31044.12万元",
  change_raw: "310441188.6200027500",
}
const lineage = {
  org_name: "邳州农商行",
  date: "2026-08-27",
  comparison: "较上月",
  parent: {
    metric_code: "TOTAL",
    metric_name: "各项存款余额",
    change_display: "−55191.33万元",
    change_raw: "-551913318.9000015000",
    balance_display: "4386123.26万元",
  },
  children: [child],
}

const summary = "各项存款余额较上月减少55,191.33万元。"

function readReport(data: unknown, profile = "diagnostic") {
  const receipt = JSON.parse(
    JSON.stringify({
      kind: "business_report",
      status: "succeeded",
      report: {
        summary,
        sections: [],
        plans: [],
        lineage: data,
        presentation: {
          version: 1,
          profile,
          changes: [{ start: summary.indexOf("55,"), text: "55,191.33万元", direction: "down" }],
          scope: "邳州农商行",
          source_notices: [],
          limitations: [],
          body_mode: "narrative",
        },
      },
    }),
  ) as MetricAskDetails
  return businessReportPresentation(receipt)
}

describe("问数回答中的指标下钻", () => {
  it("历史回执保留金额原值精度，小图直接展示服务端变化金额", async () => {
    const report = readReport(lineage)
    expect(report?.lineage).toEqual(lineage)
    const response = {
      message_id: "m1",
      intent: "metric_query",
      answer: report?.summary,
      analysis_report: report,
    } as ChatResponse
    const html = await renderToString(createSSRApp(ChatResultContent as Component, { response }))
    expect(html.replace(/<[^>]+>/gu, "")).toContain(summary)
    expect(html).toContain("report-change--down")
    expect(html).toContain("指标下钻")
    expect(html).toContain("环比变动 · 1 个分项")
    expect(html).toContain("−55,191.33 万元")
    expect(html).toContain("+31,044.12 万元")
    expect(html).not.toContain("占本期净减少额")
  })
  it("分项较多时先展示四项，单位缺失时沿用后端原有展示", async () => {
    const children = Array.from({ length: 6 }, (_, i) => ({
      ...child,
      metric_code: String(i),
      metric_name: "分项" + String(i + 1),
      change_display: i === 1 ? "+9007199254740993.125（原值）" : "+0.125",
      change_raw: "0.1250000",
    }))
    const report = readReport({ ...lineage, children })
    const response = {
      message_id: "many",
      intent: "metric_query",
      answer: report?.summary,
      analysis_report: report,
    } as ChatResponse
    const html = await renderToString(createSSRApp(ChatResultContent as Component, { response }))
    expect(html).toContain("分项4")
    expect(html).not.toContain("分项5")
    expect(html).toContain("展开其余 2 项")
    expect(html).toContain(">+0.125</strong>")
    expect(html).toContain("+9,007,199,254,740,993.125（原值）")
  })
  it("缺失、无子项或原值不是字符串时保留原正文，普通问数不出现图", () => {
    for (const [data, profile] of [
      [undefined, "diagnostic"],
      [{ ...lineage, children: [] }, "diagnostic"],
      [{ ...lineage, children: [{ ...child, change_raw: 0 }] }, "diagnostic"],
      [lineage, "brief"],
    ] as const) {
      const report = readReport(data, profile)
      expect(report?.summary).toBe(summary)
      expect(report?.lineage).toBeUndefined()
    }
  })
  it.each([
    ["较同期", "同比变动", "100", "占本期净增量"],
    ["较年初", "较年初变动", "-100", "占本期净减少额"],
    ["较上季", "较上季变动", "-100", "占本期净减少额"],
  ])("用本图的%s口径标明两个已查分项及其贡献", async (comparison, label, total, shareLabel) => {
    const growing = total === "100"
    const children = [
      {
        ...child,
        change_display: growing ? "−56.25 元" : "+56.25 元",
        change_raw: growing ? "-56.250000" : "56.250000",
        contribution_pct: "-56.25",
      },
      {
        ...child,
        metric_code: "CORP",
        metric_name: "对公存款余额",
        change_raw: growing ? "156.25" : "-156.25",
        change_display: growing ? "+156.25 元" : "−156.25 元",
        contribution_pct: "156.25",
      },
    ]
    const report = readReport({
      ...lineage,
      parent: { ...lineage.parent, change_raw: total, change_display: growing ? "+100 元" : "−100 元" },
      comparison,
      children,
    })
    expect(report?.lineage?.children).toEqual(children)
    const response = {
      message_id: "signed",
      intent: "metric_query",
      answer: report?.summary,
      analysis_report: report,
    } as ChatResponse
    const html = await renderToString(createSSRApp(ChatResultContent as Component, { response }))
    expect(html).toContain(`${label} · 2 个分项`)
    expect(html).toContain(`${shareLabel} -56.25%`)
    expect(html).toContain(`${shareLabel} 156.25%`)
    expect(html).not.toContain("56.250000")
  })
})
