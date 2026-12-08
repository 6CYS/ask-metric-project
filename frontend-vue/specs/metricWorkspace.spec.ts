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
  value_basis: "当日数",
  description: "基础指标专属口径",
  metric_explanation: "",
  synonyms: [],
  enabled: true,
}
const growth: MetricItem = {
  ...base,
  metric_code: "DEP_YOY",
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
  openCreateDialog(): void
  openEditDialog(metric: MetricItem): void
  form: { metricCode: string; metricName: string; description: string }
  submitForm(): Promise<void>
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
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (
        this.$.type.__file === (MetricCatalogDirectory as { __file: string }).__file &&
        this.$.exposed &&
        workspace
      ) {
        // SSR 不挂载模板 ref，接入目录组件实际 expose 的实例。
        workspace.directory = proxyRefs(this.$.exposed) as Directory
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
  if (!workspace) throw new Error("指标管理未渲染")
  return { html, workspace, router }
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

it("新增后仍在全量目录，搜索已保存编号", async () => {
  await loginAdmin()
  const items = [base, growth]
  vi.spyOn(api, "createMetric").mockImplementation((payload) => {
    items.push(payload)
    return Promise.resolve(payload)
  })
  const { workspace, router } = await renderWorkspace({}, items)
  workspace.directory.view = "all"
  workspace.directory.search = "上一轮搜索"
  workspace.openCreateDialog()
  Object.assign(workspace.form, { metricCode: "NEW", metricName: "新增指标" })
  await workspace.submitForm()
  expect(router.currentRoute.value.query.metric).toBeUndefined()
  expect(workspace.directory.view).toBe("all")
  expect(workspace.directory.search).toBe("NEW")
})

it("编辑衍生记录只提交本条编号和口径", async () => {
  await loginAdmin()
  const update = vi.spyOn(api, "updateMetric").mockResolvedValue(growth)
  const { workspace, router } = await renderWorkspace({ metric: "DEP_YOY", record: "1" })
  workspace.openEditDialog(workspace.selectedMetric)
  expect(workspace.form.metricName).toBe(growth.metric_name)
  expect(workspace.form.description).toBe("")
  workspace.form.description = "修订的增长口径"
  await workspace.submitForm()
  expect(update).toHaveBeenCalledExactlyOnceWith(
    "DEP_YOY",
    expect.objectContaining({
      metric_code: "DEP_YOY",
      metric_name: growth.metric_name,
      description: "修订的增长口径",
    }),
  )
  expect(router.currentRoute.value.query.metric).toBe("DEP_YOY")
})
