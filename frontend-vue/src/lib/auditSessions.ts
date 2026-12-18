import { diagnosticStatus } from "./diagnosticPresentation"
import { logStatusText } from "./queryLogPresentation"
import type { LogSessionItem, LogSessionList } from "@/types/queryLogs"
import type { DiagnosticSessionList } from "@/types/inquiryDiagnostics"

export function usageStat(logs?: Pick<LogSessionList, "scope" | "stats">) {
  const scope = logs?.scope
  return {
    title: "使用人数",
    value: logs?.stats.users,
    unit: scope === "organization" ? "仅统计本机构" : scope === "personal" ? "仅统计本人" : "",
    hint: "按当前筛选范围内的提问账号去重，同一账号多次提问只计 1 人。",
  }
}

export const dateOptions = [
  { value: "today", label: "今天" },
  { value: "7d", label: "近 7 天" },
  { value: "all", label: "全部时间" },
] as const
export const logOptions = [
  { value: "all", label: "全部状态" },
  ...Object.entries(logStatusText).map(([value, label]) => ({ value, label })),
  { value: "has_failure", label: "含失败轮次" },
]
export const diagnosticOptions = [
  { value: "all", label: "全部状态" },
  { value: "anomaly", label: "有过程异常" },
  { value: "failed", label: "执行失败" },
  { value: "recovered", label: "已完成 · 有过程异常" },
  { value: "normal", label: "已完成 · 无过程异常" },
  { value: "running", label: "执行中" },
  { value: "cancelled", label: "已取消" },
  { value: "unknown", label: "状态未记录" },
]

type SessionRow = DiagnosticSessionList["items"][number] | LogSessionItem
export function presentSession(item: SessionRow) {
  const owner = item.owner
  const name =
    owner?.display_name ||
    owner?.username ||
    ("owner_display_name" in item && (item.owner_display_name || item.owner_username)) ||
    "—"
  const org = owner?.org_name || owner?.org_code || "—"
  const title = item.title || "问数会话"
  return {
    id: item.session_id,
    title,
    name,
    org,
    username: owner?.username,
    code: owner?.org_code,
    status:
      "latest" in item ? (item.latest ? diagnosticStatus(item.latest) : "unknown") : item.status,
    rounds: item.round_count,
    issues: item.anomaly_count,
    time: item.last_active_at,
    failed: "failed_count" in item && item.failed_count > 0,
  }
}

export const issueOptions = [
  { value: "attention", label: "需要关注" },
  { value: "all", label: "全部轮次" },
  { value: "failed", label: "执行失败" },
  { value: "anomaly", label: "过程异常" },
  { value: "slow", label: "响应过慢" },
  { value: "partial", label: "部分交付异常" },
  { value: "no_answer", label: "未形成回答" },
  { value: "denied", label: "权限拦截" },
  { value: "normal", label: "正常完成" },
]
export const stageOptions = [
  { value: "all", label: "全部环节" },
  { value: "model", label: "模型调用" },
  { value: "tool", label: "工具调用" },
  { value: "query", label: "数据查询" },
  { value: "backend", label: "后端请求" },
  { value: "delivery", label: "结果交付" },
  { value: "other", label: "其他环节" },
]
export const durationOptions = [
  { value: "0", label: "全部耗时" },
  ...[10, 30, 60, 120].map((n) => ({ value: String(n), label: "≥ " + n + " 秒" })),
]
export const resultOptions = logOptions.filter((item) => item.value !== "has_failure")

export function matchingTurn(rounds: import("@/types/queryLogs").LogRound[], search: string) {
  const q = search.trim().toLowerCase()
  return q
    ? rounds.find((r) => [r.question, ...r.answers].some((t) => t.toLowerCase().includes(q)))
    : undefined
}
