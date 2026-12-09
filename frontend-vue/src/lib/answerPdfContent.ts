import type { Token } from "markdown-it"
import type { ObjectDirective } from "vue"
import type { MarkdownPdfAppearance } from "./markdownPdfAppearance"

export type AnswerPdfLineageNode = { label: string; change: string; contribution?: string }

export type AnswerPdfPart =
  | { kind: "markdown"; tokens: Token[]; appearance?: MarkdownPdfAppearance }
  | { kind: "text"; text: string; level?: number }
  | { kind: "table"; rows: string[][]; columnAlignments?: ("left" | "center" | "right")[] }
  | { kind: "chart"; image: string; title?: string; date?: string; note?: string }
  | { kind: "lineage"; parent: AnswerPdfLineageNode; children: AnswerPdfLineageNode[] }

type ReadPart = (element: HTMLElement) => AnswerPdfPart
const readers = new WeakMap<HTMLElement, ReadPart>()

// Markdown 使用屏幕上的 token，图表读取当前视图；只在点击下载时创建图片。
export const vAnswerPdf: ObjectDirective<HTMLElement, ReadPart> = {
  mounted(element, binding) {
    element.dataset.answerPdf = ""
    readers.set(element, binding.value)
  },
  updated(element, binding) {
    readers.set(element, binding.value)
  },
}

export function readAnswerPdfParts(root: HTMLElement): AnswerPdfPart[] {
  // 按页面布局读取（含 CSS order）。明细表自身的滚动只改变可见行，不能把整张表移到正文前。
  const blocks = Array.from(root.querySelectorAll<HTMLElement>("[data-answer-pdf]"))
    .map((element) => {
      const bounds = element.getBoundingClientRect()
      let top = bounds.top
      let left = bounds.left
      for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement) {
        top += parent.scrollTop
        left += parent.scrollLeft
      }
      return { element, bounds, top, left }
    })
    .filter(({ bounds }) => bounds.width > 0 && bounds.height > 0)
    .sort((a, b) => a.top - b.top || a.left - b.left)
  const parts: AnswerPdfPart[] = []
  for (const { element } of blocks) {
    const read = readers.get(element)
    if (read) {
      parts.push(read(element))
    } else if (element instanceof HTMLTableElement) {
      const rows = Array.from(element.rows, (row) =>
        Array.from(row.cells, (cell) => cell.innerText.trim()),
      )
      if (rows.length) {
        const columnAlignments = Array.from(element.tHead?.rows.item(0)?.cells ?? [], (cell) => {
          const align = getComputedStyle(cell).textAlign
          return align === "right" || align === "center" ? align : "left"
        })
        parts.push({ kind: "table", rows, columnAlignments })
      }
    } else {
      const text = element.innerText.trim()
      if (text)
        parts.push({
          kind: "text",
          text,
          level: /^H[1-6]$/.test(element.tagName) ? Number(element.tagName[1])
            : element.dataset.answerPdf === "heading" ? 3 : undefined,
        })
    }
  }
  return parts
}
