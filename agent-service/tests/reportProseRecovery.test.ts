import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { inquiryRecoveryAvailable, inquiryToolAdmission } from "../src/inquiry/runtime.js";
import {
  hasUnresolvedReportEvidenceError,
  PARTIAL_ANALYSIS,
} from "../src/tools/partialAnalysis.js";

const operationId = "op-1";
function receipt(toolName: string, details: Record<string, unknown>): AgentMessage {
  return {
    role: "toolResult",
    toolName,
    details,
    content: [],
    toolCallId: toolName,
    isError: false,
    timestamp: 0,
  };
}
const evidence = receipt("metric_query", {
  kind: "analysis_evidence",
  status: "succeeded",
  execution_turn_id: operationId,
});
const reportError = (code: string, tool = "analysis_answer") =>
  receipt(tool, {
    kind: "analysis_answer",
    status: "ARGUMENT_ERROR",
    retryable: true,
    error_code: code,
  });
const nextTurn: AgentMessage = { role: "user", content: "查贷款", timestamp: 2 };

describe("问数报告恢复沿用本轮证据和授权", () => {
  it("旧版部分交付失败没有 details 时也不能重复收尾或查询，新回合独立处理", () => {
    const failed: AgentMessage = {
      role: "toolResult",
      toolName: PARTIAL_ANALYSIS,
      toolCallId: "analysis-recovery",
      content: [{ type: "text", text: "请重新认证" }],
      isError: true,
      timestamp: 1,
    };
    const messages = [evidence, reportError("ANALYSIS_REPORT_NUMBER"), failed];
    expect(inquiryRecoveryAvailable(messages, operationId)).toBe(false);
    for (const tool of [PARTIAL_ANALYSIS, "analysis_answer", "metric_query"])
      expect(inquiryToolAdmission(messages, tool)).toMatchObject({ block: { terminate: true } });
    expect(inquiryToolAdmission([...messages, nextTurn], "metric_query")).toBeUndefined();
  });

  it.each([
    "ANALYSIS_REPORT_NUMBER",
    "ANALYSIS_REPORT_DIRECTION",
    "ANALYSIS_REPORT_CAUSE",
    "ANALYSIS_REPORT_SUMMARY",
    "ANALYSIS_REPORT_PROSE_COVERAGE",
    "ANALYSIS_REPORT_PROSE",
  ])("%s 允许正文修正和有预算的补查，部分交付只能由宿主发起", (code) => {
    const messages = [evidence, reportError(code)];
    expect(hasUnresolvedReportEvidenceError(messages)).toBe(false);
    for (const tool of ["analysis_answer", "metric_query", "analysis_read"])
      expect(inquiryToolAdmission(messages, tool)).toBeUndefined();
    expect(inquiryToolAdmission(messages, PARTIAL_ANALYSIS)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(
        messages,
        PARTIAL_ANALYSIS,
        { reason: "model_failure" },
        {
          operationId,
          toolCallId: `inquiry-recovery-${operationId}`,
        },
      ),
    ).toBeUndefined();
  });

  it.each([
    "ANALYSIS_REPORT_REFERENCE",
    "ANALYSIS_REPORT_SCOPE",
    "ANALYSIS_REPORT_COVERAGE",
    "ANALYSIS_FORBIDDEN",
  ])("%s 在新旧报告回执中都不能当作可丢弃的正文错误", (code) => {
    for (const tool of ["analysis_answer", "analysis_report_present", "business_report_present"]) {
      const messages = [
        evidence,
        reportError(code, tool),
        receipt("metric_search", { status: "blocked" }),
      ];
      expect(hasUnresolvedReportEvidenceError(messages)).toBe(true);
      expect(inquiryRecoveryAvailable(messages, operationId)).toBe(false);
      expect(hasUnresolvedReportEvidenceError([...messages, nextTurn])).toBe(false);
    }
  });

  it.each([
    { kind: "business_report", status: "succeeded" },
    {
      kind: "runtime_delivery",
      version: 1,
      status: "delivered",
      outcome: "incomplete",
      error_code: "INQUIRY_FORBIDDEN",
    },
  ])("正式交付或权限拒绝都终止本轮恢复：$kind", (delivery) => {
    const messages = [
      evidence,
      reportError("ANALYSIS_REPORT_NUMBER"),
      receipt("analysis_answer", delivery),
    ];
    expect(inquiryRecoveryAvailable(messages, operationId)).toBe(false);
    expect(inquiryToolAdmission(messages, "metric_query")).toMatchObject({
      block: { terminate: true },
    });
    expect(inquiryToolAdmission([...messages, nextTurn], "metric_query")).toBeUndefined();
  });
});
