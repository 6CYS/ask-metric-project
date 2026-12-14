import { describe, expect, it } from "vitest"
import { diagnosticMethodUsage } from "../src/lib/diagnosticPresentation"

const complete = {
  truncated: false,
  dropped_event_count: 0,
  capture_warnings: [],
  capture_status: "finalized",
} as const
const context = {
  event_type: "skill.context",
  outcome: "info",
  fields: { catalog: "analysis", attached: "" },
} as const
const read = {
  event_type: "skill.read",
  outcome: "success",
  fields: { name: "analysis" },
} as const

describe("分析方法的运行证据", () => {
  it("完整摘要不依赖已移除的事件，也不把中断恢复当作完整记录", () => {
    const summary = {
      ...complete,
      events: [],
      truncated: true,
      context_trace: { catalog: "m1,m2", attached: "m1", name: "m2" },
    }
    expect(diagnosticMethodUsage(summary)).toMatchObject({
      catalog: "m1、m2",
      attached: "m1",
      read: "m2",
      incomplete: false,
    })
    expect(
      diagnosticMethodUsage({ ...summary, capture_warnings: ["RECOVERY_GAP_POSSIBLE"] })
        ?.incomplete,
    ).toBe(true)
  })
  it("即使目录事件被截断，仍保留成功工具读取，不把证据缺失当作未使用", () => {
    expect(diagnosticMethodUsage({ ...complete, events: [read], truncated: true })).toMatchObject({
      catalog: "未记录",
      attached: "未记录",
      read: "analysis",
      incomplete: true,
    })
  })
  it("完整的空记录与不完整的记录分开，失败读取不算成功", () => {
    const events = [context, { ...read, outcome: "failed" as const }]
    expect(diagnosticMethodUsage({ ...complete, events })).toMatchObject({
      catalog: "analysis",
      attached: "未自动提供",
      read: "未成功读取",
      incomplete: false,
    })
    expect(diagnosticMethodUsage({ ...complete, dropped_event_count: 1, events })?.read).toBe(
      "未记录",
    )
    expect(
      diagnosticMethodUsage({ ...complete, capture_status: "checkpoint", events })?.attached,
    ).toBe("未记录")
  })
  it("只展示完整的方法标识，截断字段中的半个名称不参与统计", () => {
    const fields = { catalog: "method,broken", catalog_truncated: true, attached: "method" }
    expect(diagnosticMethodUsage({ ...complete, events: [{ ...context, fields }] })).toMatchObject({
      catalog: "method",
      attached: "method",
      incomplete: true,
    })
  })
})
