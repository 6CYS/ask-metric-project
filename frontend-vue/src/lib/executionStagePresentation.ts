import { computed, ref, watch } from "vue"
import { toolCallLabel, type ToolCallStep } from "@/lib/toolCallSummary"
import type { RoundExecutionSnapshot } from "@/types/roundExecution"

interface ExecutionStageInput {
  pending: boolean
  hasAnswer?: boolean
  execution?: RoundExecutionSnapshot
  modelWait?: RoundExecutionSnapshot["slow_phase"]
  tools: ToolCallStep[]
  activities?: { id: string; label: string; status: string }[]
}

type Stage = { kind: "progress" | "model_wait" | "slow" | "immediate"; title: string }

const modelWaiting: Stage = { kind: "model_wait", title: "正在处理问题…" }
const stageStabilizationMs = 200
const modelWaitStabilizationMs = 350

export function isRunningModelRetry(activity: { id: string; status: string }) {
  return activity.status === "running" && activity.id.startsWith("model-retry:")
}

export function currentRetryReason(execution?: RoundExecutionSnapshot) {
  if (!execution || execution.retry_reason !== undefined) return execution?.retry_reason
  // 旧快照不区分同一步的多次重试，只能在等待阶段沿用最后一次超时记录。
  if (execution.model_phase !== "waiting" && execution.model_phase !== "retry_wait")
    return undefined
  const timeouts = execution.timeouts ?? []
  if (timeouts[timeouts.length - 1]?.recovery === "retrying") return "timeout"
  return execution.model_phase === "retry_wait" ? "other" : undefined
}

export function useExecutionStageTitle(input: ExecutionStageInput) {
  const nextStage = computed<Stage>(() => {
    const execution = input.execution
    if (!input.pending || typeof execution?.ended_at === "number")
      return { kind: "immediate", title: "执行过程" }
    const reason = currentRetryReason(execution)
    if (reason === "timeout")
      return {
        kind: "immediate",
        title:
          execution?.model_phase === "retry_wait"
            ? "本次响应超时，即将重试…"
            : "本次响应超时，正在重试…",
      }
    if (reason === "other") return { kind: "immediate", title: "正在重试…" }
    if (execution?.model_phase === "streaming" || input.hasAnswer)
      return { kind: "immediate", title: "正在生成回答…" }
    const running = input.tools.find((call) => call.status === "running")
    if (running) return { kind: "progress", title: `正在${toolCallLabel(running.tool)}` }
    if (reason === undefined && input.activities?.some(isRunningModelRetry))
      return { kind: "immediate", title: "正在重试…" }
    if (execution ? execution.slow_phase : input.modelWait)
      return { kind: "slow", title: "仍在处理，耗时较长" }
    if (execution?.model_phase === "waiting") return modelWaiting

    const activity = input.activities?.find(
      (item) => item.status === "running" && !isRunningModelRetry(item),
    )
    return {
      kind: "progress",
      title: activity?.label ?? (input.tools.length ? "正在整理结果" : "正在理解问题"),
    }
  })
  const displayed = ref(nextStage.value.kind === "slow" ? modelWaiting : nextStage.value)
  watch(
    [() => nextStage.value.kind, () => nextStage.value.title],
    ([kind, title], _previous, onCleanup) => {
      if (kind === displayed.value.kind && title === displayed.value.title) return
      if (kind === "immediate") {
        displayed.value = { kind, title }
        return
      }
      // 同一页面阶段的重复快照只刷新统计，稳定窗口从实际阶段变化开始。
      const delay =
        kind === "slow" || (kind === "model_wait" && displayed.value.kind === "slow")
          ? modelWaitStabilizationMs
          : stageStabilizationMs
      const timer = setTimeout(() => {
        displayed.value = { kind, title }
      }, delay)
      onCleanup(() => clearTimeout(timer))
    },
    { immediate: true },
  )
  return computed(() => displayed.value.title)
}
