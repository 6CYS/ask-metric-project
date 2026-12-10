/** 只投影执行状态；正文、业务缺口及中间异常不能替代原生执行终态。 */
export type ExecutionDisplayStatus =
  "success" | "failed" | "cancelled" | "waiting_user" | "running" | "unknown";

/** 交付工具开始只是核验草稿，不能据此向用户宣告正文已经生成。 */
export function isAnswerDeliveryTool(tool: string | undefined): boolean {
  return ["analysis_answer", "respond_without_business_action", "business_report_present",
    "analysis_report_present", "analysis_partial_present"].includes(tool ?? "");
}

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
