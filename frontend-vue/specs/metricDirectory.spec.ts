import {
  createSSRApp,
  h,
  nextTick,
  shallowRef,
  type Component,
  type ComponentPublicInstance,
} from "vue"
import { renderToString } from "vue/server-renderer"
import MetricCatalogDirectory from "../src/components/metrics/MetricCatalogDirectory.vue"
import MetricDerivationsPanel from "../src/components/metrics/MetricDerivationsPanel.vue"
import { describe, expect, it } from "vitest"
import { useMetricDirectory } from "../src/composables/useMetricDirectory"
import {
  catalogKind,
  catalogOwner,
  definitionExcerpt,
  highlightParts,
  indexMetricCatalog,
  searchAllMetrics,
  searchBaseMetrics,
} from "../src/lib/metricCatalog"
import type { MetricItem } from "../src/types/api"

function metric(code: string, overrides: Partial<MetricItem> = {}): MetricItem {
  return {
    metric_code: code,
    metric_name: "指标" + code,
    source_metric_code: code,
    base_name: "指标" + code,
    description: "",
    metric_explanation: "",
    synonyms: [],
    enabled: true,
    ...overrides,
  }
}

describe("指标目录", () => {
  it.each(["base", "all"] as const)("在 %s 目录显示指标自身的单位", async (initialView) => {
    const items = [
      metric("B", { unit: "元" }),
      metric("D", { source_metric_code: "B", unit: "%" }),
      metric("N", { source_metric_code: "B", unit: null }),
    ]
    const html = await renderToString(
      createSSRApp(MetricCatalogDirectory as Component, { items, initialView }),
    )
    expect(html).toContain(">指标单位</th>")
    expect(html).toContain(">元</td>")
    if (initialView === "all") {
      expect(html).toContain(">%</td>")
      expect(html).toContain(">未维护</td>")
    }
  })

  it("基础目录为空时管理员仍可新增指标", async () => {
    const html = await renderToString(
      createSSRApp(MetricCatalogDirectory as Component, { items: [], canManage: true }),
    )
    expect(html).toContain("暂无基础指标")
    expect(html).toContain("新增指标")
  })

  it.each(["base", "all"] as const)(
    "在 %s 列表按权限提供新增和每行编辑入口",
    async (initialView) => {
      const items = [
        metric("B", { base_name: "同名指标", metric_name: "同名指标" }),
        metric("D", { source_metric_code: "B", metric_name: "同名指标" }),
      ]
      for (const canManage of [true, false]) {
        const html = await renderToString(
          createSSRApp(MetricCatalogDirectory as Component, { items, initialView, canManage }),
        )
        expect(html.includes("新增指标")).toBe(canManage)
        const editButtons = [...html.matchAll(/<button\b[^>]*aria-label="编辑同名指标"[^>]*>/g)]
        const expected = initialView === "base" ? ["edit-base-B"] : ["edit-flat-B", "edit-flat-D"]
        expect(editButtons).toHaveLength(canManage ? expected.length : 0)
        if (canManage) {
          for (const key of expected) {
            expect(editButtons.some(([tag]) => tag.includes(`data-focus="${key}"`))).toBe(true)
          }
        }
      }
    },
  )

  it("全量详情刷新后从全量目录恢复", async () => {
    const html = await renderToString(
      createSSRApp(MetricCatalogDirectory as Component, {
        items: [metric("D", { source_metric_code: "B" })],
        initialView: "all",
      }),
    )
    expect(html).toContain('data-focus="flat-D"')
  })

  it.each([true, false])(
    "新增完成后按正式编号显示在全量列表，新增按钮受管理权限限制（%s）",
    async (canManage) => {
      const items = [
        metric("BASE"),
        metric("NEW", { source_metric_code: null }),
        metric("NEW_SUFFIX"),
      ]
      const app = createSSRApp({ render: () => h(MetricCatalogDirectory, { items, canManage }) })
      app.mixin({
        async serverPrefetch(this: ComponentPublicInstance) {
          if (this.$.type !== MetricCatalogDirectory) return
          const directory = this.$.exposed as { showCreatedMetric(code: string): Promise<void> }
          await directory.showCreatedMetric("NEW")
        },
      })
      const html = await renderToString(app)
      expect(html).toContain('value="NEW"')
      expect(html).toContain('data-focus="flat-NEW"')
      expect(html).not.toContain('data-focus="flat-NEW_SUFFIX"')
      expect(html).toContain("未标明")
      expect(html.includes("新增")).toBe(canManage)
    },
  )

  it("万条指标按页展示，两种目录各自记住页码，清空搜索后返回第 1 页", () => {
    const items = Array.from({ length: 10000 }, (_, i) => metric("M" + i))
    items[9876] = metric("M9876", {
      metric_name: "个人存款余额当日数",
      base_name: "个人存款余额",
      synonyms: ["储蓄"],
    })
    const state = useMetricDirectory(shallowRef(items))
    expect(state.visibleBases.value).toHaveLength(10)
    expect(state.totalPages.value).toBe(1000)
    state.page.value = 3
    state.view.value = "all"
    expect(state.page.value).toBe(1)
    state.page.value = 9
    state.view.value = "base"
    expect(state.page.value).toBe(3)
    for (const q of ["m9876", "个人存款余额", "储蓄"]) {
      state.search.value = q
      expect(state.visibleBases.value.map((r) => r.base.metric_code)).toEqual(["M9876"])
    }
    state.search.value = ""
    expect(state.page.value).toBe(1)
  })

  it("基础搜索同时看衍生和业务口径，精确名称、衍生、纯口径依次显示并保留原文", () => {
    const prefix = "这里是统计部门提供的其他说明。".repeat(8)
    const phrase = "统计对象包含个人客户，不包含个体工商户、企业客户。"
    const negative = metric("N", { description: prefix + phrase })
    const derived = metric("D_Y", {
      metric_name: "个体工商户较年初",
      source_metric_code: "D",
      value_basis: "较年初",
    })
    const index = indexMetricCatalog([
      negative,
      derived,
      metric("D"),
      metric("B", { metric_name: "个体工商户" }),
    ])
    const rows = searchBaseMetrics(index, "个体工商户")
    expect(rows.map((r) => r.base.metric_code)).toEqual(["B", "D", "N"])
    expect(rows[1]?.children).toEqual([derived])
    expect(rows[2]?.children).toHaveLength(0)
    expect(rows[2]?.definitionMatch).toBe(true)
    expect(definitionExcerpt(negative.description, "个体工商户")).toBe("…" + phrase)
    const parts = highlightParts(phrase, "个体工商户")
    expect(parts.filter((p) => p.match).map((p) => p.text)).toEqual(["个体工商户"])
    expect(parts.map((p) => p.text).join("")).toBe(phrase)
    expect(searchBaseMetrics(index, "D_Y")[0]?.exactChild).toBe(derived)
  })

  it("全量只查正式名称或编号，精确编号排除相同前缀，保留同名的不同记录", () => {
    const items = [
      metric("A", { metric_name: "净利润", synonyms: ["利润别称"] }),
      metric("A_Y", { source_metric_code: "A", metric_name: "净利润较年初" }),
      metric("Z", { metric_name: "净利润", description: "口径专用词" }),
    ]
    const index = indexMetricCatalog(items)
    const find = (q: string) => searchAllMetrics(index, q).map((m) => m.metric_code)
    expect(find("a")).toEqual(["A"])
    expect(find("净利润")).toEqual(["A", "Z", "A_Y"])
    expect(find("口径专用词")).toEqual([])
    expect(find("利润别称")).toEqual([])
  })

  it("显示范围控制基础、衍生和跳转所有者，来源缺失的历史指标留在全部", () => {
    const base = metric("B", { enabled: false })
    const derived = metric("C", { source_metric_code: "B", value_basis: "当日数排名" })
    const legacy = metric("L", { source_metric_code: null, value_basis: "当日数" })
    const missing = metric("M", { source_metric_code: "GONE" })
    const state = useMetricDirectory(shallowRef([base, derived, legacy, missing]))
    expect(state.index.value.bases).toHaveLength(0)
    expect(state.index.value.all).toHaveLength(3)
    expect(catalogOwner(derived, state.index.value)).toBeUndefined()
    expect(catalogOwner(missing, state.index.value)).toBeUndefined()
    expect(catalogKind(legacy)).toBe("未标明")
    expect(catalogKind(derived)).toBe("衍生指标")
    state.scope.value = "all"
    expect(catalogOwner(derived, state.index.value)).toEqual(base)
    expect(state.index.value.groups.get("B")).toEqual([derived])
  })

  it("刷新后显示新增指标和数据变更，删除末页记录时回到有效页", async () => {
    const items = shallowRef(Array.from({ length: 11 }, (_, i) => metric("M" + i)))
    const state = useMetricDirectory(items)
    state.page.value = 2
    items.value = items.value.slice(0, 5)
    await nextTick()
    expect(state.page.value).toBe(1)
    items.value = [...items.value, metric("NEW", { description: "新口径" })]
    state.search.value = "新口径"
    expect(state.visibleBases.value.map((r) => r.base.metric_code)).toEqual(["NEW"])
    expect(state.onlyDefinitions.value).toBe(true)
    expect(state.stats.value).toBe("匹配 1 个基础指标 · 1 项口径含关键词")
  })
})

it("从衍生指标定义返回时恢复搜索、选中项及页码，数据缩减时裁剪到有效页", async () => {
  const records = Array.from({ length: 20 }, (_, i) =>
    metric("D" + String(i + 1).padStart(2, "0"), {
      metric_name: "存款收息" + (i + 1),
      source_metric_code: "BASE",
      value_basis: "当日数排名",
    }),
  )
  const render = (items: MetricItem[], initialPage: number) =>
    renderToString(
      createSSRApp({
        render: () =>
          h(MetricDerivationsPanel, {
            items,
            initialCode: "D18",
            initialQuery: "收息",
            initialPage,
            busy: false,
          }),
      }),
    )
  const full = await render(records, 3)
  expect(full).toContain('value="收息"')
  expect(full.slice(0, full.indexOf("<table"))).toContain("D18")
  expect(full.slice(full.indexOf("<table"))).toContain("D17")
  expect(full.slice(full.indexOf("<table"))).not.toContain("D16")
  const short = await render(records.slice(0, 12), 3)
  expect(short.slice(short.indexOf("<table"))).toContain("D09")
  expect(short.slice(short.indexOf("<table"))).not.toContain("D08")
})
