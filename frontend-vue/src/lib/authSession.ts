import { clearCatalogCaches } from "@/lib/catalogCache"

let accessToken: string | null = null
let authFailureReason = ""

/**
 * 认证令牌仅保存在当前页面的模块内存中，禁止写入 Web Storage。
 * 刷新会清空内存副本；有效期内由后端校验 HttpOnly Cookie 后恢复，前端不读取 Cookie。
 */
export function getAccessToken() {
  return accessToken
}

export function setAccessToken(token: string) {
  clearCatalogCaches()
  authFailureReason = ""
  accessToken = token
}

export function clearAccessToken(expectedToken?: string | null) {
  if (expectedToken !== undefined && accessToken !== expectedToken) return false
  clearCatalogCaches()
  accessToken = null
  return true
}

export function hasAccessToken() {
  return Boolean(accessToken)
}

/** 登录页只展示受控文案，不透传网关响应、内部错误码或异常详情。 */
export function authFailureMessage(source: "session" | "password" | "sso", code?: unknown) {
  switch (code) {
    case "AUTH_SESSION_REPLACED":
      return "账号已在其他位置登录，请重新登录。"
    case "AUTH_USER_DISABLED":
      return "账号已被禁用，请联系管理员。"
    case "AUTH_INVALID_ORGANIZATION_ROLE":
      return "超级管理员仅允许归属于总行，请联系管理员核对所属机构及角色。"
    case "AUTH_SSO_DISABLED":
      return "单点登录未启用，请联系管理员。"
  }
  // 旧会话失效（包括旧版 Agent 不带错误码的 401）只跳转，不视为用户登录失败。
  if (source === "session") return ""
  if (source === "sso") {
    return code === "AUTH_SSO_TOKEN_INVALID" || code === "AUTH_LOGIN_FAILED"
      ? "单点登录凭证已失效。"
      : "单点登录服务暂不可用，请稍后重试。"
  }
  return code === "AUTH_LOGIN_FAILED"
    ? "用户名或密码错误，请重新输入。"
    : "登录服务暂不可用，请稍后重试。"
}

/** 只处理当前身份的首次 401，避免迟到的请求清除新会话或覆盖已保存的提示。 */
export function invalidateSession(token: string | null, code?: unknown) {
  if (!token || !clearAccessToken(token)) return
  const message = authFailureMessage("session", code)
  setAuthFailureReason(message)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ask-metric:auth-invalid", { detail: message }))
  }
}

export function setAuthFailureReason(reason: string) {
  authFailureReason = reason
}

export function consumeAuthFailureReason() {
  const reason = authFailureReason
  authFailureReason = ""
  return reason
}
