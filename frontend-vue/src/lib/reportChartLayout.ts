import type { Token } from "markdown-it"

import type { AnalysisReportView, BusinessReportChart, ReportChange } from "@/types/api"
import { annotateReportChanges } from "./reportChanges"
import {
  normalizeAssistantParagraphs,
  parseAssistantMarkdown,
  stripLegacySavedConditions,
} from "./assistantMarkdown"

type ReportPart =
  | { kind: "markdown"; key: string; block: string; tokens: Token[] }
  | { kind: "chart"; key: string; chart: BusinessReportChart }
  | { kind: "lineage"; key: string }
type MarkdownBlock = { tag: string; startLine: number; startToken: number; endToken: number }

export function reportChartKey(chart: BusinessReportChart): string {
  return `chart:${JSON.stringify([chart.type, [...chart.source_refs].sort()])}`
}

// 流式正文按全文解析，但只有图表目标段落需要换算规范化后的行号。
function paragraphEndLine(source: string, target: number): number | undefined {
  let start = 0
  let index = 0
  const locate = (end: number) => {
    const paragraph = source.slice(start, end).trimEnd()
    if (!paragraph) return
    index++
    if (index !== target) return
    const prefix = stripLegacySavedConditions(
      normalizeAssistantParagraphs(source.slice(0, start + paragraph.length)),
    )
    return prefix.split("\n").length
  }
  for (const separator of source.matchAll(/\n\s*\n/g)) {
    const line = locate(separator.index)
    if (line !== undefined) return line
    start = separator.index + separator[0].length
  }
  return locate(source.length)
}

function prepareText(source: string, changes: ReportChange[]) {
  const normalized = source.replace(/\r\n?/g, "\n")
  const tokens = parseAssistantMarkdown(normalized)
  annotateReportChanges(source, tokens, changes)
  const blocks: MarkdownBlock[] = []
  tokens.forEach((token, index) => {
    if (token.level !== 0 || token.nesting === -1 || !token.map) return
    const previous = blocks[blocks.length - 1]
    if (previous) previous.endToken = index
    blocks.push({
      tag: token.type === "fence" || token.type === "code_block" ? "pre" : token.tag,
      startLine: token.map[0],
      startToken: index,
      endToken: tokens.length,
    })
  })
  return {
    tokens,
    blocks,
    normalized,
    charts: new Map<number, BusinessReportChart[]>(),
  }
}

function contentParts(text: ReturnType<typeof prepareText>, section: string): ReportPart[] {
  const parts: ReportPart[] = []
  for (const block of text.blocks) {
    parts.push({
      kind: "markdown",
      key: `${section}:block:${block.startLine}`,
      block: block.tag,
      tokens: text.tokens.slice(block.startToken, block.endToken),
    })
    for (const chart of text.charts.get(block.endToken) ?? [])
      parts.push({ kind: "chart", key: reportChartKey(chart), chart })
  }
  return parts
}

/** 按完整 Markdown 的顶层块插图，保留跨段引用链接、列表和代码块。 */
export function layoutReportCharts(
  report: Pick<AnalysisReportView, "summary" | "sections" | "charts" | "changes" | "lineage">,
) {
  const changes = Array.isArray(report.changes) ? report.changes.filter(Boolean) : []
  const summary = prepareText(report.summary, changes.filter((change) => change.section_index === undefined))
  const sections = report.sections.map((section, index) =>
    prepareText(section.text, changes.filter((change) => change.section_index === index)),
  )
  function anchor(text: ReturnType<typeof prepareText> | undefined, paragraph: unknown) {
    if (!text || typeof paragraph !== "number" || !Number.isInteger(paragraph) || paragraph < 1) return
    const endLine = paragraphEndLine(text.normalized, paragraph)
    if (endLine === undefined) return
    // 段落可能属于列表、表格或代码块，图表只放在完整块后。
    let block: MarkdownBlock | undefined
    for (const candidate of text.blocks) {
      if (candidate.startLine >= endLine) break
      block = candidate
    }
    return block
  }
  const trailingCharts: BusinessReportChart[] = []
  const seen = new Set<string>()
  for (const chart of report.charts ?? []) {
    const key = reportChartKey(chart)
    if (seen.has(key)) continue
    seen.add(key)
    const placement: unknown = chart.placement
    if (
      !placement ||
      typeof placement !== "object" ||
      Array.isArray(placement) ||
      !("after_paragraph" in placement)
    ) {
      trailingCharts.push(chart)
      continue
    }
    const sectionIndex = "section_index" in placement ? placement.section_index : undefined
    const text =
      sectionIndex === undefined
        ? summary
        : typeof sectionIndex === "number" && Number.isInteger(sectionIndex) && sectionIndex >= 0
          ? sections[sectionIndex]
          : undefined
    const block = anchor(text, placement.after_paragraph)
    if (!text || !block) {
      trailingCharts.push(chart)
      continue
    }
    const charts = text.charts.get(block.endToken) ?? []
    charts.push(chart)
    text.charts.set(block.endToken, charts)
  }
  const parts = contentParts(summary, "summary")
  if (report.lineage) {
    const placement = "placement" in report.lineage ? report.lineage.placement : undefined
    const block = placement && typeof placement === "object" && "after_paragraph" in placement
      ? anchor(summary, placement.after_paragraph) : undefined
    const index = block ? parts.findIndex(part => part.key === `summary:block:${block.startLine}`) : -1
    parts.splice(index < 0 ? parts.length : index + 1, 0, { kind: "lineage", key: "lineage" })
  }
  return {
    summary: parts,
    sections: sections.map((text, index) => contentParts(text, `section:${index}`)),
    trailingCharts,
  }
}

function sameRenderedTokens(previous: Token[] | null, next: Token[] | null): boolean {
  if (previous === next) return true
  if (!previous || !next || previous.length !== next.length) return false
  return next.every((token, index) => {
    const old = previous[index]!
    return old.type === token.type && old.tag === token.tag && old.nesting === token.nesting
      && old.content === token.content && old.info === token.info && old.hidden === token.hidden
      && (old.attrs === token.attrs || JSON.stringify(old.attrs) === JSON.stringify(token.attrs))
      && (old.meta === token.meta || JSON.stringify(old.meta) === JSON.stringify(token.meta))
      && sameRenderedTokens(old.children, token.children)
  })
}

// 累计正文仍整篇解析，跨段链接和终稿标记可更新；仅复用上一帧中渲染内容相同的块。
export function reuseUnchangedMarkdown(next: ReportPart[], previous?: ReportPart[]): ReportPart[] {
  if (!previous?.length) return next
  const byKey = new Map(previous.map(part => [part.key, part]))
  return next.map(part => {
    const old = byKey.get(part.key)
    return old?.kind === "markdown" && part.kind === "markdown" && sameRenderedTokens(old.tokens, part.tokens)
      ? old : part
  })
}
