import type { Token } from "markdown-it"
import type {
  Alignment,
  Content,
  ContentText,
  TableCell,
  TDocumentDefinitions,
} from "pdfmake/interfaces"
import type { AnswerPdfPart } from "./answerPdfContent"
import type { MarkdownPdfAppearance } from "./markdownPdfAppearance"
import type { ReportTextPart } from "./reportChanges"
import latinItalicAsset from "pdfmake/fonts/Roboto/Roboto-Italic.ttf?url"
import latinBoldItalicAsset from "pdfmake/fonts/Roboto/Roboto-MediumItalic.ttf?url"

const bodyWidth = 595.28 - 2 * 44

type InlineStyle = Pick<ContentText, "bold" | "italics" | "fontSize" | "color" | "decoration" | "background">
type InlineRun = InlineStyle & { text: string; font?: string }

// 保留屏幕已经签发的变化标记和嵌套样式。链接只导出显示名，图片只导出替代文字。
function inlineText(token?: Token, appearance?: MarkdownPdfAppearance): string | InlineRun[] {
  const runs: InlineRun[] = []
  const stack: InlineStyle[] = [{}]
  for (const child of token?.children ?? []) {
    const current = stack[stack.length - 1]!
    if (child.nesting === 1) {
      const style = { ...current }
      if (child.tag === "strong") style.bold = appearance?.strong ?? true
      if (child.tag === "em") style.italics = true
      if (child.tag === "s") style.decoration = "lineThrough"
      if (child.tag === "a") {
        style.color = appearance?.link ?? "#52789c"
        style.decoration = "underline"
      }
      stack.push(style)
    } else if (child.nesting === -1) {
      stack.pop()
    } else if (Array.isArray(child.meta?.reportTextParts)) {
      for (const part of child.meta.reportTextParts as ReportTextPart[]) {
        if (typeof part === "string") {
          if (part) runs.push({ ...current, text: part })
        } else {
          const isUp = part.direction === "up"
          const seen = appearance?.[part.direction]
          runs.push({
            ...current,
            text: (seen?.arrow ?? (isUp ? "↑" : "↓")) + part.text,
            bold: seen?.bold ?? true,
            color: seen?.color ?? (isUp ? "#a43732" : "#216447"),
          })
        }
      }
    } else {
      const text = child.type === "hardbreak" || child.type === "softbreak" ? "\n" : child.content
      if (!text) continue
      if (child.type === "code_inline") {
        runs.push({ ...current, fontSize: appearance?.codeSize, background: appearance?.codeBackground ?? "#f1f1f1", text })
      } else {
        runs.push({ ...current, text })
      }
    }
  }
  if (runs.every(run => Object.keys(run).length === 1)) return runs.map(run => run.text).join("")
  // 西文使用真正的斜体字面。中文沿用完整中文字库，避免缺字或用拉丁字体替代。
  return runs.flatMap(run => {
    if (!run.italics) return [run]
    return (run.text.match(/[\u0020-\u007e\u00a0-\u00ff]+|[^\u0020-\u007e\u00a0-\u00ff]+/gu) ?? [])
      .map(text => /^[\u0020-\u007e\u00a0-\u00ff]/u.test(text) ? { ...run, text, font: "ReportLatinItalic" } : { ...run, text })
  })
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

type Cell = Omit<ContentText, "text"> & { text: ReturnType<typeof inlineText> }
type TableKind = "markdown" | "detail"

function tableContent(tokens: Token[], appearance?: MarkdownPdfAppearance): Content {
  const rows: Cell[][] = []
  let row: Cell[] = []
  let alignment: Alignment = "left"
  for (const token of tokens) {
    if (token.type === "tr_open") row = []
    if (token.type === "th_open" || token.type === "td_open") {
      const align = token.attrGet("style")
      alignment =
        align === "text-align:right" ? "right" : align === "text-align:center" ? "center" : "left"
    }
    if (token.type === "inline")
      row.push({
        text: inlineText(token, appearance),
        alignment,
      })
    if (token.type === "tr_close") rows.push(row)
  }
  return tableBands(rows, "markdown", appearance?.table)
}

function tableBands(rows: Cell[][], kind: TableKind, screen?: MarkdownPdfAppearance["table"]): Content {
  const lengths = (rows[0] ?? []).map((_, index) => {
    let longest = 0
    for (const cells of rows) {
      const value = cells[index]?.text ?? ""
      const text = typeof value === "string" ? value : value.map((run) => run.text).join("")
      let size = 0
      for (const char of text) size += char.charCodeAt(0) < 128 ? 0.55 : 1
      longest = Math.max(longest, size)
    }
    return longest
  })
  // 正文表格按内容收紧，明细表铺满。超出纸宽的机构对照表分组重复前两列。
  const size = screen?.fontSize ?? (kind === "markdown" ? 10.5 : 9.2)
  const padding = screen?.paddingX ?? (kind === "markdown" ? 9 : 4)
  const width = lengths.reduce((total, len) => total + len * size + 2 * padding + 0.75, 0)
  const weights = lengths.map((len) => Math.max(4, Math.min(24, len)))
  if (kind === "markdown" && width <= bodyWidth)
    return pdfTable(rows, weights, kind, { fontSize: size, paddingX: padding })
  if (weights.length <= 5 || width <= bodyWidth) return pdfTable(rows, weights, kind)
  const bands: Content[] = []
  for (let first = 2; first < weights.length; first += 3) {
    const band = rows.map((row) => [...row.slice(0, 2), ...row.slice(first, first + 3)])
    bands.push(pdfTable(band, [...weights.slice(0, 2), ...weights.slice(first, first + 3)], kind))
  }
  return bands
}

function pdfTable(rows: Cell[][], weights: number[], kind: TableKind, compact?: MarkdownPdfAppearance["table"]): Content {
  const sum = weights.reduce((total, weight) => total + weight, 0)
  return {
    table: {
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      widths: weights.map((weight) => compact ? "auto" : `${(100 * weight) / sum}%`),
      body: rows.map((row, index) =>
        row.map((cell) => (index === 0 ? { ...cell, bold: true, fillColor: "#f7f7f7" } : { ...cell })),
      ),
    },
    layout: {
      hLineWidth: () => 0.4,
      hLineColor: () => "#e5e5e5",
      vLineWidth: () => (kind === "markdown" ? 0.4 : 0),
      vLineColor: () => "#e5e5e5",
      paddingLeft: () => compact?.paddingX ?? 4,
      paddingRight: () => compact?.paddingX ?? 4,
      paddingTop: () => 3,
      paddingBottom: () => 3,
    },
    style: "table",
    ...(compact && { fontSize: compact.fontSize }),
  }
}

function heading(text: ContentText["text"], level = 2, appearance?: MarkdownPdfAppearance): ContentText {
  return {
    text,
    style: level === 1 ? "title" : level === 2 ? "heading" : "subheading",
    ...appearance?.headings[level - 1],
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
    .slice(0, 60)
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  return `${reserved ? "_" : ""}${name || "问数回答"}.pdf`
}

function markdownBlock(tokens: Token[], appearance?: MarkdownPdfAppearance): Content {
  const token = tokens[0]
  if (!token) return ""
  if (token.type === "table_open") return tableContent(tokens, appearance)
  if (token.type === "heading_open")
    return heading(inlineText(tokens[1], appearance), Number(token.tag.slice(1)), appearance)
  if (token.type === "paragraph_open") {
    const text = inlineText(tokens[1], appearance)
    return { text, style: "paragraph", ...appearance?.paragraphSpacing }
  }
  if (token.type === "fence" || token.type === "code_block") {
    return {
      table: { widths: ["*"], body: [[{ text: token.content.replace(/\n$/, ""), ...appearance?.preText, preserveLeadingSpaces: true, fillColor: appearance?.preBackground ?? "#f1f1f1", margin: [6, 5, 6, 5] }]] },
      layout: "noBorders",
      margin: [0, 0, 0, 6],
    }
  }
  if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
    const items = childBlocks(tokens).map((item) => ({
      stack: childBlocks(item).map((block) => markdownBlock(block, appearance)),
    }))
    return token.type === "bullet_list_open"
      ? { ul: items }
      : { ol: items, start: Number(token.attrGet("start") ?? 1) }
  }
  if (token.type === "blockquote_open")
    return {
      table: { widths: ["*"], body: [[{
        stack: childBlocks(tokens).map((block) => markdownBlock(block, appearance)),
        color: appearance?.quoteColor ?? "#646a70",
        border: [true, false, false, false],
        margin: [5, 0, 0, 0],
      }]] },
      layout: { vLineWidth: () => 2, vLineColor: () => appearance?.quoteBorder ?? "#d6d9dc", hLineWidth: () => 0 },
      margin: [0, 0, 0, 5],
    }
  if (token.type === "hr")
    return {
      canvas: [
        { type: "line", x1: 0, y1: 0, x2: bodyWidth, y2: 0, lineWidth: 0.5, lineColor: "#cbd5df" },
      ],
      margin: [0, 5, 0, 6],
    }
  return token.content
}

// 父节点随表头跨页重复，子节点各占一行；竖线贯穿到最后一个可见分支。
function lineageTree(part: Extract<AnswerPdfPart, { kind: "lineage" }>): Content {
  const lineColor = "#7193ad"
  const line = (x1: number, y1: number, x2: number, y2: number) => ({
    type: "line" as const,
    x1,
    y1,
    x2,
    y2,
    lineWidth: 0.8,
    lineColor,
  })
  return {
    margin: [5, 4, 0, 8],
    table: {
      widths: [14, "*"],
      headerRows: 1,
      dontBreakRows: true,
      body: [
        [
          {
            colSpan: 2,
            text: `${part.parent.label}\u3000${part.parent.change}`,
            color: "#244b7e",
            fillColor: "#e8eff6",
            margin: [5, 3, 5, 3],
            border: [false, false, false, false],
          },
          {},
        ],
        ...part.children.map((child, index) => {
          const last = index === part.children.length - 1
          return [
            {
              border: [!last, false, false, false],
              canvas: [...(last ? [line(0, 0, 0, 8)] : []), line(0, 8, 12, 8)],
            },
            {
              border: [false, false, false, false],
              margin: [2, 2, 0, 4],
              stack: [
                { text: `${child.label}\u3000${child.change}` },
                ...(child.contribution
                  ? [{ text: child.contribution, color: "#526477", fontSize: 9 }]
                  : []),
              ],
            },
          ] satisfies TableCell[]
        }),
      ],
    },
    layout: {
      defaultBorder: false,
      vLineColor: () => lineColor,
      vLineWidth: () => 0.8,
      hLineWidth: () => 0,
      paddingLeft: () => 0,
      paddingRight: () => 0,
      paddingTop: () => 0,
      paddingBottom: () => 0,
    },
  }
}

export function buildAnswerPdfDefinition(
  parts: AnswerPdfPart[],
  title: string,
): TDocumentDefinitions {
  const content: Content[] = []
  for (const part of parts) {
    if (part.kind === "chart") {
      // 图题、统计日期和图像归在同一框内，换页时一起移动。
      const chart: Content[] = []
      if (part.title) chart.push({ text: part.title, bold: true, color: "#334155", margin: [0, 0, 0, 2] })
      if (part.date) chart.push({ text: part.date, fontSize: 9, color: "#666666", margin: [0, 0, 0, 4] })
      if (part.note) chart.push({ text: part.note, fontSize: 9, color: "#666666", margin: [0, 0, 0, 4] })
      chart.push({ image: part.image, fit: [bodyWidth - 20, 580], alignment: "center" })
      content.push({
        table: { widths: ["*"], dontBreakRows: true, body: [[{ stack: chart }]] },
        layout: {
          hLineColor: () => "#e2e8f0", vLineColor: () => "#e2e8f0",
          hLineWidth: () => 0.6, vLineWidth: () => 0.6,
          paddingLeft: () => 8, paddingRight: () => 8, paddingTop: () => 7, paddingBottom: () => 7,
        },
        margin: [0, 5, 0, 8],
      })
    } else if (part.kind === "lineage") {
      content.push(lineageTree(part))
    } else if (part.kind === "table") {
      content.push(tableBands(part.rows.map((row) =>
        row.map((text, index) => ({ text, alignment: part.columnAlignments?.[index] ?? "left" })),
      ), "detail"))
    } else if (part.kind === "text") {
      content.push(
        part.level ? heading(part.text, part.level) : { text: part.text, style: "paragraph" },
      )
    } else {
      let start = 0
      part.tokens.forEach((token, index, tokens) => {
        if (token.level === 0 && token.nesting !== 1) {
          const block = markdownBlock(tokens.slice(start, index + 1), part.appearance)
          content.push(part.appearance ? { ...part.appearance.body, stack: [block] } : block)
          start = index + 1
        }
      })
    }
  }
  if (!content.length) throw new Error("当前回答没有可导出的内容。")
  return {
    info: { title },
    pageSize: "A4",
    pageMargins: [44, 38, 44, 40],
    defaultStyle: { font: "ReportChinese", fontSize: 10.5, lineHeight: 1.25, color: "#202124" },
    styles: {
      title: { fontSize: 13, bold: true, margin: [0, 0, 0, 7] },
      heading: { fontSize: 13, bold: true, margin: [0, 10, 0, 5] },
      subheading: { fontSize: 11, bold: true, margin: [0, 8, 0, 4] },
      paragraph: { margin: [0, 0, 0, 5] },
      table: { fontSize: 9.2, lineHeight: 1.14, margin: [0, 3, 0, 6] },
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

export async function createAnswerPdf(
  parts: AnswerPdfPart[],
  title: string,
  scope = "",
): Promise<File> {
  const { default: pdfMake } = await import("pdfmake/build/pdfmake")
  const fontUrl = new URL(
    `${import.meta.env.BASE_URL}fonts/noto-sans-sc/NotoSansSC-Regular.ttf`,
    window.location.href,
  ).href
  const boldUrl = new URL("NotoSansCJKsc-Bold.woff", fontUrl).href
  const latinItalic = new URL(latinItalicAsset, window.location.href).href
  const latinBoldItalic = new URL(latinBoldItalicAsset, window.location.href).href
  const fonts = new Set([fontUrl, boldUrl, latinItalic, latinBoldItalic])
  pdfMake.setUrlAccessPolicy((url) => fonts.has(url))
  pdfMake.setFonts({
    ReportChinese: { normal: fontUrl, bold: boldUrl, italics: fontUrl, bolditalics: boldUrl },
    ReportLatinItalic: { normal: latinItalic, bold: latinBoldItalic, italics: latinItalic, bolditalics: latinBoldItalic },
  })
  const definition = buildAnswerPdfDefinition(parts, title)
  const blob = await pdfMake.createPdf(definition).getBlob()
  return new File([blob], reportPdfFilename(scope, title), { type: "application/pdf" })
}
