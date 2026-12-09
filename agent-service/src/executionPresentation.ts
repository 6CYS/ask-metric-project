/** 只投影执行状态；正文、业务缺口及中间异常不能替代原生执行终态。 */
export type ExecutionDisplayStatus =
  "success" | "failed" | "cancelled" | "waiting_user" | "running" | "unknown";

export function terminalDisplayStatus(outcome: string | undefined): ExecutionDisplayStatus {
  switch (outcome) {
    case "completed":
    case "succeeded":
    case "success":
      return "success";
    case "failed":
    case "declined":
      return "failed";
    case "aborted":
    case "cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}

export function diagnosticExecutionStatus(record: {
  capture_status?: string;
  outcome?: string;
}): ExecutionDisplayStatus {
  if (record.capture_status === "finalized") return terminalDisplayStatus(record.outcome);
  if (record.capture_status === "checkpoint") {
    if (record.outcome === "running") return "running";
    if (record.outcome === "waiting") return "waiting_user";
  }
  return "unknown";
}

export const executionDisplayLabel: Record<ExecutionDisplayStatus, string> = {
  success: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
  waiting_user: "待确认",
  running: "执行中",
  unknown: "状态未记录",
};
