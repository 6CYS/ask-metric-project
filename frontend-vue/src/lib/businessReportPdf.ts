import type { Token } from "markdown-it"
import type { Alignment, Content, ContentText, TDocumentDefinitions } from "pdfmake/interfaces"
import type { AnalysisReportView, BusinessReportChart } from "@/types/api"
import { layoutReportCharts } from "./reportChartLayout"

type ReportPart = ReturnType<typeof layoutReportCharts>["summary"][number]
type ChartRenderer = (chart: BusinessReportChart) => Promise<string>
const bodyWidth = 595.28 - 2 * 44

// 使用 Markdown 已解析的文字与替代文字。链接目标、图片地址始终不进入 PDF 资源字典。
function inlineText(token?: Token): string {
  return (token?.children ?? [])
    .map((child) => {
      if (child.type === "hardbreak" || child.type === "softbreak") return "\n"
      return child.content
    })
    .join("")
}

function childBlocks(tokens: Token[]): Token[][] {
  const blocks: Token[][] = []
  let depth = 0
  let start = 0
  tokens.slice(1, -1).forEach((token, index, children) => {
    depth += token.nesting
    if (depth === 0) {
      blocks.push(children.slice(start, index + 1))
      start = index + 1
    }
  })
  return blocks
}

type Cell = ContentText & { text: string }

function tableContent(tokens: Token[]): Content {
  const rows: Cell[][] = []
  let row: Cell[] = []
  let header = false
  let alignment: Alignment = "left"
  for (const token of tokens) {
    if (token.type === "tr_open") row = []
    if (token.type === "th_open" || token.type === "td_open") {
      header = token.type === "th_open"
      const align = token.attrGet("style")
      alignment =
        align === "text-align:right" ? "right" : align === "text-align:center" ? "center" : "left"
    }
    if (token.type === "inline")
      row.push({
        text: inlineText(token),
        alignment,
        ...(header ? { fillColor: "#eaf0f6", color: "#233c56" } : {}),
      })
    if (token.type === "tr_close") rows.push(row)
  }
  const columns = rows[0]?.length ?? 0
  if (columns <= 5) return pdfTable(rows)
  // 正式机构对照表的前两列是指标和统计日期。A4 每组留三列放机构金额，保留原始对应次序。
  const bands: Content[] = []
  for (let first = 2; first < columns; first += 3) {
    const band = rows.map((row) => [
      ...row.slice(0, 2).map((cell) => ({ ...cell })),
      ...row.slice(first, first + 3),
    ])
    bands.push(pdfTable(band))
  }
  return bands
}

function pdfTable(rows: Cell[][]): Content {
  // 按中文与半角字符所占宽度分配列宽，限制长说明对金额、日期列的挤占。
  const weights = (rows[0] ?? []).map((_cell, index) => {
    let longest = 0
    for (const cells of rows) {
      const text = cells[index]?.text ?? ""
      let size = 0
      for (const char of text) size += char.charCodeAt(0) < 128 ? 0.55 : 1
      longest = Math.max(longest, size)
    }
    return Math.max(4, Math.min(24, longest))
  })
  const sum = weights.reduce((total, weight) => total + weight, 0)
  return {
    table: {
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      widths: weights.map((weight) => `${(100 * weight) / sum}%`),
      body: rows,
    },
    layout: {
      hLineWidth: () => 0.4,
      hLineColor: () => "#cbd5df",
      vLineWidth: () => 0,
      paddingLeft: () => 4,
      paddingRight: () => 4,
      paddingTop: () => 3,
      paddingBottom: () => 3,
    },
    style: "table",
  }
}

function heading(text: string, level = 2): ContentText {
  return {
    text,
    style: level === 1 ? "title" : level === 2 ? "heading" : "subheading",
    headlineLevel: level,
  }
}

function scopedReportTitle(scope: string, title: string): string {
  const organization = scope.split(" · ")[0]?.trim()
  return organization && !title.includes(organization) ? `${organization} ${title}` : title
}

export function reportPdfFilename(scope: string, title: string): string {
  const name = [...scopedReportTitle(scope, title).replace(/[<>:"/\\|?*]/g, " ")]
    .filter((char) => char.charCodeAt(0) >= 32)
    .slice(0, 60).join("").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "")
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  return `${reserved ? "_" : ""}${name || "分析报告"}.pdf`
}

function markdownBlock(tokens: Token[], bodyStatements: Set<string>): Content {
  const token = tokens[0]
  if (!token) return ""
  if (token.type === "table_open") return tableContent(tokens)
  if (token.type === "heading_open")
    return heading(inlineText(tokens[1]), Number(token.tag.slice(1)))
  if (token.type === "paragraph_open") {
    const text = inlineText(tokens[1])
    bodyStatements.add(text.trim())
    for (const sentence of text.split(/(?<=[。！？])|(?<=[.!?])(?=\s)/u))
      bodyStatements.add(sentence.trim())
    return { text, style: "paragraph" }
  }
  if (token.type === "fence" || token.type === "code_block")
    return { text: token.content.trimEnd(), style: "paragraph" }
  if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
    const items = childBlocks(tokens).map((item) => ({
      stack: childBlocks(item).map((block) => markdownBlock(block, bodyStatements)),
    }))
    return token.type === "bullet_list_open"
      ? { ul: items }
      : { ol: items, start: Number(token.attrGet("start") ?? 1) }
  }
  if (token.type === "blockquote_open")
    return { stack: childBlocks(tokens).map((block) => markdownBlock(block, bodyStatements)), margin: [10, 0, 0, 4] }
  if (token.type === "hr")
    return {
      canvas: [
        { type: "line", x1: 0, y1: 0, x2: bodyWidth, y2: 0, lineWidth: 0.5, lineColor: "#cbd5df" },
      ],
      margin: [0, 5, 0, 6],
    }
  return token.content
}

export async function buildBusinessReportPdfDefinition(
  report: AnalysisReportView,
  fallbackTitle: string,
  renderChart: ChartRenderer,
): Promise<TDocumentDefinitions> {
  const layout = layoutReportCharts(report)
  const lead = layout.summary[0]
  const leadText = lead?.kind === "markdown" &&
    (lead.tokens[0]?.type === "heading_open" || lead.block === "p")
    ? inlineText(lead.tokens[1]).trim() : ""
  const title =
    (lead?.kind === "markdown" && lead.block === "h1" && leadText) ||
    report.document_title?.trim() ||
    fallbackTitle.trim() ||
    (report.document_kind === "operating_report" ? scopedReportTitle(report.scope, "经营分析报告") : "分析报告")
  const content: Content[] = [heading(title, 1)]
  const bodyStatements = new Set<string>()
  if (report.scope) content.push({ text: report.scope, style: "scope" })
  async function appendChart(chart: BusinessReportChart) {
    const dates = chart.type === "pie" ? [chart.date] : chart.dates
    const period = dates.length > 1 ? `${dates[0]} 至 ${dates[dates.length - 1]}` : (dates[0] ?? "")
    const image = await renderChart(chart)
    content.push({
      unbreakable: true,
      margin: [0, 6, 0, 10],
      stack: [
        { text: chart.title, style: "caption" },
        { text: period, style: "date" },
        { image, fit: [bodyWidth, 620], alignment: "center" },
      ],
    })
  }
  async function appendParts(parts: ReportPart[]) {
    for (const part of parts) {
      if (part.kind === "chart") await appendChart(part.chart)
      else content.push(markdownBlock(part.tokens, bodyStatements))
    }
  }
  await appendParts(leadText === title ? layout.summary.slice(1) : layout.summary)
  for (const [index, section] of report.sections.entries()) {
    if (section.title) content.push(heading(section.title))
    await appendParts(layout.sections[index] ?? [])
  }
  for (const chart of layout.trailingCharts) await appendChart(chart)
  function appendNotes(label: string, notes: string[]) {
    const available = [...new Set(notes.map((note) => note.trim()).filter((note) => note && !bodyStatements.has(note)))]
    if (available.length) content.push(heading(label), { ul: available, style: "notes" })
  }
  appendNotes(report.labels?.gaps || "待跟进事项", report.gaps)
  appendNotes(report.labels?.sources || "数据来源与口径", [
    ...report.limitations,
    ...report.source_notices,
  ])
  return {
    info: { title },
    pageSize: "A4",
    pageMargins: [44, 38, 44, 40],
    defaultStyle: { font: "ReportChinese", fontSize: 10.5, lineHeight: 1.35, color: "#263648" },
    styles: {
      title: { fontSize: 21, color: "#183754", margin: [0, 0, 0, 7] },
      scope: { fontSize: 9.5, color: "#586e81", margin: [0, 0, 0, 9] },
      heading: { fontSize: 15, color: "#183754", margin: [0, 11, 0, 5] },
      subheading: { fontSize: 12, color: "#264b68", margin: [0, 8, 0, 4] },
      paragraph: { margin: [0, 0, 0, 5] },
      table: { fontSize: 9.2, lineHeight: 1.14, margin: [0, 3, 0, 6] },
      caption: { fontSize: 11, color: "#264b68" },
      date: { fontSize: 8.5, color: "#586e81", margin: [0, 0, 0, 3] },
      notes: { fontSize: 9.5, color: "#475d70", margin: [0, 0, 0, 4] },
    },
    footer: (page, count) => ({
      text: `${page} / ${count}`,
      alignment: "center",
      fontSize: 8,
      color: "#586e81",
    }),
    pageBreakBefore: (node, query) =>
      Boolean(
        node.headlineLevel &&
        !query.getFollowingNodesOnPage().length &&
        query.getNodesOnNextPage().length,
      ),
    content,
  }
}

export async function createBusinessReportPdf(
  report: AnalysisReportView,
  title = "",
): Promise<File> {
  const [{ default: pdfMake }, { renderBusinessReportChartImage }] = await Promise.all([
    import("pdfmake/build/pdfmake"),
    import("./businessReportChartImage"),
  ])
  const fontUrl = new URL(
    `${import.meta.env.BASE_URL}fonts/noto-sans-sc/NotoSansSC-Regular.ttf`,
    window.location.href,
  ).href
  pdfMake.setUrlAccessPolicy((url) => url === fontUrl)
  pdfMake.setFonts({
    ReportChinese: { normal: fontUrl, bold: fontUrl, italics: fontUrl, bolditalics: fontUrl },
  })
  const definition = await buildBusinessReportPdfDefinition(
    report,
    title,
    renderBusinessReportChartImage,
  )
  const blob = await pdfMake.createPdf(definition).getBlob()
  return new File([blob], reportPdfFilename(report.scope, definition.info?.title ?? ""), {
    type: "application/pdf",
  })
}
