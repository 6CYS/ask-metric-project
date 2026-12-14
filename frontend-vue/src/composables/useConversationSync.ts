import { onActivated, onBeforeUnmount, onDeactivated, onMounted, watch } from "vue"

/** 只为缺少实时流的会话安排核对。上一批完成后再计时，避免慢请求叠加。 */
export function useConversationSync(
  needsCheck: () => boolean,
  refresh: (signal: AbortSignal, includeIdle: boolean) => Promise<void>,
) {
  let mounted = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let request: AbortController | undefined

  function schedule() {
    clearTimeout(timer)
    if (mounted && !document.hidden && !request && needsCheck()) {
      timer = setTimeout(() => check(false), 5000)
    }
  }

  function check(includeIdle: boolean) {
    if (!mounted || document.hidden || request || (!includeIdle && !needsCheck())) return
    clearTimeout(timer)
    const controller = new AbortController()
    request = controller
    const timeout = setTimeout(() => controller.abort("timeout"), 15000)
    refresh(controller.signal, includeIdle)
      .catch(() => console.warn("会话状态同步异常，将在下次核对时重试"))
      .finally(() => {
        clearTimeout(timeout)
        if (request === controller) {
          request = undefined
          schedule()
        }
      })
  }

  function resume() {
    return check(true)
  }

  function start() {
    if (mounted) return
    mounted = true
    window.addEventListener("focus", resume)
    window.addEventListener("online", resume)
    document.addEventListener("visibilitychange", resume)
    schedule()
  }

  function stop() {
    mounted = false
    clearTimeout(timer)
    request?.abort()
    request = undefined
    window.removeEventListener("focus", resume)
    window.removeEventListener("online", resume)
    document.removeEventListener("visibilitychange", resume)
  }

  watch(needsCheck, schedule)
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onBeforeUnmount(stop)
}
