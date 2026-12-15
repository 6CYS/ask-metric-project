import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter } from "vue-router"

import * as api from "../src/lib/api"
import { setAuthFailureReason } from "../src/lib/authSession"
import LoginView from "../src/views/LoginView.vue"

async function renderLogin(path = "/login", retry = false) {
  const component = LoginView as Component
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/login", name: "login", component },
      { path: "/admin/login", name: "admin-login", component },
    ],
  })
  await router.push(path)
  const app = createSSRApp(component).use(router)
  // SSR 不执行 onMounted，渲染前调用页面实际使用的加载和重试逻辑。
  app.mixin({
    async serverPrefetch(this: ComponentPublicInstance) {
      if (this.$parent) return
      const state = Reflect.get(this.$, "setupState") as { loadOptions(): Promise<void> }
      await state.loadOptions()
      if (retry) await state.loadOptions()
    },
  })
  return renderToString(app)
}

afterEach(() => {
  vi.restoreAllMocks()
  setAuthFailureReason("")
})

describe("问数登录入口", () => {
  it("密码登录只展示对应表单，保留账号自动填充和管理员入口", async () => {
    vi.spyOn(api, "getLoginOptions").mockResolvedValue({ sso_enabled: false })
    const html = await renderLogin()
    expect(html).toContain("用户登录")
    expect(html).toContain('autocomplete="username"')
    expect(html).toContain('autocomplete="current-password"')
    expect(html).toContain('aria-label="显示密码"')
    expect(html).toContain('href="/admin/login"')
    expect(html).not.toContain("数字农商")
  })

  it("启用单点登录时只指引用户从工作台进入，保留实际认证失败原因", async () => {
    vi.spyOn(api, "getLoginOptions").mockResolvedValue({ sso_enabled: true })
    setAuthFailureReason("登录凭证已失效")
    const html = await renderLogin()
    expect(html).toContain("登录凭证已失效")
    expect(html).toContain("数字农商工作台")
    expect(html).not.toContain("<form")
    expect(html).toContain('href="/admin/login"')
  })

  it("加载失败时结束等待并提供重试，不直接开放密码登录", async () => {
    vi.spyOn(api, "getLoginOptions").mockRejectedValue(new Error("offline"))
    const html = await renderLogin()
    expect(html).toContain("重新加载")
    expect(html).not.toContain("正在读取")
    expect(html).not.toContain("<form")
    expect(html).toContain('href="/admin/login"')
  })

  it("重试成功后按返回的登录方式恢复表单", async () => {
    vi.spyOn(api, "getLoginOptions")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ sso_enabled: false })
    const html = await renderLogin("/login", true)
    expect(html).toContain("<form")
    expect(html).not.toContain("重新加载")
  })

  it("管理员独立入口不依赖普通用户配置服务", async () => {
    const options = vi.spyOn(api, "getLoginOptions").mockRejectedValue(new Error("offline"))
    const html = await renderLogin("/admin/login")
    expect(options).not.toHaveBeenCalled()
    expect(html).toContain("管理员登录")
    expect(html).toContain('type="password"')
    expect(html).toContain('href="/login"')
  })
})
