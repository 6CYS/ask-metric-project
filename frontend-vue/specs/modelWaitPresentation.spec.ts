import { afterEach, expect, it, vi } from "vitest"
import { effectScope, nextTick, reactive } from "vue"
import { useExecutionStageTitle } from "../src/lib/executionStagePresentation"
import type { ToolCallStep } from "../src/lib/toolCallSummary"
import type { RoundExecutionSnapshot } from "../src/types/roundExecution"

const waiting = "正在处理问题…"
const slow = "仍在处理，耗时较长"
const querying = "正在查询指标数据"
const snapshot: RoundExecutionSnapshot = {
  schema_version: 1,
  request_id: "request-1",
  operation_id: "operation-1",
  started_at: 0,
  observed_at: 12000,
  ended_at: null,
  total_ms: 12000,
  model_ms: 12000,
  model_calls: 1,
  model_phase: "waiting",
  slow_phase: null,
  timeouts: [],
  capture_complete: true,
}

let unmount: (() => void) | undefined
afterEach(() => {
  unmount?.()
  unmount = undefined
  vi.useRealTimers()
})

function mount(execution?: RoundExecutionSnapshot) {
  vi.useFakeTimers()
  const state = reactive({
    pending: true,
    execution,
    modelWait: null as RoundExecutionSnapshot["slow_phase"],
    tools: [] as ToolCallStep[],
    activities: [] as { id: string; label: string; status: string }[],
  })
  const scope = effectScope()
  const stage = scope.run(() => useExecutionStageTitle(state))
  unmount = () => scope.stop()
  return { state, title: () => stage?.value }
}

async function advance(ms: number) {
  vi.advanceTimersByTime(ms)
  await nextTick()
}

it("慢响应阈值附近的短暂等待不会闪现，持续等待仍会显示", async () => {
  const { state, title } = mount(snapshot)
  expect(title()).toBe(waiting)
  for (const phase of ["first_response", "stream_idle"] as const) {
    state.execution = { ...snapshot, slow_phase: phase }
    await nextTick()
    await advance(60)
    expect(title()).toBe(waiting)
    state.execution = snapshot
    await nextTick()
  }
  await advance(500)
  expect(title()).toBe(waiting)

  state.execution = { ...snapshot, slow_phase: "stream_idle" }
  await nextTick()
  await advance(350)
  expect(title()).toBe(slow)

  state.execution = snapshot
  await nextTick()
  await advance(60)
  expect(title()).toBe(slow)
  state.execution = { ...snapshot, slow_phase: "stream_idle" }
  await nextTick()
  await advance(350)
  expect(title()).toBe(slow)

  state.execution = snapshot
  await nextTick()
  await advance(350)
  expect(title()).toBe(waiting)
})

it("过滤短暂的整理过渡，持续的整理阶段仍会显示", async () => {
  const running = { tool: "metric_query", status: "running" }
  const done = { ...running, status: "done" }
  const { state, title } = mount()
  state.tools = [running]
  await nextTick()
  await advance(200)
  expect(title()).toBe(querying)

  state.tools = [done]
  await nextTick()
  await advance(40)
  expect(title()).toBe(querying)
  state.execution = snapshot
  await nextTick()
  await advance(100)
  state.execution = { ...snapshot, observed_at: 12100 }
  await nextTick()
  await advance(100)
  expect(title()).toBe(waiting)

  state.execution = { ...snapshot, model_phase: null }
  await nextTick()
  await advance(200)
  expect(title()).toBe("正在整理结果")
})

it("服务端确认超时与重试后立即显示对应文案，正文交付和终态不等待", async () => {
  const { state, title } = mount({ ...snapshot, slow_phase: "first_response" })
  await advance(350)
  expect(title()).toBe(slow)
  state.tools = [{ tool: "metric_query", status: "running" }]
  await nextTick()

  const timeouts: RoundExecutionSnapshot["timeouts"] = [
    {
      id: "call-1",
      code: "MODEL_FIRST_RESPONSE_TIMEOUT",
      occurred_at: 30000,
      recovery: "retrying",
    },
  ]
  state.execution = { ...snapshot, model_phase: "retry_wait", timeouts }
  await nextTick()
  expect(title()).toBe("本次响应超时，即将重试…")

  state.execution = { ...snapshot, timeouts }
  await nextTick()
  expect(title()).toBe("本次响应超时，正在重试…")

  state.execution = { ...snapshot, model_phase: "streaming" }
  await nextTick()
  expect(title()).toBe("正在生成回答…")

  state.execution = { ...snapshot, slow_phase: "stream_idle" }
  await nextTick()
  state.pending = false
  await nextTick()
  expect(title()).toBe("执行过程")
  await advance(500)
  expect(title()).toBe("执行过程")
})

it("普通重试、历史已恢复的超时及此后的慢响应使用各自的文案", async () => {
  const { state, title } = mount(snapshot)
  state.execution = {
    ...snapshot,
    model_phase: "retry_wait",
    timeouts: [
      { id: "old", code: "MODEL_STREAM_IDLE_EXCEEDED", occurred_at: 1, recovery: "recovered" },
    ],
  }
  await nextTick()
  expect(title()).toBe("正在重试…")
  state.activities = [{ id: "model-retry:second", label: "重试模型服务", status: "running" }]
  state.execution = { ...state.execution, model_phase: "waiting", slow_phase: "stream_idle" }
  await nextTick()
  expect(title()).toBe("正在重试…")
  state.activities = []
  await nextTick()
  await advance(350)
  expect(title()).toBe(slow)
})

it("同一步连续重试按当前原因展示，重试结束后迟到的活动不能覆盖快照", async () => {
  const { state, title } = mount(snapshot)
  const timeouts: RoundExecutionSnapshot["timeouts"] = [
    { id: "first", code: "MODEL_FIRST_RESPONSE_TIMEOUT", occurred_at: 1000, recovery: "retrying" },
  ]
  state.execution = { ...snapshot, model_phase: "retry_wait", retry_reason: "timeout", timeouts }
  await nextTick()
  expect(title()).toBe("本次响应超时，即将重试…")
  state.execution = { ...snapshot, retry_reason: "timeout", timeouts }
  await nextTick()
  expect(title()).toBe("本次响应超时，正在重试…")

  for (const model_phase of ["retry_wait", "waiting"] as const) {
    state.execution = { ...snapshot, model_phase, retry_reason: "other", timeouts }
    await nextTick()
    expect(title()).toBe("正在重试…")
  }
  state.execution = { ...snapshot, retry_reason: null }
  state.activities = [{ id: "model-retry:first", label: "重试模型服务", status: "running" }]
  await nextTick()
  await advance(350)
  expect(title()).toBe(waiting)
  state.execution = { ...snapshot, model_phase: null, retry_reason: null }
  await nextTick()
  await advance(350)
  expect(title()).toBe("正在理解问题")
})

it("旧协议的慢响应同样过滤短提示，卸载清理未完成的切换", async () => {
  const { state, title } = mount()
  state.modelWait = "first_response"
  await nextTick()
  await advance(60)
  expect(title()).not.toBe(slow)
  expect(vi.getTimerCount()).toBe(1)
  unmount?.()
  unmount = undefined
  expect(vi.getTimerCount()).toBe(0)
})
