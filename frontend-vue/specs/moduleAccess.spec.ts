import { describe, expect, it } from "vitest"
import { canAccess, grantableModules, navigationItems } from "@/config/navigation"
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
  it("未登录不显示入口，已登录默认仅保留问数", () => {
    expect(visible(null)).toEqual([])
    expect(visible(account)).toEqual(["chat"])
    expect(visible({ ...account, role_code: "ADMIN", modules: [] })).toEqual(["chat"])
  })
  it("管理员和普通用户都只看已授权模块，即使获得所有业务模块也不能管理用户", () => {
    for (const role_code of ["ADMIN", "USER"] as const) {
      expect(visible({ ...account, role_code, modules: ["knowledge"] })).toEqual([
        "chat",
        "knowledge",
      ])
      expect(
        canAccess(
          { ...account, role_code, modules: grantableModules.map((item) => item.routeName) },
          "users",
        ),
      ).toBe(false)
    }
  })
  it("原系统管理员保留全部入口，未注册的模块一律拒绝", () => {
    const root = { ...account, role_code: "SYSTEM_ADMIN" as const }
    expect(visible(root)).toEqual(navigationItems.map((item) => item.routeName))
    expect(visible(root)).toContain("users")
    expect(canAccess(root, "unknown")).toBe(false)
  })
})
