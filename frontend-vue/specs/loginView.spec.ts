import { afterEach, describe, expect, it, vi } from "vitest"
import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter } from "vue-router"

import * as api from "../src/lib/api"
import { useAuth } from "../src/composables/useAuth"
import { listAgentSessions, observeAgentSession } from "../src/lib/agentApi"
import {
  authFailureMessage, clearAccessToken, consumeAuthFailureReason,
  getAccessToken, setAccessToken, setAuthFailureReason,
} from "../src/lib/authSession"
import LoginView from "../src/views/LoginView.vue"

async function renderLogin(path = "/login", action?: "retry" | "submit") {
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
      const state = Reflect.get(this.$, "setupState") as {
        loadOptions(): Promise<void>
        submit(): Promise<void>
        username: string
        password: string
      }
      await state.loadOptions()
      if (action === "retry") await state.loadOptions()
      if (action === "submit") {
        state.username = "fixture"
        state.password = "fixture"
        await state.submit()
      }
    },
  })
  return renderToString(app)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  clearAccessToken()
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
    setAuthFailureReason(authFailureMessage("sso", "AUTH_SSO_TOKEN_INVALID"))
    const html = await renderLogin()
    expect(html).toContain("登录凭证已失效")
    expect(html).toContain("请重新从数字农商工作台进入")
    expect(html).not.toContain("AUTH_SSO_TOKEN_INVALID")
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
    const html = await renderLogin("/login", "retry")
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

describe("登录失败提示", () => {
  it.each(["AUTH_TOKEN_EXPIRED", "AUTH_TOKEN_INVALID"])("%s 只清理身份，登录页不显示错误", async (code) => {
    vi.spyOn(api, "getLoginOptions").mockResolvedValue({ sso_enabled: false })
    const dispatchEvent = vi.fn()
    vi.stubGlobal("window", { dispatchEvent })
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ code, message: "内部错误" }, { status: 401 })))
    setAccessToken("old")
    await expect(api.getCurrentUser()).rejects.toMatchObject({ status: 401, code })
    expect(getAccessToken()).toBeNull()
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "ask-metric:auth-invalid" }))
    expect(await renderLogin()).not.toContain('role="alert"')
  })

  it("恢复会话时保留异地登录提示，切换到管理员入口不重复显示", async () => {
    vi.spyOn(api, "getLoginOptions").mockResolvedValue({ sso_enabled: false })
    vi.stubGlobal("fetch", () => Promise.resolve(
      Response.json({ code: "AUTH_SESSION_REPLACED", message: "内部错误" }, { status: 401 }),
    ))
    await useAuth().initializeAuth()
    const html = await renderLogin()
    expect(html).toContain("账号已在其他位置登录")
    expect(html).not.toMatch(/内部错误|AUTH_SESSION_REPLACED/)
    expect(await renderLogin("/admin/login")).not.toContain('role="alert"')
  })

  it.each(["/login", "/admin/login"])("%s 主动登录失败只提示相应原因", async (path) => {
    vi.spyOn(api, "getLoginOptions").mockResolvedValue({ sso_enabled: false })
    const login = vi.spyOn(api, "loginUser")
    for (const [reason, text] of [
      [new api.ApiError("内部错误", 401, "AUTH_LOGIN_FAILED"), "用户名或密码错误"],
      [new api.ApiError("内部错误", 401, "AUTH_USER_DISABLED"), "账号已被禁用"],
      [new api.ApiError("内部错误", 403, "AUTH_INVALID_ORGANIZATION_ROLE"), "核对所属机构及角色"],
      [new api.ApiError("<html>内部错误</html>", 502), "登录服务暂不可用"],
      [new TypeError("Failed to fetch"), "登录服务暂不可用"],
    ] as const) {
      login.mockRejectedValueOnce(reason)
      const html = await renderLogin(path, "submit")
      expect(html).toContain(text)
      expect(html).not.toMatch(/AUTH_|内部错误|Failed to fetch/)
    }
  })

  it("Agent 列表和流式连接均识别会话替换，旧版 401 不带出原文", async () => {
    for (const send of [listAgentSessions, () => observeAgentSession("session", { onEvent: vi.fn() })]) {
      for (const code of ["AUTH_SESSION_REPLACED", undefined]) {
        setAccessToken("current")
        vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ code, detail: "内部错误" }, { status: 401 })))
        await expect(send()).rejects.toMatchObject({ status: 401 })
        expect(getAccessToken()).toBeNull()
        expect(consumeAuthFailureReason()).toBe(code ? "账号已在其他位置登录，请重新登录。" : "")
      }
    }
  })

  it("旧请求返回 401 不影响新登录，也不污染后续登录页", async () => {
    setAccessToken("old")
    vi.stubGlobal("fetch", () => {
      setAccessToken("new")
      return Promise.resolve(Response.json({ code: "AUTH_SESSION_REPLACED" }, { status: 401 }))
    })
    await expect(api.getCurrentUser()).rejects.toMatchObject({ status: 401 })
    expect(getAccessToken()).toBe("new")
    expect(consumeAuthFailureReason()).toBe("")
  })
})
