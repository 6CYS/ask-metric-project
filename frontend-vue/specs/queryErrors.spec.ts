import { describe, expect, it } from "vitest"
import { friendlyQueryError, withFailureNotice } from "../src/lib/queryErrors"

describe("结构化模型服务故障", () => {
  it.each([
    "MODEL_FIRST_RESPONSE_TIMEOUT",
    "MODEL_STREAM_IDLE_EXCEEDED",
    "MODEL_DEADLINE_EXCEEDED",
  ])("%s 使用统一的终态文案，快照和结束事件不会重复追加", (code) => {
    const copy = "响应超时，本轮未能生成完整回答。请稍后重试。"
    const snapshot = withFailureNotice({ content: "已取得步骤结果。" }, copy)
    expect(friendlyQueryError("upstream internal exception", code)).toBe(copy)
    expect(withFailureNotice(snapshot, friendlyQueryError(null, code)).content).toBe(
      `已取得步骤结果。\n${copy}`,
    )
  })
  it.each([
    ["MODEL_RATE_LIMITED", "请求较多"],
    ["MODEL_QUOTA_EXCEEDED", "额度"],
    ["MODEL_AUTHENTICATION_FAILED", "管理员"],
  ])("%s 解释具体原因，不泄漏上游细节", (code, expected) => {
    const message = friendlyQueryError("upstream internal exception /secret", code)
    expect(message).toContain(expected)
    expect(message).not.toContain("secret")
  })
})
