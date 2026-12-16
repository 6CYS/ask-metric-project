import { describe, expect, it } from "vitest"
import { buildAnswerPdfDefinition, reportPdfFilename } from "../src/lib/businessReportPdf"
import { parseAssistantMarkdown } from "../src/lib/assistantMarkdown"
import { annotateReportChanges } from "../src/lib/reportChanges"
import type { AnswerPdfPart } from "../src/lib/answerPdfContent"

const markdownPart = (source: string): AnswerPdfPart => ({
  kind: "markdown",
  tokens: parseAssistantMarkdown(source),
})

describe("聊天回答 PDF", () => {
  it("导出中文括号内外的完整粗体，不残留星号", () => {
    const doc = buildAnswerPdfDefinition([markdownPart("看**乙行（总行）**的余额")], "对比")
    const runs = (doc.content as { text: unknown[] }[])[0]!.text
    expect(runs).toContainEqual({ text: "乙行（总行）", bold: true })
    expect(JSON.stringify(runs)).not.toContain("**")
  })

  it("保留聊天正文的嵌套强调、链接、代码和已确认的涨跌标记", () => {
    const source = "**收入增长 8%，费用下降 2%**，见 [依据](https://example.org)。\n\n*margin* 与 `金额`。"
    const tokens = parseAssistantMarkdown(source)
    annotateReportChanges(source, tokens, [
      { start: source.indexOf("增长"), text: "增长 8%", direction: "up" },
      { start: source.indexOf("下降"), text: "下降 2%", direction: "down" },
    ])
    const definition = buildAnswerPdfDefinition([{ kind: "markdown", tokens }], "查询")
    const runs = (definition.content as { text: unknown[] }[]).flatMap(block => block.text)
    expect(runs).toEqual(expect.arrayContaining([
      { text: "收入", bold: true },
      { text: "↑增长 8%", bold: true, color: "#a43732" },
      { text: "↓下降 2%", bold: true, color: "#216447" },
      { text: "依据", color: "#52789c", decoration: "underline" },
      { text: "margin", italics: true, font: "ReportLatinItalic" },
      { text: "金额", background: "#f1f1f1" },
    ]))
    expect(JSON.stringify(runs)).not.toContain("https://")
  })

  it("导出完整答案中出现的段落、图表和当前明细，按原有次序排布", () => {
    const doc = buildAnswerPdfDefinition(
      [
        markdownPart("# 原回答标题\n\n本期增长 **12%**。"),
        { kind: "chart", image: "data:image/png;base64,test", title: "图表期末", date: "本期统计日" },
        {
          kind: "table",
          rows: [
            ["指标", "余额"],
            ["存款", "140.00万元"],
          ],
        },
        markdownPart("## 结论\n\n请核对同一统计期。"),
      ],
      "问句只用于文件名",
    )
    expect(doc.info?.title).toBe("问句只用于文件名")
    const body = JSON.stringify(doc.content)
    expect(body).not.toContain("问句只用于文件名")
    let last = -1
    for (const item of [
      "原回答标题",
      "12%",
      "图表期末",
      "本期统计日",
      "data:image/png",
      "140.00万元",
      "请核对同一统计期",
    ]) {
      const index = body.indexOf(item)
      expect(index).toBeGreaterThan(last)
      last = index
    }
  })

  it("用可跨页的父节点和分支线表示下钻关系，保留各子项的贡献值", () => {
    const doc = buildAnswerPdfDefinition(
      [
        {
          kind: "lineage",
          parent: { label: "各项存款", change: "+100 万元" },
          children: [
            { label: "个人存款", change: "+70 万元", contribution: "净变动贡献 70%" },
            { label: "对公存款", change: "+30 万元" },
          ],
        },
      ],
      "回答",
    )
    const body = JSON.stringify(doc.content)
    expect(body).toContain('"headerRows":1')
    expect(body).toContain("各项存款　+100 万元")
    expect(body).toContain("个人存款　+70 万元")
    expect(body).toContain("净变动贡献 70%")
    expect(body).toContain("对公存款　+30 万元")
    expect(body.match(/"canvas":/g)).toHaveLength(2)
    expect(body).toContain('"x1":0,"y1":0,"x2":0,"y2":8')
  })

  it("空白导出失败，可安全生成文件名", () => {
    expect(() => buildAnswerPdfDefinition([], "回答")).toThrow("没有可导出的内容")
    expect(reportPdfFilename("", "测试银行存款/贷款:专题")).toBe("测试银行存款 贷款 专题.pdf")
    expect(reportPdfFilename("", "CON")).toBe("_CON.pdf")
  })

  it("保留嵌套列表、链接显示名和图片替代文字，不加载外部资源", () => {
    const doc = buildAnswerPdfDefinition(
      [
        markdownPart(
          "7. [查询依据](https://example.com/data)\n   - ![来源说明](https://example.com/chart.png)\n\n> 口径文字",
        ),
      ],
      "回答",
    )
    const body = JSON.stringify(doc.content)
    for (const value of ["查询依据", "来源说明", "口径文字", '"start":7', '"ul"'])
      expect(body).toContain(value)
    expect(body).not.toContain("example.com")
    expect(body).not.toContain("image")
  })

  it.each([3, 10, 20])("%i 家机构的每笔金额都与同组机构、指标和日期对应", (count) => {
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
    const doc = buildAnswerPdfDefinition([markdownPart(markdown)], "机构比较")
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

  it("正文短表按内容宽度排版，超出纸宽的单元格按比例换行", () => {
    const short = markdownPart("| 类别 | 客户数 | 占比 |\n|---|---:|---:|\n|存量|32|8.1%|")
    const long = markdownPart(`| 机构 | 说明 |\n|---|---|\n|甲行|${"本行经营情况说明".repeat(50)}|`)
    const { content } = buildAnswerPdfDefinition([short, long], "对照")
    expect(content).toMatchObject([
      { table: { widths: ["auto", "auto", "auto"] } },
      { table: { widths: [expect.stringMatching(/%$/), expect.stringMatching(/%$/)] } },
    ])
  })

  it("在一张表保留可以排开的六个短列，明细沿用金额列的页面对齐", () => {
    const doc = buildAnswerPdfDefinition([{
      kind: "table",
      rows: [["机构", "日期", "指标", "单位", "金额", "备注"], ["甲行", "期末", "净利", "元", "10.00", "已核"]],
      columnAlignments: ["left", "left", "left", "left", "right", "left"],
    }], "查询明细")
    expect(doc.content).toMatchObject([{
      table: {
        headerRows: 1,
        body: [
          expect.arrayContaining([expect.objectContaining({
            text: "金额", alignment: "right", bold: true, fillColor: "#f7f7f7",
          })]),
          expect.arrayContaining([expect.objectContaining({ text: "10.00", alignment: "right" })]),
        ],
      },
    }])
  })
})
