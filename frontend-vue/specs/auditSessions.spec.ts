import { describe, expect, it } from "vitest"
import { presentSession } from "../src/lib/auditSessions"
import type { LogSessionItem } from "../src/types/queryLogs"
import type { DiagnosticSessionList } from "../src/types/inquiryDiagnostics"

const row: LogSessionItem = {
  session_id: "s",
  title: "本周趋势",
  last_question: "本周趋势",
  last_active_at: 1,
  created_at: 1,
  legacy: false,
  round_count: 1,
  status: "success",
  matched_text: null,
  failed_count: 0,
}

describe("日志列表展示", () => {
  it("不重复标题，保留独立的追问和命中内容", () => {
    expect(presentSession(row).caption).toBe("")
    expect(presentSession({ ...row, round_count: 2, last_question: "本周趋势 " }).caption).toBe("")
    expect(presentSession({ ...row, round_count: 2, last_question: "按月呢？" }).caption).toBe(
      "按月呢？",
    )
    expect(presentSession({ ...row, matched_text: "命中答案" }).caption).toBe("命中答案")
  })
  it("过程异常、历史失败与最终状态互不替代", () => {
    expect(presentSession({ ...row, anomaly_count: 1 })).toMatchObject({
      status: "success",
      issues: 1,
      failed: false,
    })
    expect(presentSession({ ...row, round_count: 2, failed_count: 1 })).toMatchObject({
      status: "success",
      failed: true,
    })
  })
  it("没有末轮诊断时不猜测成功，兼容历史提问人", () => {
    const item: DiagnosticSessionList["items"][number] = {
      ...row,
      owner_user_id: "user",
      owner_display_name: "历史用户",
      owner_username: null,
      more: false,
      own: false,
      latest: null,
      anomaly_count: 0,
    }
    expect(presentSession(item)).toMatchObject({ name: "历史用户", org: "—", status: "unknown" })
  })
})
