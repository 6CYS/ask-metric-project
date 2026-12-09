import type { ContentText } from "pdfmake/interfaces"

export type MarkdownPdfAppearance = ReturnType<typeof readMarkdownPdfAppearance>

export function readMarkdownPdfAppearance(root: HTMLElement) {
  // PDF 使用白纸。深色模式的浅色字体和深色底纹用纸面配色，字号和字重仍取当前页面。
  const dark = Boolean(root.closest(".dark"))
  const context = root.ownerDocument
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true })

  function color(value: string): string | undefined {
    if (!context || dark || !value || value === "transparent") return
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data
    if (!a) return
    const hex = (channel: number) =>
      Math.round(255 + ((channel - 255) * a) / 255)
        .toString(16)
        .padStart(2, "0")
    return `#${hex(r)}${hex(g)}${hex(b)}`
  }

  function textStyle(element: Element | null) {
    const result: Pick<ContentText, "bold" | "fontSize" | "color"> = {}
    if (!element) return result
    const style = getComputedStyle(element)
    const ink = color(style.color)
    if (ink) result.color = ink
    result.fontSize = parseFloat(style.fontSize) * 0.75
    result.bold = Number(style.fontWeight) >= 600
    return result
  }

  function lineSpacing(element: Element | null) {
    if (!element) return {}
    const style = getComputedStyle(element)
    const lineHeight = parseFloat(style.lineHeight) / parseFloat(style.fontSize)
    return Number.isFinite(lineHeight) ? { lineHeight, lineHeightMode: "css" as const } : {}
  }

  function change(direction: "up" | "down") {
    const element = root.querySelector(`.report-change--${direction}`)
    const icon = element?.querySelector(".report-change-arrow")
    const arrow = icon && getComputedStyle(icon, "::before").content
    return {
      ...textStyle(element),
      arrow: arrow && /^["'].*["']$/u.test(arrow) ? arrow.slice(1, -1) : undefined,
    }
  }

  const quote = root.querySelector("blockquote")
  const strong = root.querySelector("strong")
  const link = root.querySelector("a")
  const code = root.querySelector(":not(pre) > code")
  const pre = root.querySelector("pre")
  const cell = root.querySelector("table th, table td")
  const cellStyle = cell && getComputedStyle(cell)
  return {
    table: cellStyle ? {
      fontSize: parseFloat(cellStyle.fontSize) * 0.75,
      paddingX: parseFloat(cellStyle.paddingLeft) * 0.75,
    } : undefined,
    body: textStyle(root),
    paragraphSpacing: lineSpacing(root.querySelector("p") ?? root),
    headings: ["h1", "h2", "h3", "h4", "h5", "h6"].map((tag) => {
      const el = root.querySelector(tag)
      return { ...textStyle(el), ...lineSpacing(el) }
    }),
    strong: strong ? textStyle(strong).bold : undefined,
    link: link ? color(getComputedStyle(link).color) : undefined,
    codeBackground: code ? color(getComputedStyle(code).backgroundColor) : undefined,
    codeSize: textStyle(code).fontSize,
    preBackground: pre ? color(getComputedStyle(pre).backgroundColor) : undefined,
    preText: { ...textStyle(pre?.querySelector("code") ?? pre), ...lineSpacing(pre) },
    quoteColor: quote ? color(getComputedStyle(quote).color) : undefined,
    quoteBorder: quote ? color(getComputedStyle(quote).borderInlineStartColor) : undefined,
    up: change("up"),
    down: change("down"),
  }
}
