import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import { Users } from "@lucide/vue"
import PageHeader from "../src/components/PageHeader.vue"
import { presentSession, usageStat } from "../src/lib/auditSessions"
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
  it("使用人数按实际范围显示小字，零人时也能区分本机构和全行", async () => {
    const stats = { users: 0, sessions: 0, rounds: 0, failed_rounds: 0, average_duration_ms: null }
    const render = (scope: "platform" | "organization" | "personal") =>
      renderToString(createSSRApp(PageHeader as Component, {
        title: "问数日志",
        stats: [{ icon: Users, ...usageStat({ scope, stats }) }],
      }))
    expect(await render("organization")).toContain("0<small>仅统计本机构</small>")
    expect(await render("platform")).not.toContain("仅统计")
    expect(await render("personal")).toContain("仅统计本人")
    expect(usageStat({ stats }).unit).toBe("")
  })
  it("单轮、多轮和搜索结果都只展示会话标题", () => {
    for (const item of [
      row,
      { ...row, round_count: 2, last_question: "按月呢？" },
      { ...row, matched_text: "命中答案" },
    ]) {
      expect(presentSession(item).title).toBe("本周趋势")
      expect(presentSession(item)).not.toHaveProperty("caption")
    }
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
