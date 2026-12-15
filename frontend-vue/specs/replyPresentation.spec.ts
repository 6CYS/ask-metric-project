import { describe, expect, it } from "vitest"
import { governedReply } from "../src/lib/replyPresentation"
import type { MetricAskDetails } from "../src/lib/agentApi"

describe("空结果不能替代查询状态", () => {
  const receipt: MetricAskDetails = { kind: "business_report", status: "succeeded", row_count: 0 }

  it("有业务结论时保留原文", () => {
    const summary = "已核对 7 家，未发现符合条件的机构。"
    expect(governedReply({ ...receipt, report: { plans: [], summary } })).toBe(summary)
    expect(governedReply({ ...receipt, public_answer: "时间预算已用完。" })).toBe("时间预算已用完。")
  })

  it("只有执行完成且明确无记录才提示无数据", () => {
    const unavailable = { ...receipt, data_availability: { status: "no_records" } }
    expect(governedReply({ ...unavailable, query_execution: { status: "completed" } })).toContain("暂无数据")
    for (const status of ["failed", "partial", "not_executed", "unknown"]) {
      expect(governedReply({ ...unavailable, query_execution: { status } }) ?? "").not.toContain("暂无数据")
    }
    expect(governedReply(receipt)).toBeUndefined()
    expect(governedReply({ ...receipt, query_execution: { status: "completed" }, data_availability: { status: "available" } })).toBeUndefined()
  })
})
