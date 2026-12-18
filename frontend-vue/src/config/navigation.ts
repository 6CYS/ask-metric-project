import type { Component } from "vue"
import type { AuthUser, ModuleKey, UserRole } from "@/types/api"
import {
  Activity,
  History,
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
  routeName: ModuleKey | "chat" | "users" | "my-history"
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
    label: "机构管理",
    description: "标准名与别名",
    icon: Building2,
  },
  {
    routeName: "my-history",
    href: "/my-history",
    label: "我的问数记录",
    description: "历史问题与回答",
    icon: History,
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
    description: "会话记录与异常排查",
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
    item.routeName !== "chat" && item.routeName !== "my-history" && item.routeName !== "users",
)

// 基础菜单可进入不代表可以维护目录，写操作只认管理模块。
export function canManageModule(user: AuthUser | null, name: ModuleKey) {
  return user?.role_code === "SYSTEM_ADMIN" ||
    (user?.role_code === "ADMIN" && user.modules?.includes(name) === true)
}

const basicRoutes = new Set(["chat", "metrics", "orgs", "my-history"])
export function canAccess(user: AuthUser | null, name: string) {
  if (!user) return false
  if (basicRoutes.has(name)) return true
  if (name === "users") return user.role_code === "SYSTEM_ADMIN"
  return grantableModules.some(
    (item) => item.routeName === name && canManageModule(user, item.routeName),
  )
}

function menuFor(item: NavigationItem, user: AuthUser | null) {
  if (item.routeName === "metrics" && !canManageModule(user, "metrics"))
    return { ...item, label: "指标查看" }
  if (item.routeName === "orgs" && !canManageModule(user, "orgs"))
    return { ...item, label: "机构查看", description: "标准名、别名与层级" }
  return item
}

export const basicMenus = navigationItems
  .filter((item) => basicRoutes.has(item.routeName))
  .map((item) => menuFor(item, null))

export function visibleMenus(user: AuthUser | null) {
  return navigationItems
    .filter((item) => canAccess(user, item.routeName))
    .map((item) => menuFor(item, user))
}
