import { computed, reactive, ref, watch, type Ref } from "vue"
import { indexMetricCatalog, searchAllMetrics, searchBaseMetrics } from "@/lib/metricCatalog"
import type { MetricItem } from "@/types/api"

export function useMetricDirectory(items: Ref<MetricItem[]>) {
  const view = ref<"base" | "all">("base")
  const search = ref("")
  const scope = ref<"enabled" | "all">("enabled")
  const pageSize = 10
  const pages = reactive({ base: 1, all: 1 })
  const index = computed(() =>
    indexMetricCatalog(items.value.filter((m) => scope.value === "all" || m.enabled)),
  )
  const bases = computed(() => searchBaseMetrics(index.value, search.value))
  const all = computed(() => searchAllMetrics(index.value, search.value))
  const total = computed(() => (view.value === "base" ? bases.value.length : all.value.length))
  const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))
  const page = computed({
    get: () => Math.min(pages[view.value], totalPages.value),
    set: (value: number) => {
      pages[view.value] = Math.max(1, Math.min(totalPages.value, value))
    },
  })
  watch(
    [search, scope],
    () => {
      pages.base = pages.all = 1
    },
    { flush: "sync" },
  )
  watch([view, totalPages], () => {
    pages[view.value] = page.value
  })
  const pageStart = computed(() => (page.value - 1) * pageSize)
  const visibleBases = computed(() =>
    bases.value.slice(pageStart.value, pageStart.value + pageSize),
  )
  const visibleAll = computed(() => all.value.slice(pageStart.value, pageStart.value + pageSize))
  const onlyDefinitions = computed(
    () =>
      !!search.value.trim() &&
      bases.value.length > 0 &&
      bases.value.every((r) => r.definitionMatch && !r.baseMatch && !r.children.length),
  )
  const stats = computed(() => {
    if (!search.value.trim()) return ""
    if (view.value === "all") return "匹配 " + total.value.toLocaleString("zh-CN") + " 个指标"
    const counts = ["匹配 " + total.value.toLocaleString("zh-CN") + " 个基础指标"]
    const definitions = bases.value.filter((r) => r.definitionMatch).length
    const derived = bases.value.reduce((n, r) => n + r.children.length, 0)
    if (definitions) counts.push(definitions.toLocaleString("zh-CN") + " 项口径含关键词")
    if (derived) counts.push(derived.toLocaleString("zh-CN") + " 个衍生指标匹配")
    return counts.join(" · ")
  })
  return {
    view,
    search,
    scope,
    page,
    pageSize,
    index,
    visibleBases,
    visibleAll,
    total,
    totalPages,
    stats,
    onlyDefinitions,
  }
}
