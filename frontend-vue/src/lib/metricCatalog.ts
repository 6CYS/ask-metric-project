import type { MetricItem } from "@/types/api"

const collator = new Intl.Collator("zh-CN", { numeric: true })
const normalize = (value: string) => value.trim().toLowerCase()

export function catalogKind(metric: MetricItem) {
  const source = metric.source_metric_code?.trim()
  if (!source) return "未标明"
  return source === metric.metric_code ? "基础指标" : "衍生指标"
}

export function baseLabel(metric: MetricItem) {
  return metric.base_name?.trim() || metric.metric_name || metric.metric_code
}

export function indexMetricCatalog(items: MetricItem[]) {
  const byCode = new Map(items.map((m) => [m.metric_code, m]))
  const groups = new Map<string, MetricItem[]>()
  const bases = items.filter((m) => catalogKind(m) === "基础指标")
  for (const base of bases) groups.set(base.metric_code, [])
  for (const item of items) {
    const source = item.source_metric_code?.trim()
    if (source && source !== item.metric_code) groups.get(source)?.push(item)
  }
  const groupName = (m: MetricItem) => {
    const owner = byCode.get(m.source_metric_code?.trim() || "")
    return (owner && baseLabel(owner)) || m.base_name || m.metric_name || m.metric_code
  }
  const order = (a: MetricItem, b: MetricItem) =>
    collator.compare(groupName(a), groupName(b)) ||
    collator.compare(
      a.source_metric_code || a.metric_code,
      b.source_metric_code || b.metric_code,
    ) ||
    Number(catalogKind(b) === "基础指标") - Number(catalogKind(a) === "基础指标") ||
    collator.compare(a.metric_name, b.metric_name) ||
    collator.compare(a.metric_code, b.metric_code)
  return { byCode, bases: bases.sort(order), groups, all: items.slice().sort(order) }
}

type CatalogIndex = ReturnType<typeof indexMetricCatalog>

export function catalogOwner(metric: MetricItem, index: Pick<CatalogIndex, "byCode">) {
  const source = metric.source_metric_code?.trim()
  const owner = source ? index.byCode.get(source) : undefined
  return owner && catalogKind(owner) === "基础指标" ? owner : undefined
}

function matches(fields: (string | null | undefined)[], words: string[]) {
  const text = fields.join(" ").toLowerCase()
  return words.every((word) => text.includes(word))
}

export function searchAllMetrics(index: CatalogIndex, search: string) {
  const key = normalize(search)
  if (!key) return index.all
  const terms = key.split(/\s+/)
  const exactNames: MetricItem[] = [],
    partial: MetricItem[] = [],
    exactCodes: MetricItem[] = []
  for (const m of index.all) {
    if (normalize(m.metric_code) === key) exactCodes.push(m)
    else if (normalize(m.metric_name) === key) exactNames.push(m)
    else if (matches([m.metric_name, m.metric_code], terms)) partial.push(m)
  }
  return exactCodes.length ? exactCodes : [...exactNames, ...partial]
}

export function searchBaseMetrics(index: CatalogIndex, search: string) {
  const key = normalize(search)
  // 业务资料偶尔带“机构”前缀，名称搜索兼容这一写法，口径仍按实际输入逐字匹配。
  const nameKey = key.length > 2 && key.startsWith("机构") ? key.slice(2) : key
  const words = nameKey.split(/\s+/)
  const literalTerms = key.split(/\s+/)
  return index.bases
    .flatMap((base) => {
      const allChildren = index.groups.get(base.metric_code) || []
      const names = [base.metric_name, base.metric_code, baseLabel(base)]
      const exactBase = names.some((name) => normalize(name) === nameKey)
      const nameMatch = !!key && matches(names, words)
      const aliasMatch =
        key && !nameMatch ? base.synonyms.find((s) => matches([s], words)) : undefined
      const baseMatch = nameMatch || Boolean(aliasMatch)
      const children = key
        ? allChildren.filter((m) => matches([m.metric_name, m.metric_code, m.value_basis], words))
        : []
      const exactChild = children.find((m) =>
        [m.metric_code, m.metric_name].some((name) => normalize(name) === nameKey),
      )
      const definition = base.description || ""
      const definitionMatch =
        !!key &&
        literalTerms.some((w) => definition.toLowerCase().includes(w)) &&
        matches([...names, definition], literalTerms)
      if (key && !baseMatch && !children.length && !definitionMatch) return []
      if (children.length) {
        children.sort(
          (a, b) =>
            Number(b === exactChild) - Number(a === exactChild) ||
            (a.value_basis?.length || 0) - (b.value_basis?.length || 0) ||
            collator.compare(a.metric_name, b.metric_name) ||
            collator.compare(a.metric_code, b.metric_code),
        )
      }
      const rank = exactBase ? 0 : exactChild ? 1 : baseMatch ? 2 : children.length ? 3 : 4
      return [
        {
          base,
          children,
          childCount: allChildren.length,
          exactBase,
          exactChild,
          baseMatch,
          aliasMatch,
          definitionMatch,
          rank,
        },
      ]
    })
    .sort((a, b) => a.rank - b.rank)
}

export function definitionExcerpt(text: string, search: string) {
  if (text.length <= 85 || !search.trim()) return text
  const words = normalize(search).split(/\s+/)
  // 保留整句及并列项中的否定和范围限定；跨句命中用省略号标记省略部分。
  const sentences = text.match(/[^。；！？]+[。；！？]*|[。；！？]+/g) || [text]
  let excerpt = ""
  let skipped = false
  for (const sentence of sentences) {
    if (words.some((w) => sentence.toLowerCase().includes(w))) {
      excerpt += (skipped ? "…" : "") + sentence
      skipped = false
    } else skipped = true
  }
  return excerpt ? excerpt + (skipped ? "…" : "") : text
}

export function highlightParts(value: string, query: string) {
  const words = normalize(query)
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  const parts: { text: string; match: boolean }[] = []
  const lower = value.toLowerCase()
  let offset = 0
  while (offset < value.length) {
    let first = value.length
    let length = 0
    for (const word of words) {
      const position = lower.indexOf(word, offset)
      if (position >= 0 && position < first) {
        first = position
        length = word.length
      }
    }
    if (first > offset) parts.push({ text: value.slice(offset, first), match: false })
    if (!length) break
    parts.push({ text: value.slice(first, first + length), match: true })
    offset = first + length
  }
  return parts
}
