import { describe, expect, it } from "vitest"
import { layoutReportCharts, reuseUnchangedMarkdown } from "../src/lib/reportChartLayout"
import type { ReportChange } from "../src/types/api"

function parts(summary: string, changes?: ReportChange[]) {
  return layoutReportCharts({ summary, sections: [], changes }).summary
}

describe("已展示的流式正文块", () => {
  it("追加和更正只刷新内容发生变化的块，撤回时旧块不会重现", () => {
    const original = parts("第一段。\n\n第二段。")
    const appended = reuseUnchangedMarkdown(parts("第一段。\n\n第二段。\n\n新段。"), original)
    expect(appended[0]).toBe(original[0])
    expect(appended[1]).toBe(original[1])
    const corrected = reuseUnchangedMarkdown(parts("第一段。\n\n更正。"), appended)
    expect(corrected[0]).toBe(original[0])
    expect(corrected[1]).not.toBe(original[1])
    expect(corrected).toHaveLength(2)
    expect(reuseUnchangedMarkdown([], corrected)).toEqual([])
  })

  it("段落原文相同，引用链接的目标发生变化时采用新解析结果", () => {
    const first = parts("[查看口径][来源]\n\n[来源]: https://example.com/a")
    const next = parts("[查看口径][来源]\n\n[来源]: https://example.com/b")
    expect(reuseUnchangedMarkdown(next, first)[0]).toBe(next[0])
  })

  it("终稿新签发的升降标记替换相同文字的预览，未变段落继续复用", () => {
    const source = "摘要。\n\n净利润减少20万元。"
    const first = parts(source)
    const marked = parts(source, [
      { start: source.indexOf("减少"), text: "减少20万元", direction: "down" },
    ])
    const next = reuseUnchangedMarkdown(marked, first)
    expect(next[0]).toBe(first[0])
    expect(next[1]).toBe(marked[1])
    expect(JSON.stringify(next[1])).toContain("reportTextParts")
  })
})
