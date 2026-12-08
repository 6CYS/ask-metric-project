import { describe, expect, it, vi } from "vitest"
import type { AnalysisReportView, BusinessReportChart } from "../src/types/api"
import { buildBusinessReportPdfDefinition, reportPdfFilename } from "../src/lib/businessReportPdf"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"

const base: AnalysisReportView = {
  scope: "测试范围",
  summary: "",
  sections: [],
  gaps: [],
  limitations: [],
  source_notices: [],
  partial: false,
}
const chart: BusinessReportChart = {
  type: "bar",
  title: "指标比较",
  dates: ["2026-08-27"],
  unit: "万元",
  points: [],
  source_refs: ["a", "b"],
  placement: { after_paragraph: 2 },
}
const png = "data:image/png;base64,test"

describe("经营报告 PDF 排版", () => {
  it.each([
    ["## 结构\n\n材料。", "存款专题分析", "存款专题分析"],
    ["## 存款专题分析\n\n材料。", "存款专题分析", "存款专题分析"],
    ["存款专题分析\n\n材料。", "存款专题分析", "存款专题分析"],
    ["# **授信结构分析**\n\n材料。", "授信结构专题", "授信结构分析"],
    ["仅正文。", undefined, "分析报告"],
  ])("专题标题来自正文 H1 或已签发标题，首页只出现一次", async (summary, document_title, expected) => {
    const report = businessReportPresentation({
      kind: "business_report", status: "succeeded",
      report: { summary, plans: [], sections: [],
        presentation: { version: 1, scope: "测试银行 · 2026年", source_notices: [], limitations: [],
          document_kind: "report", document_title } },
    })!
    const doc = await buildBusinessReportPdfDefinition(report, "", () => Promise.resolve(png))
    expect(doc.info?.title).toBe(expected)
    expect(JSON.stringify(doc.content).split(expected)).toHaveLength(2)
    expect(reportPdfFilename(report.scope, expected)).toBe(`测试银行 ${expected}.pdf`)
  })

  it("旧经营报告缺少一级标题时保留原机构与经营报告名称", async () => {
    const doc = await buildBusinessReportPdfDefinition(
      { ...base, scope: "测试银行 · 2026年", document_kind: "operating_report", summary: "正文。" },
      "", () => Promise.resolve(png),
    )
    expect(doc.info?.title).toBe("测试银行 经营分析报告")
  })

  it("附注跳过正文已列出的同文限制和完整句，保留局部相同或范围不同的来源", async () => {
    const doc = await buildBusinessReportPdfDefinition({
      ...base,
      summary: "# 专题报告\n\n- **统计频率**未审核。\n- 上游批次需核实。",
      sections: [{ title: "明细", text: "本期数据可查。三月明细尚缺。" }],
      gaps: ["三月明细尚缺。", "明细尚缺。"],
      limitations: ["统计频率未审核。", "上游批次需核实。", "部分支行统计频率未审核。"],
      source_notices: ["数据来自正式查询库。上游批次需核实。"],
    }, "", () => Promise.resolve(png))
    expect(doc.content).toEqual(expect.arrayContaining([
      { style: "notes", ul: ["明细尚缺。"] },
      { style: "notes", ul: ["部分支行统计频率未审核。", "数据来自正式查询库。上游批次需核实。"] },
    ]))
  })

  it("文件名保留专题标题，处理重复机构、非法符号与系统保留名", () => {
    expect(reportPdfFilename("测试银行 · 2026年", "测试银行存款/贷款:专题")).toBe("测试银行存款 贷款 专题.pdf")
    expect(reportPdfFilename("", "CON")).toBe("_CON.pdf")
  })
  it("保留正式标题、统计范围、锚点图、完整表格与章节顺序", async () => {
    const render = vi.fn(() => Promise.resolve(png))
    const doc = await buildBusinessReportPdfDefinition(
      {
        ...base,
        summary:
          "# 经营分析报告\n\n数据摘要。\n\n| 指标 | 金额 |\n| --- | ---: |\n| 余额 | -2.50万元 |",
        sections: [{ title: "后续判断", text: "继续观察。" }],
        charts: [chart, chart],
        gaps: ["部分数据待确认"],
        limitations: ["统计口径限制"],
        source_notices: ["数据来自正式目录"],
      },
      "经营分析报告",
      render,
    )
    const body = JSON.stringify(doc.content)
    let previous = -1
    for (const value of [
      "经营分析报告",
      "测试范围",
      "数据摘要。",
      "指标比较",
      "2026-08-27",
      png,
      "指标",
      "-2.50万元",
      "后续判断",
      "继续观察。",
      "部分数据待确认",
      "统计口径限制",
      "数据来自正式目录",
    ]) {
      const pos = body.indexOf(value, previous + 1)
      expect(pos, value).toBeGreaterThan(previous)
      previous = pos
    }
    expect(body.match(/经营分析报告/g)).toHaveLength(1)
    expect(body).toContain('"headerRows":1')
    expect(render).toHaveBeenCalledTimes(1)
  })

  it("保留嵌套列表、链接显示名和图片替代文字，不从 Markdown 加载外部资源", async () => {
    const doc = await buildBusinessReportPdfDefinition(
      {
        ...base,
        summary:
          "7. [查询依据](https://example.com/data)\n   - ![来源说明](https://example.com/chart.png)\n\n> 口径文字",
      },
      "报告",
      () => Promise.resolve(png),
    )
    const body = JSON.stringify(doc.content)
    for (const value of ["查询依据", "来源说明", "口径文字", '"start":7', '"ul"'])
      expect(body).toContain(value)
    expect(body).not.toContain("example.com")
    expect(body).not.toContain("image")
  })

  it.each([3, 10, 20])("%i 家机构的每笔金额都与同组机构、指标和日期对应", async (count) => {
    const institutions = Array.from(
      { length: count },
      (_, index) => `样例机构${String(index + 1).padStart(2, "0")}`,
    )
    const amounts = institutions.map((_, index) => `-12,345,${100 + index}.9876万元`)
    const markdown = [
      ["指标", "统计日期", ...institutions],
      Array<string>(count + 2).fill("---"),
      ["净利润金额较同期", "2026-08-27", ...amounts],
    ]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n")
    const doc = await buildBusinessReportPdfDefinition(
      { ...base, summary: markdown },
      "机构比较",
      () => Promise.resolve(png),
    )
    const body = JSON.stringify(doc.content)
    const expectedTables = Math.ceil(count / 3)
    expect(body.match(/"text":"净利润金额较同期"/g)).toHaveLength(expectedTables)
    expect(body.match(/"text":"2026-08-27"/g)).toHaveLength(expectedTables)
    const groups = body.split('"headerRows":1').slice(1)
    expect(groups).toHaveLength(expectedTables)
    for (const [index, institution] of institutions.entries()) {
      const group = groups[Math.floor(index / 3)]
      expect(group).toContain(institution)
      expect(group).toContain(amounts[index])
      expect(body.split(institution)).toHaveLength(2)
      expect(body.split(amounts[index]!)).toHaveLength(2)
    }
  })

  it("正式图生成失败时返回失败，以便重试完整导出", async () => {
    const error = new Error("图表生成失败")
    await expect(
      buildBusinessReportPdfDefinition({ ...base, summary: "报告", charts: [chart] }, "报告", () =>
        Promise.reject(error),
      ),
    ).rejects.toBe(error)
  })
})
