import { describe, expect, it } from "vitest"
import { decodeSampling, encodeSampling } from "@/lib/agentModelDraft"

describe("问数模型推理与采样参数", () => {
  it.each([
    { thinking: { type: "disabled" } },
    { thinking: { type: "enabled", budget: 100 }, reasoning_effort: "future" },
    { enable_thinking: false, top_k: 5, top_p: 0, temperature: 0, tool_choice: "auto" },
    { chat_template_kwargs: { enable_thinking: true, mode: "existing" }, top_p: 0.8 },
    { temperature: null, seed: 42 },
    { top_p: null, top_k: null, reasoning_effort: null },
    { top_k: -1, temperature: "vendor", reasoning_effort: { minimum: 10 } },
    { thinking: { type: "adaptive" }, enable_thinking: true },
    { thinking: false },
    { thinking: { type: "disabled" }, chat_template_kwargs: { custom: false } },
    {},
  ])("无损回读已有配置 %#", (original) => {
    const before = structuredClone(original)
    const draft = decodeSampling(original)
    expect(encodeSampling(draft)).toStrictEqual(before)
    expect(original).toStrictEqual(before)
  })

  it("区分未设置、显式零温度、由厂商决定，不能丢弃零值", () => {
    const draft = decodeSampling({ thinking: { type: "disabled" } })
    expect(draft.mode).toBe("disabled")
    expect(draft.temperature).toBeNull()
    expect(draft.providerTemperature).toBe(false)
    draft.mode = "default"
    expect(encodeSampling(draft)).toEqual({})
    draft.temperature = 0
    expect(encodeSampling(draft)).toEqual({ temperature: 0 })
    draft.providerTemperature = true
    expect(encodeSampling(draft)).toEqual({ temperature: null })
  })

  it("切换协议仅调整思考开关，保留其他模板参数和高级参数", () => {
    const draft = decodeSampling({
      chat_template_kwargs: { enable_thinking: true, field: "a" },
      seed: 42,
    })
    expect(draft.mode).toBe("enabled")
    expect(draft.protocol).toBe("chat_template_kwargs")
    draft.protocol = "thinking"
    draft.mode = "disabled"
    expect(encodeSampling(draft)).toEqual({
      chat_template_kwargs: { field: "a" },
      thinking: { type: "disabled" },
      seed: 42,
    })
    draft.protocol = "enable_thinking"
    expect(encodeSampling(draft)).toHaveProperty("enable_thinking", false)
  })

  it("切换思考协议或跟随默认时，要求用户先移除不再适用的厂商扩展", () => {
    const draft = decodeSampling({ thinking: { type: "enabled", budget: 100 } })
    draft.mode = "default"
    expect(() => encodeSampling(draft)).toThrow(/移除.*thinking/)
    draft.mode = "enabled"
    draft.protocol = "enable_thinking"
    expect(() => encodeSampling(draft)).toThrow(/移除.*thinking/)
    expect(JSON.parse(draft.advanced)).toEqual({ thinking: { budget: 100 } })
    draft.advanced = "{}"
    expect(encodeSampling(draft)).toEqual({ enable_thinking: true })
  })

  it("系统托管的选项允许原样保留和显式改成支持的值", () => {
    const old = { store: true, tool_choice: { type: "function", function: { name: "existing" } } }
    const draft = decodeSampling(old)
    expect(encodeSampling(draft, old)).toEqual(old)
    draft.advanced = '{"store":false,"tool_choice":"auto"}'
    expect(encodeSampling(draft, old)).toEqual({ store: false, tool_choice: "auto" })
    draft.advanced = '{"store":true}'
    expect(() => encodeSampling(draft)).toThrow(/系统/)
    for (const value of ["none", "required", { type: "function" }]) {
      draft.advanced = JSON.stringify({ tool_choice: value })
      expect(() => encodeSampling(draft, old)).toThrow(/系统/)
    }
  })

  it.each([
    "[]",
    "{",
    '{"temperature": 1}',
    '{"model":"changed"}',
    '{"thinking":{"type":"enabled"}}',
    '{"enable_thinking":true}',
    '{"chat_template_kwargs":{"enable_thinking":false}}',
    '{"extra":{"api_key":"invalid"}}',
    '{"messages":[]}',
    '{"__proto__":{}}',
  ])("拒绝 JSON 错误、密钥和重复字段 %#", (raw) => {
    const draft = decodeSampling({})
    draft.advanced = raw
    expect(() => encodeSampling(draft)).toThrow()
  })
})
