/** Chrome 83 缺少 AbortSignal 的静态组合方法，也不会随 abort 传递超时原因。 */
export async function withAdminSignal<T>(
  external: AbortSignal | undefined,
  send: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 30_000,
  timeoutError = () => new Error("请求超时，请稍后重试。"),
): Promise<T> {
  const controller = new AbortController()
  let stopped: Error | undefined
  function stop(reason: Error) {
    if (stopped) return
    stopped = reason
    controller.abort(reason)
  }
  const cancelled = () =>
    external?.reason instanceof Error ? external.reason : new DOMException("已取消", "AbortError")
  if (external?.aborted) throw cancelled()
  const forwardAbort = () => stop(cancelled())
  external?.addEventListener("abort", forwardAbort, { once: true })
  const timer = setTimeout(() => stop(timeoutError()), timeoutMs)
  let result: T
  try {
    result = await send(controller.signal)
  } catch (cause) {
    throw stopped ?? cause
  } finally {
    clearTimeout(timer)
    external?.removeEventListener("abort", forwardAbort)
  }
  // 请求被取消时，已开始的响应解析仍可能成功结束。
  if (stopped) throw stopped
  return result
}
