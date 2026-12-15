import { diagnosticStatus } from "./diagnosticPresentation"
import { logStatusText } from "./queryLogPresentation"
import type { LogSessionItem } from "@/types/queryLogs"
import type { DiagnosticSessionList } from "@/types/inquiryDiagnostics"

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
  const caption =
    "last_question" in item && (item.matched_text || (item.round_count > 1 && item.last_question))
  const title = item.title || "问数会话"
  return {
    id: item.session_id,
    title,
    caption: caption && caption.trim() !== title.trim() ? caption : "",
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
