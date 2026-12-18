import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter } from "vue-router"
import { afterEach, expect, it, vi } from "vitest"
import * as api from "../src/lib/api"
import { useAuth } from "../src/composables/useAuth"
import type { DatasetItem, OrgItem } from "../src/types/api"
import DatasetsView from "../src/views/DatasetsView.vue"
import OrgsView from "../src/views/OrgsView.vue"
import ConfirmDialog from "../src/components/ui/ConfirmDialog.vue"

const dataset: DatasetItem = {
  id: 21,
  name: "隔离测试",
  datasource_type: "mysql",
  schema_name: "schema",
  table_name: "facts",
  dialect: "mysql",
  enabled: true,
}
const org: OrgItem = {
  org_code: "ROOT",
  org_name: "根机构",
  aliases: [],
  hierarchy_level: "root",
  enabled: true,
}

type Catalog<T> = {
  resource: { load(): Promise<boolean>; mutationError: { value: string } }
  showDisabled: boolean
  searchKeyword: string
  visibleItems: T[]
  toggleEnabled(item: T): Promise<void>
  confirmDisable(): Promise<void>
  closeDisable(): void
  openEditDialog(item: T): void
  closeEditor(): void
  submitForm(): Promise<void>
}

async function renderCatalog<T>(
  page: Component,
  admin: boolean,
  action?: (view: Catalog<T>) => void | Promise<void>,
) {
  vi.spyOn(api, "ssoLoginUser").mockResolvedValue({
    user: {
      id: "1",
      username: "tester",
      display_name: "测试",
      org_code: "ROOT",
      org_name: "根机构",
      role_code: admin ? "SYSTEM_ADMIN" : "USER",
    },
    access_token: "unit-test",
    token_type: "bearer",
    expires_in: 60,
  })
  await useAuth().loginWithSso("unit-test")
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/:pathMatch(.*)*", component: page }],
  })
  await router.push("/")
  const app = createSSRApp(page).use(router)
  let confirmation: Record<string, unknown> | undefined
  app.mixin({
    async serverPrefetch(this: ComponentPublicInstance) {
      // SSR 不执行 mounted，沿用页面的真实加载流程和操作处理器。
      if (!this.$.parent) {
        const view = Reflect.get(this.$, "setupState") as Catalog<T>
        await view.resource.load()
        view.showDisabled = true
        await action?.(view)
      }
      if (this.$.type === ConfirmDialog) confirmation = { ...this.$props }
    },
  })
  const html = await renderToString(app)
  return { html, confirmation }
}

function renderDatasets(action?: (view: Catalog<DatasetItem>) => Promise<void>, admin = true) {
  vi.spyOn(api, "listDatasets").mockResolvedValue({
    items: [dataset, { ...dataset, id: undefined }],
  })
  return renderCatalog(DatasetsView as Component, admin, action)
}

function renderOrgs(action?: (view: Catalog<OrgItem>) => Promise<void>, admin = true) {
  vi.spyOn(api, "listOrgs").mockResolvedValue({
    items: [org],
    hierarchy_levels: { root: "root", legal_entity: "entity", branch: "branch" },
  })
  return renderCatalog(OrgsView as Component, admin, action)
}

afterEach(() => {
  useAuth().clearAuth()
  vi.restoreAllMocks()
})

it("数据集仅有一个停用入口，只读默认记录不提供操作，确认前不发请求", async () => {
  const update = vi.spyOn(api, "updateDataset").mockResolvedValue(dataset)
  const disable = vi.spyOn(api, "deleteDataset").mockResolvedValue(undefined)
  const { html, confirmation } = await renderDatasets((view) => view.toggleEnabled(dataset))
  expect(html).toContain("隔离测试")
  expect(html).not.toContain("删除数据集")
  expect(html.match(/aria-label="停用数据集/g)).toHaveLength(1)
  expect(confirmation).toMatchObject({
    open: true,
    title: "停用数据集",
    confirmLabel: "确认停用",
    busyLabel: "停用中…",
  })
  expect(disable).not.toHaveBeenCalled()
  expect(update).not.toHaveBeenCalled()
})

it("停用失败保留可重试确认框，取消清掉错误", async () => {
  const disable = vi.spyOn(api, "deleteDataset").mockRejectedValue(new Error("停用被拒"))
  const { confirmation } = await renderDatasets(async (view) => {
    await view.toggleEnabled(dataset)
    await view.confirmDisable()
    expect(view.resource.mutationError.value).toBe("停用被拒")
    view.closeDisable()
    expect(view.resource.mutationError.value).toBe("")
    await view.toggleEnabled(dataset)
    await view.confirmDisable()
  })
  expect(confirmation?.open).toBe(true)
  expect(disable).toHaveBeenCalledTimes(2)
})

it("启用失败在页面提示，重复点击只发一次，保持原有字段", async () => {
  const update = vi.spyOn(api, "updateDataset").mockRejectedValue(new Error("权限不足"))
  const disabled = { ...dataset, enabled: false }
  const { html } = await renderDatasets(async (view) => {
    await Promise.all([view.toggleEnabled(disabled), view.toggleEnabled(disabled)])
  })
  expect(update).toHaveBeenCalledTimes(1)
  expect(update).toHaveBeenCalledWith(dataset.id, {
    name: dataset.name,
    datasource_type: "mysql",
    schema_name: "schema",
    table_name: "facts",
    dialect: "mysql",
    enabled: true,
  })
  expect(html).toContain("权限不足")
  expect(html).toContain("启用数据集失败")
})

it("已停用但刷新失败时关闭确认，保留上次列表并只提示刷新失败", async () => {
  const disable = vi.spyOn(api, "deleteDataset").mockResolvedValue(undefined)
  const { html, confirmation } = await renderDatasets(async (view) => {
    vi.mocked(api.listDatasets).mockRejectedValueOnce(new Error("读取中断"))
    await view.toggleEnabled(dataset)
    await Promise.all([view.confirmDisable(), view.confirmDisable()])
  })
  expect(disable).toHaveBeenCalledExactlyOnceWith(dataset.id)
  expect(confirmation?.open).toBe(false)
  expect(html).toContain("数据集列表刷新失败")
  expect(html).toContain("读取中断")
  expect(html).toContain("隔离测试")
})

it("停用机构须确认，后端层级拒绝时保留错误", async () => {
  const disable = vi.spyOn(api, "deleteOrg").mockRejectedValue(new Error("存在启用下级"))
  const { html, confirmation } = await renderOrgs(async (view) => {
    await view.toggleEnabled(org)
    expect(disable).not.toHaveBeenCalled()
    await view.confirmDisable()
    expect(view.resource.mutationError.value).toBe("存在启用下级")
  })
  expect(html).not.toContain("删除机构")
  expect(html).toContain("更新时间")
  expect(html).not.toContain("问数权限")
  expect(api.listOrgs).toHaveBeenCalledWith("management")
  expect(disable).toHaveBeenCalledExactlyOnceWith(org.org_code)
  expect(confirmation).toMatchObject({ open: true, title: "停用机构", confirmLabel: "确认停用" })
})

it("普通用户可以查看目录，不显示或执行管理员操作", async () => {
  const update = vi.spyOn(api, "updateDataset").mockResolvedValue(dataset)
  const updateOrg = vi.spyOn(api, "updateOrg").mockResolvedValue(org)
  const datasets = await renderDatasets(
    (view) => view.toggleEnabled({ ...dataset, enabled: false }),
    false,
  )
  const orgs = await renderOrgs((view) => view.toggleEnabled({ ...org, enabled: false }), false)
  expect(datasets.html).toContain("隔离测试")
  expect(orgs.html).toContain("根机构")
  expect(orgs.html).toContain("权限未确认")
  expect(orgs.html.split("<tbody>")[1]).not.toContain("本机构可查")
  expect(datasets.html).not.toMatch(/新增数据集<|编辑数据集|停用数据集：/)
  expect(orgs.html).not.toMatch(/新增机构<|编辑机构|停用机构：/)
  expect(update).not.toHaveBeenCalled()
  expect(updateOrg).not.toHaveBeenCalled()
})

it("机构查看对全目录展示服务端问数权限，机构层级不推导授权", async () => {
  const load = vi.spyOn(api, "listOrgs").mockResolvedValue({
    items: [
      { ...org, can_query: true },
      { ...org, org_code: "A", org_name: "甲行", parent_org_code: "ROOT", can_query: false },
      { ...org, org_code: "B", org_name: "乙行", parent_org_code: "ROOT", can_query: true },
    ],
    hierarchy_levels: { root: "root", legal_entity: "entity", branch: "branch" },
  })
  const { html } = await renderCatalog(OrgsView as Component, false)
  expect(load).toHaveBeenCalledWith("view")
  expect(html).toContain("问数权限")
  expect(html).toContain("可问数机构")
  const counts = Array.from(html.matchAll(/<dd[^>]*>\s*(\d+)/g), match => match[1])
  expect(counts).toEqual(["3", "2", "0"])
  const rows = html.split('data-org-code="').slice(1).map(row => row.split("</tr>")[0])
  expect(rows[0]).toContain("本机构可查")
  expect(rows[1]).toContain("仅可查看机构信息")
  expect(rows[2]).toContain("可问数")
  expect(html).not.toMatch(/显示已停用|更新时间|新增机构<|编辑机构|停用机构：/)
})

it("数据集编辑失败后取消，不能在列表误报为启用失败", async () => {
  vi.spyOn(api, "updateDataset").mockRejectedValue(new Error("重名"))
  const { html } = await renderDatasets(async (view) => {
    view.openEditDialog(dataset)
    await view.submitForm()
    expect(view.resource.mutationError.value).toBe("重名")
    view.closeEditor()
  })
  expect(html).not.toContain("启用数据集失败")
  expect(html).not.toContain("重名")
})

it("首次数据集读取失败时不把三项统计误报成零", async () => {
  vi.spyOn(api, "listDatasets").mockRejectedValue(new Error("暂不可用"))
  const { html } = await renderCatalog(DatasetsView as Component, true)
  expect(html).toContain("数据集列表请求失败")
  expect(html.match(/<dd[^>]*>\s*—/g)).toHaveLength(3)
  expect(html).not.toContain("暂无启用的数据集")
})

it("数据集搜索按名称、Schema 或表名匹配，保留启停筛选且不改变总数", async () => {
  vi.spyOn(api, "listDatasets").mockResolvedValue({
    items: [dataset, { ...dataset, id: 22, name: "停用项", enabled: false }],
  })
  const { html } = await renderCatalog<DatasetItem>(DatasetsView as Component, true, (view) => {
    view.showDisabled = false
    for (const keyword of ["隔离", "SCHEMA", " Facts "]) {
      view.searchKeyword = keyword
      expect(view.visibleItems.map((item) => item.id)).toEqual([21])
    }
    view.searchKeyword = "停用项"
    expect(view.visibleItems).toHaveLength(0)
    view.showDisabled = true
    expect(view.visibleItems.map((item) => item.id)).toEqual([22])
  })
  expect(html).toContain("匹配 1 条")
  const labels = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")
  expect(labels).toContain("数据集总数 2 已启用 1")
})
