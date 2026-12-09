import type { Token } from "markdown-it"
import type { ReportChange } from "@/types/api"
import { parseAssistantMarkdown } from "./assistantMarkdown"

export type ReportTextPart = string | Pick<ReportChange, "text" | "direction">

/** Markdown 行内节点没有原文下标。用同一解析器定位签发片段，最终仍展示原始节点。 */
export function annotateReportChanges(source: string, tokens: Token[], changes: ReportChange[]) {
  if (!changes.length || source.includes("\uE000")) return
  const verified = changes
    .filter(
      (change) =>
        Number.isSafeInteger(change.start) &&
        change.start >= 0 &&
        typeof change.text === "string" &&
        change.text.length > 0 &&
        (change.direction === "up" || change.direction === "down") &&
        source.startsWith(change.text, change.start),
    )
    .sort((a, b) => a.start - b.start)
  if (!verified.length) return

  let marked = ""
  let cursor = 0
  verified.forEach(({ start, text }, index) => {
    if (start < cursor) return
    marked += source.slice(cursor, start) + `\uE000${index}\uE001`
    cursor = start + text.length
  })
  const markedTokens = parseAssistantMarkdown(
    (marked + source.slice(cursor)).replace(/\r\n?/gu, "\n"),
  )
  tokens.forEach((token, index) => {
    const markedToken = markedTokens[index]
    if (
      tokens[index - 1]?.type !== "paragraph_open" ||
      token.type !== "inline" ||
      markedToken?.type !== "inline" ||
      token.map?.[0] !== markedToken.map?.[0]
    )
      return
    token.children?.forEach((child, position) => {
      const markedChild = markedToken.children?.[position]
      if (
        child.type !== "text" ||
        markedChild?.type !== "text" ||
        !markedChild.content.includes("\uE000")
      )
        return
      const parts: ReportTextPart[] = []
      let offset = 0
      for (const match of markedChild.content.matchAll(/\uE000(\d+)\uE001/gu)) {
        const change = verified[Number(match[1])]
        if (!change) return
        parts.push(markedChild.content.slice(offset, match.index), change)
        offset = match.index + match[0].length
      }
      parts.push(markedChild.content.slice(offset))
      // 仅接受还原后完全相同的可见文本，避免链接地址、代码或失效位置改动正文。
      if (
        parts.map((part) => (typeof part === "string" ? part : part.text)).join("") ===
        child.content
      )
        child.meta = { ...child.meta, reportTextParts: parts }
    })
  })
}
