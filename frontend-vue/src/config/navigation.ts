import type { Component } from "vue"
import type { AuthUser, ModuleKey, UserRole } from "@/types/api"
import {
  Activity,
  ClipboardCheck,
  BookOpenText,
  Library,
  Building2,
  Database,
  MessageSquareText,
  SlidersHorizontal,
  UsersRound,
} from "@lucide/vue"

/**
 * 应用主导航配置。
 *
 * 路由、侧边栏和移动端顶部导航共用这一份数据，避免后续新增模块时出现
 * “路由已经存在但导航遗漏”或桌面端、移动端文案不一致的问题。
 */
export type NavigationItem = {
  routeName: ModuleKey | "chat" | "users"
  href: string
  label: string
  description: string
  icon: Component
}

// 统一维护各功能入口的展示顺序、文案和图标。
export const navigationItems: NavigationItem[] = [
  {
    routeName: "chat",
    href: "/chat",
    label: "指标问数",
    description: "自然语言查询",
    icon: MessageSquareText,
  },
  {
    routeName: "metrics",
    href: "/metrics",
    label: "指标管理",
    description: "口径、同义词与关系",
    icon: BookOpenText,
  },
  {
    routeName: "orgs",
    href: "/orgs",
    label: "机构别名",
    description: "标准名与别名",
    icon: Building2,
  },
  {
    routeName: "datasets",
    href: "/datasets",
    label: "数据集",
    description: "事实表与来源",
    icon: Database,
  },
  {
    routeName: "query-runs",
    href: "/query-runs",
    label: "问数日志",
    description: "会话与运行轨迹",
    icon: Activity,
  },
  {
    routeName: "llm",
    href: "/llm",
    label: "智能配置",
    description: "模型、提示词与 Skill",
    icon: SlidersHorizontal,
  },
  {
    routeName: "knowledge",
    href: "/knowledge",
    label: "业务知识",
    description: "业务知识维护",
    icon: Library,
  },
  {
    routeName: "evaluations",
    href: "/evaluations",
    label: "测评中心",
    description: "问题集与质量复核",
    icon: ClipboardCheck,
  },
  {
    routeName: "users",
    href: "/users",
    label: "用户管理",
    description: "角色与模块权限",
    icon: UsersRound,
  },
]

export const roleLabels: Record<UserRole, string> = {
  SYSTEM_ADMIN: "超级管理员",
  ADMIN: "管理员",
  USER: "普通用户",
}

export const grantableModules = navigationItems.filter(
  (item): item is NavigationItem & { routeName: ModuleKey } =>
    item.routeName !== "chat" && item.routeName !== "users",
)

export function canAccess(user: AuthUser | null, name: string) {
  if (!user) return false
  if (name === "chat") return true
  if (name === "users") return user.role_code === "SYSTEM_ADMIN"
  return grantableModules.some(
    (item) =>
      item.routeName === name &&
      (user.role_code === "SYSTEM_ADMIN" || user.modules?.includes(item.routeName)),
  )
}
