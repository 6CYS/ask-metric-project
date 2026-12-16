import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import ChatResultContent from "../src/components/chat/ChatResultContent.vue"
import type { MetricAskDetails } from "../src/lib/agentApi"
import { businessReportPresentation } from "../src/lib/businessReportPresentation"

async function render(summary: string, changes?: unknown, section?: string, pending = false,
  presentation: Record<string, string> = {}) {
  const report = businessReportPresentation({
    kind: "business_report",
    status: "succeeded",
    report: {
      summary,
      plans: [],
      sections: section ? [{ title: "明细", text: section }] : [],
      presentation: { version: 1, scope: "", source_notices: [], limitations: [], changes, ...presentation },
    },
  } as MetricAskDetails)
  return (
    await renderToString(
      createSSRApp(ChatResultContent as Component, {
        response: { answer: summary, analysis_report: report },
        provisionalText: summary,
        pending,
      }),
    )
  ).replace(/<!--[\s\S]*?-->/gu, "")
}

describe("回答正文已核实的变化幅度", () => {
  it("流式补齐星号后保持加粗，终稿保留紧邻标记的涨跌", async () => {
    const head = "本期**存款（含定期）"
    const change = "增长2万元"
    const text = head + "**" + change
    const marked = [{ start: text.indexOf(change), text: change, direction: "up" }]
    expect(await render(head + "*", undefined, undefined, true)).toContain(head + "*")
    for (const tail of ["", "增长", change]) {
      expect(await render(head + "**" + tail, undefined, undefined, true)).toContain(
        "本期<strong>存款（含定期）</strong>" + tail,
      )
    }
    const final = await render(text, marked)
    expect(final).toContain('本期<strong>存款（含定期）</strong><span class="report-change report-change--up">')
    expect(final).toContain("增长2万元</span>")
  })

  it.each([
    ["snapshot", "answer"],
    ["diagnostic", undefined],
    ["diagnostic", "answer"],
    ["diagnostic", "report"],
  ] as const)("在 %s / %s 的正文中仅标注核实的增量", async (profile, kind) => {
    const amount = "21,876.85万元"
    const summary = `个人存款余额为9,024,913.28万元，较上月增加${amount}。`
    const marks = [{ start: summary.indexOf(amount), text: amount, direction: "up" }]
    const html = await render(summary, marks, undefined, false, {
      profile, ...(kind ? { document_kind: kind } : {}),
    })
    expect(html.match(/class="report-change-arrow"/gu)).toHaveLength(1)
    expect(html).toContain("9,024,913.28万元，较上月增加<span")
    expect(html).toContain(`</span>${amount}</span>`)
  })
  it("仅标注签发位置，保留同段日期、负余额和 Markdown 强调", async () => {
    const summary =
      "截至2026年11月，余额-18万元，同比减少**18万元**，环比增加3万元；另一项为3万元。"
    const section = "本期为3万元，同比增加3万元。"
    const html = await render(
      summary,
      [
        { start: summary.indexOf("**") + 2, text: "18万元", direction: "down" },
        { start: summary.indexOf("增加") + 2, text: "3万元", direction: "up" },
        { start: section.lastIndexOf("3万元"), text: "3万元", direction: "up", section_index: 0 },
      ],
      section,
    )
    expect(html.match(/class="report-change report-change--up"/gu)).toHaveLength(2)
    expect(html.match(/class="report-change report-change--down"/gu)).toHaveLength(1)
    expect(html).toMatch(
      /2026年11月，余额-18万元，同比减少<strong><span class="report-change report-change--down">/u,
    )
    expect(html).toContain("另一项为3万元。")
    expect(html).toContain("本期为3万元，同比增加<span")
    expect(html).toMatch(/aria-hidden="true"><\/span>18万元<\/span><\/strong>/u)
  })

  it("标题、表格、代码、错位及缺少签发的历史与生成中内容自然呈现", async () => {
    const summary =
      "# 2万元\n\n| 余额 |\n| --- |\n| 3万元 |\n\n`4万元`，同比持平，变化0万元。\n\n同比增加5万元。"
    const changes = ["2万元", "3万元", "4万元"].map((text) => ({
      text,
      start: summary.indexOf(text),
      direction: "up",
    }))
    changes.push({ text: "5万元", start: summary.indexOf("5万元") - 1, direction: "up" })
    for (const html of [
      await render(summary, changes),
      await render(summary),
      await render(
        summary,
        [{ text: "5万元", start: summary.indexOf("5万元"), direction: "up" }],
        undefined,
        true,
      ),
    ]) {
      expect(html).not.toContain("report-change")
      expect(html).toContain("同比持平，变化0万元。")
      expect(html).toContain("同比增加5万元。")
    }
  })
})
