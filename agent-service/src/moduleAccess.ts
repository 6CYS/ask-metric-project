import type { BackendUser } from "./backendClient.js";

// 只使用本次 /auth/me 返回的权限，不接收请求参数中的角色或模块。
export function hasModule(user: BackendUser | undefined, name: "query-runs" | "llm" | "evaluations") {
  return user?.role_code === "SYSTEM_ADMIN" ||
    (user?.role_code === "ADMIN" && Array.isArray(user.modules) && user.modules.includes(name));
}
