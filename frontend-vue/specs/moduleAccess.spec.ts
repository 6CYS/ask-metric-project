import { describe, expect, it } from "vitest"
import { canAccess, canManageModule, grantableModules, navigationItems, visibleMenus } from "@/config/navigation"
import type { AuthUser } from "@/types/api"

const account: AuthUser = {
  id: "a",
  username: "a",
  display_name: "甲",
  org_code: "A",
  org_name: "甲行",
  role_code: "USER",
}
const visible = (user: AuthUser | null) =>
  navigationItems.filter((item) => canAccess(user, item.routeName)).map((item) => item.routeName)

describe("工作台模块授权", () => {
  const basic = ["chat", "metrics", "orgs", "my-history"]
  it("普通用户的四个菜单不受旧管理授权影响", () => {
    expect(visible(null)).toEqual([])
    const old = { ...account, modules: grantableModules.map((item) => item.routeName) }
    expect(visible(account)).toEqual(basic)
    expect(visible(old)).toEqual(basic)
    expect(visibleMenus(old).map((v) => v.label)).toEqual([
      "指标问数", "指标查看", "机构查看", "我的问数记录",
    ])
    for (const key of old.modules) expect(canManageModule(old, key)).toBe(false)
  })
  it("管理员只维护获授权的模块，收回维护权仍能查看目录", () => {
    const admin: AuthUser = { ...account, role_code: "ADMIN", modules: ["orgs", "knowledge"] }
    expect(visible(admin)).toEqual([...basic, "knowledge"])
    expect(visibleMenus(admin).map((v) => v.label)).toContain("机构管理")
    expect(canManageModule(admin, "metrics")).toBe(false)
    expect(canManageModule(admin, "orgs")).toBe(true)
    expect(visible({ ...admin, modules: [] })).toEqual(basic)
    expect(canAccess(admin, "users")).toBe(false)
  })
  it("原系统管理员保留全部入口，未注册的模块一律拒绝", () => {
    const root = { ...account, role_code: "SYSTEM_ADMIN" as const }
    expect(visible(root)).toEqual(navigationItems.map((item) => item.routeName))
    expect(visible(root)).toContain("users")
    expect(canAccess(root, "unknown")).toBe(false)
  })
})
