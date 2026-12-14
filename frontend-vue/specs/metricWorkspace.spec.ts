import { createSSRApp, proxyRefs, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter, type LocationQueryRaw } from "vue-router"
import { afterEach, expect, it, vi } from "vitest"
import * as api from "../src/lib/api"
import { useAuth } from "../src/composables/useAuth"
import MetricCatalogDirectory from "../src/components/metrics/MetricCatalogDirectory.vue"
import type { MetricItem } from "../src/types/api"
import MetricsView from "../src/views/MetricsView.vue"

const base: MetricItem = {
  metric_code: "DEP",
  source_metric_code: "DEP",
  metric_name: "个人存款余额当日数",
  base_name: "个人存款余额",
  unit: "元",
  value_basis: "当日数",
  description: "基础指标专属口径",
  metric_explanation: "",
  synonyms: [],
  enabled: true,
}
const growth: MetricItem = {
  ...base,
  metric_code: "DEP_YOY",
  unit: "%",
  metric_name: "个人存款余额较同期增幅",
  value_basis: "较同期增幅",
  description: "",
}

type Directory = { view: string; search: string }
type Workspace = {
  resource: { load(): Promise<boolean> }
  directory: Directory
  selectedMetric: MetricItem
  inspectMetric(code: string, tab: string): Promise<void>
  returnToMetric(): Promise<void>
  openEditDialog(metric: MetricItem): void
  form: { metricCode: string; metricName: string; description: string; unit: string }
  submitForm(): Promise<void>
  toggleEnabled(metric: MetricItem): Promise<void>
  disablingMetric: MetricItem | null
  closeDisable(): void
  confirmDisable(): Promise<void>
  exportCatalog(): void
}

async function renderWorkspace(query: LocationQueryRaw, items = [base, growth]) {
  vi.spyOn(api, "listMetrics").mockResolvedValue({ items })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: MetricsView as Component }],
  })
  await router.push({ path: "/metrics", query })
  const app = createSSRApp(MetricsView as Component).use(router)
  let workspace: Workspace | undefined
  let emitDirectory: ComponentPublicInstance["$emit"] | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (
        this.$.type.__file === (MetricCatalogDirectory as { __file: string }).__file &&
        this.$.exposed &&
        workspace
      ) {
        // SSR 不挂载模板 ref，接入目录组件实际 expose 的实例。
        workspace.directory = proxyRefs(this.$.exposed) as Directory
        emitDirectory = this.$emit
      }
    },
    async serverPrefetch(this: ComponentPublicInstance) {
      // SSR 不运行 mounted，按页面实际加载流程读取目录。
      if (this.$.type.__file === (MetricsView as { __file: string }).__file) {
        workspace = Reflect.get(this.$, "setupState") as Workspace
        await workspace.resource.load()
      }
    },
  })
  const html = await renderToString(app)
  if (!workspace || !emitDirectory) throw new Error("指标管理未渲染")
  return { html, workspace, router, emitDirectory }
}

async function renderDetail(query: LocationQueryRaw, items = [base, growth]) {
  const { html } = await renderWorkspace(query, items)
  const article = html.match(
    /<article\b[^>]*aria-label="当前指标工作区"[^>]*>([\s\S]*?)<\/article>/,
  )?.[1]
  if (!article) throw new Error("指标详情未渲染")
  const text = (markup: string) => markup.replace(/<[^>]+>/g, "").trim()
  return {
    title: text(article.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/)?.[1] || ""),
    body: text(article),
    buttons: [...article.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1]!)),
  }
}

async function loginAdmin() {
  vi.spyOn(api, "ssoLoginUser").mockResolvedValue({
    user: {
      id: "1",
      username: "admin",
      display_name: "管理员",
      org_code: "HQ",
      org_name: "总行",
      role_code: "SYSTEM_ADMIN",
    },
    access_token: "unit-test",
    token_type: "bearer",
    expires_in: 60,
  })
  await useAuth().loginWithSso("unit-test")
}

afterEach(() => {
  useAuth().clearAuth()
  vi.restoreAllMocks()
})

it("同一编号在正式记录和基础分组中分别显示各自名称", async () => {
  expect((await renderDetail({ metric: "DEP", record: "1" })).title).toBe("个人存款余额当日数")
  expect((await renderDetail({ metric: "DEP" })).title).toBe("个人存款余额")
})

it("衍生详情读取本条编号、取值方式及口径，并提供所属基础入口", async () => {
  const detail = await renderDetail({ metric: "DEP_YOY" })
  expect(detail.title).toBe("个人存款余额较同期增幅")
  expect(detail.body).toContain("DEP_YOY")
  expect(detail.body).toContain("指标单位 %")
  expect(detail.body).toContain("取值方式")
  expect(detail.buttons).toContain("个人存款余额")
  expect(detail.body).not.toContain(base.description)
  const withDefinition = await renderDetail({ metric: "DEP_YOY" }, [
    base,
    { ...growth, description: "本条增长口径" },
  ])
  expect(withDefinition.body).toContain("本条增长口径")
})

it("基础记录缺失或未启用时，衍生详情仍能读且不提供无效跳转", async () => {
  for (const items of [[growth], [growth, { ...base, enabled: false }]]) {
    const detail = await renderDetail({ metric: "DEP_YOY" }, items)
    expect(detail.title).toBe(growth.metric_name)
    expect(detail.buttons).not.toContain("个人存款余额")
  }
})

it("从全量衍生详情访问所属基础定义，再返回原正式记录", async () => {
  const { workspace, router } = await renderWorkspace({ metric: "DEP_YOY", record: "1" })
  await workspace.inspectMetric("DEP", "info")
  expect(router.currentRoute.value.query).toEqual({ metric: "DEP" })
  await workspace.returnToMetric()
  expect(router.currentRoute.value.query).toEqual({ metric: "DEP_YOY", record: "1" })
})

it.each(["base", "all"])("从 %s 列表新增后，在全量目录定位已保存编号", async (view) => {
  await loginAdmin()
  const items = [base, growth]
  vi.spyOn(api, "createMetric").mockImplementation((payload) => {
    items.push(payload)
    return Promise.resolve(payload)
  })
  const { workspace, router, emitDirectory } = await renderWorkspace({}, items)
  workspace.directory.view = view
  workspace.directory.search = "上一轮搜索"
  emitDirectory("create")
  Object.assign(workspace.form, { metricCode: "NEW", metricName: "新增指标", unit: " 万元 " })
  await workspace.submitForm()
  expect(router.currentRoute.value.query.metric).toBeUndefined()
  expect(workspace.directory.view).toBe("all")
  expect(workspace.directory.search).toBe("NEW")
  expect(items.find((item) => item.metric_code === "NEW")?.unit).toBe("万元")
})

it.each([
  ["base", base, "万元"],
  ["all", growth, "百分比"],
] as const)("从 %s 列表编辑选中行并保留当前搜索", async (view, selected, unit) => {
  await loginAdmin()
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(selected)
  const { workspace, router, emitDirectory } = await renderWorkspace({})
  workspace.directory.view = view
  workspace.directory.search = "个人存款"
  emitDirectory("edit", selected)
  expect(workspace.form.metricCode).toBe(selected.metric_code)
  expect(workspace.form.unit).toBe(selected.unit)
  workspace.form.unit = ` ${unit} `
  await workspace.submitForm()
  expect(update).toHaveBeenCalledExactlyOnceWith(
    selected.metric_code,
    expect.objectContaining({ metric_code: selected.metric_code, unit }),
  )
  expect(router.currentRoute.value.query.metric).toBeUndefined()
  expect(workspace.directory.view).toBe(view)
  expect(workspace.directory.search).toBe("个人存款")
})

it("只改单位时保留含逗号的完整同义词", async () => {
  await loginAdmin()
  const metric = { ...base, synonyms: ["余额,含本金", "余额，含应计利息"] }
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(metric)
  const { workspace, emitDirectory } = await renderWorkspace({}, [metric])
  emitDirectory("edit", metric)
  workspace.form.unit = "万元"
  await workspace.submitForm()
  expect(update).toHaveBeenCalledExactlyOnceWith(
    metric.metric_code,
    expect.objectContaining({ unit: "万元", synonyms: metric.synonyms }),
  )
})

it("编辑衍生记录只提交本条编号和口径", async () => {
  await loginAdmin()
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(growth)
  const { workspace, router } = await renderWorkspace({ metric: "DEP_YOY", record: "1" })
  workspace.openEditDialog(workspace.selectedMetric)
  expect(workspace.form.metricName).toBe(growth.metric_name)
  expect(workspace.form.unit).toBe("%")
  workspace.form.unit = ""
  expect(workspace.form.description).toBe("")
  workspace.form.description = "修订的增长口径"
  await workspace.submitForm()
  expect(update).toHaveBeenCalledExactlyOnceWith(
    "DEP_YOY",
    expect.objectContaining({
      metric_code: "DEP_YOY",
      metric_name: growth.metric_name,
      description: "修订的增长口径",
      unit: null,
    }),
  )
  expect(router.currentRoute.value.query.metric).toBe("DEP_YOY")
})

it("指标目录只向管理员提供完整导出，保留衍生归属和停用记录", async () => {
  const download = vi.spyOn(api, "downloadBlob").mockImplementation(() => {})
  const visitor = await renderWorkspace({})
  expect(visitor.html).not.toContain("导出全部定义与衍生指标")
  visitor.workspace.exportCatalog()
  expect(download).not.toHaveBeenCalled()
  await loginAdmin()
  const items = [base, { ...growth, enabled: false }]
  const admin = await renderWorkspace({ metric: base.metric_code }, items)
  expect(admin.html).toContain("导出全部定义与衍生指标")
  admin.workspace.exportCatalog()
  expect(download).toHaveBeenCalledOnce()
  const blob = download.mock.calls[0]?.[0]
  if (!blob) throw new Error("未生成指标目录")
  expect(JSON.parse(await blob.text())).toEqual({ format: "ask-metric.metric-catalog.v1", items })
})

it("指标停用先确认，取消不提交，确认只更新启停状态", async () => {
  await loginAdmin()
  const disable = vi.spyOn(api, "deleteMetric").mockResolvedValue(undefined)
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(base)
  const { workspace, html } = await renderWorkspace({ metric: base.metric_code })
  expect(html).not.toContain("删除指标")
  await workspace.toggleEnabled(base)
  expect(workspace.disablingMetric?.metric_code).toBe(base.metric_code)
  workspace.closeDisable()
  expect(disable).not.toHaveBeenCalled()
  await workspace.toggleEnabled(base)
  await Promise.all([workspace.confirmDisable(), workspace.confirmDisable()])
  expect(disable).toHaveBeenCalledExactlyOnceWith(base.metric_code)
  expect(workspace.disablingMetric).toBeNull()
  expect(update).not.toHaveBeenCalled()
})

it("停用已成功但列表刷新失败，禁止旧快照编辑与再次写入，重读成功后恢复", async () => {
  await loginAdmin()
  const disable = vi.spyOn(api, "deleteMetric").mockResolvedValue(undefined)
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(base)
  const { workspace } = await renderWorkspace({ metric: base.metric_code })
  vi.mocked(api.listMetrics).mockRejectedValueOnce(new Error("读取失败"))
  await workspace.toggleEnabled(base)
  await workspace.confirmDisable()
  expect(disable).toHaveBeenCalledTimes(1)
  workspace.openEditDialog(base)
  expect(workspace.form.metricCode).toBe("")
  Object.assign(workspace.form, { metricCode: base.metric_code, metricName: base.metric_name })
  await workspace.submitForm()
  await workspace.toggleEnabled(base)
  expect(workspace.disablingMetric).toBeNull()
  expect(update).not.toHaveBeenCalled()
  const disabled = { ...base, enabled: false }
  vi.mocked(api.listMetrics).mockResolvedValueOnce({ items: [disabled] })
  await workspace.resource.load()
  workspace.openEditDialog(disabled)
  await workspace.submitForm()
  expect(update).toHaveBeenCalledWith(base.metric_code, expect.objectContaining({ enabled: false }))
})
