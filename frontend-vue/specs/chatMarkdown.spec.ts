import { describe, expect, it } from "vitest"
import MarkdownIt from "markdown-it"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"

import ChatMarkdown from "../src/components/chat/ChatMarkdown.vue"
import { blocksToMarkdown } from "../src/lib/assistantMarkdown"

async function render(source: string) {
  const html = await renderToString(createSSRApp(ChatMarkdown as Component, { source }))
  return html.replace(/<!--[\s\S]*?-->/g, "")
}

describe("中文标点旁的加粗", () => {
  it("普通正文与历史结构化回答保留机构全称，不给连接词加粗或插入空格", async () => {
    const source = "将**甲行**与**乙行（全省汇总）**的贷款质量指标对比如下："
    const blocks = blocksToMarkdown([
      {
        type: "paragraph",
        segments: [
          { text: "将", bold: false },
          { text: "甲行", bold: true },
          { text: "与", bold: false },
          { text: "乙行（全省汇总）", bold: true },
          { text: "的贷款质量指标对比如下：", bold: false },
        ],
      },
    ])
    expect(blocks).toBe(source)
    expect(await render(blocks)).toContain(
      "<p>将<strong>甲行</strong>与<strong>乙行（全省汇总）</strong>的贷款质量指标对比如下：</p>",
    )
  })

  it.each(["“贷款质量”", "‘同比’", "《贷款办法》", "【风险提示】", "余额（万元）"])(
    "两侧紧邻汉字时保留完整的 %s",
    async (text) => {
      expect(await render(`请看**${text}**的说明`)).toContain(`请看<strong>${text}</strong>的说明`)
    },
  )

  it("连续两项、同段其他格式及表格互不干扰", async () => {
    const html = await render(
      "*对比* **甲行（总行）**与**乙行（分行）**的**余额**，2 ** 3\n\n| 口径 |\n| --- |\n| 见**《办法》**中 |",
    )
    expect(html).toContain(
      "<em>对比</em> <strong>甲行（总行）</strong>与<strong>乙行（分行）</strong>的<strong>余额</strong>，2 ** 3",
    )
    expect(html).toContain("<td>见<strong>《办法》</strong>中</td>")
  })

  it.each([
    "**外层 **内（注）**的文本**",
    "我们**有（未配对））**的示例",
    "**余额（万元） **的",
    "甲行（总行）**同比**增长",
    "***原有强调***",
    "2 ** 3",
    "**余额（万元）",
  ])("歧义或普通格式沿用标准行为 %s", async (source) => {
    expect(await render(source)).toContain(new MarkdownIt().render(source).trim())
  })

  it("代码、转义和链接保留原始星号", async () => {
    const literal = "**余额（万元）**的"
    const html = await render(
      [
        "`" + literal + "`",
        "\\*\\*余额（万元）\\*\\*的",
        "~~~\n" + literal + "\n~~~",
        "[查看](https://example.org/a**b**c)",
      ].join("\n\n"),
    )
    expect(html).toContain(`<code>${literal}</code>`)
    expect(html).toContain(`<p>${literal}</p>`)
    expect(html).toContain(`<pre><code>${literal}\n</code></pre>`)
    expect(html).toContain('href="https://example.org/a**b**c"')
  })
})

it("保留与旧版提示同名的末尾正文", async () => {
  const html = await render("统计范围如下。\n\n已保存条件：仅计入已核验数据。")
  expect(html).toContain("已保存条件：仅计入已核验数据。")
})

describe("聊天 Markdown 的统一链接提示", () => {
  it("带说明的链接使用统一提示触发器，保留文字、地址和外链保护", async () => {
    const html = await render('[查看**指标**](https://example.com "来源与口径说明")')

    expect(html).not.toMatch(/\btitle=/)
    expect(html).toMatch(/<a[^>]*data-state="closed"/)
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer nofollow"')
    expect(html).toContain("查看<strong>指标</strong>")
  })

  it("保留标题、列表、表格、换行与代码内容", async () => {
    const html = await render(
      "# 统计说明\n\n- 第一项\n- 第二项\n\n| 指标 | 值 |\n| --- | ---: |\n| 余额 | 1.20 |\n\n第一行\n第二行\n\n```sql\nselect '<记录>';\n```",
    )

    expect(html).toContain("<h1>统计说明</h1>")
    expect(html).toContain("<ul>")
    expect(html).toContain("<li>第一项</li>")
    expect(html).toContain("<table>")
    expect(html).toMatch(/style="text-align:\s*right;?"/)
    expect(html).toMatch(/第一行<br>\s*第二行/)
    expect(html).toContain('class="language-sql"')
    expect(html).toContain("&lt;记录&gt;")
  })

  it("原始 HTML 和说明保持转义，危险链接和外链图片仍被阻止", async () => {
    const html = await render(
      "<script>alert(1)</script>\n\n[危险](javascript:alert(1))\n\n![图片说明](https://example.com/a.png)\n\n[正常](https://example.com '<img src=x onerror=alert(1)>')",
    )

    expect(html).not.toContain("<script>")
    expect(html).not.toContain('href="javascript:')
    expect(html).not.toContain("<img")
    expect(html).not.toMatch(/\btitle=/)
    expect(html).toContain("图片说明")
    expect(html).toContain("&lt;script&gt;")
  })
})

describe("回答正文保真", () => {
  it.each(["\n\n仍需核对。", ""])("与历史提示同名的正文不能被删除 %s", async (tail) => {
    const html = await render("对比范围如下。\n\n已保存条件：仅纳入已发布的指标。" + tail)
    expect(html).toContain("已保存条件：仅纳入已发布的指标。")
  })
})
