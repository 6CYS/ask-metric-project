type JsonObject = Record<string, unknown>
export type ThinkingMode = "default" | "enabled" | "disabled" | "custom"
export type ThinkingProtocol = "thinking" | "enable_thinking" | "chat_template_kwargs"
export type SamplingDraft = {
  mode: ThinkingMode
  protocol: ThinkingProtocol
  effort: string
  temperature: number | null
  providerTemperature: boolean
  topP: number | null
  topK: number | null
  advanced: string
  customFields: string[]
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function withoutField(body: JsonObject, name: string, source: JsonObject, field: string) {
  const rest = { ...source }
  delete rest[field]
  if (Object.keys(rest).length) body[name] = rest
  else delete body[name]
}

// 多个开关或非标准协议不猜优先级，留在 JSON 区按原文编辑。
function extractThinking(body: JsonObject): Pick<SamplingDraft, "mode" | "protocol"> {
  const template = body.chat_template_kwargs
  const nested = isObject(template) && "enable_thinking" in template
  const count = ["thinking" in body, "enable_thinking" in body, nested].filter(Boolean).length
  if (!count) return { mode: "default", protocol: "thinking" }
  if (count === 1) {
    const thinking = body.thinking
    if (isObject(thinking) && (thinking.type === "enabled" || thinking.type === "disabled")) {
      withoutField(body, "thinking", thinking, "type")
      return { mode: thinking.type, protocol: "thinking" }
    }
    if (typeof body.enable_thinking === "boolean") {
      const mode = body.enable_thinking ? "enabled" : "disabled"
      delete body.enable_thinking
      return { mode, protocol: "enable_thinking" }
    }
    if (nested && typeof template.enable_thinking === "boolean") {
      withoutField(body, "chat_template_kwargs", template, "enable_thinking")
      return {
        mode: template.enable_thinking ? "enabled" : "disabled",
        protocol: "chat_template_kwargs",
      }
    }
  }
  return { mode: "custom", protocol: "thinking" }
}

export function decodeSampling(extra: JsonObject): SamplingDraft {
  const { temperature, top_p, top_k, reasoning_effort, ...body } = extra
  // 旧版厂商参数可能用 null 或非标准枚举。保留到 JSON 中，避免保存其他字段时静默删除。
  const customFields: string[] = []
  for (const [key, value] of Object.entries({ temperature, top_p, top_k, reasoning_effort })) {
    if (value === undefined || (key === "temperature" && value === null)) continue
    if (
      key === "reasoning_effort"
        ? typeof value === "string" && value !== ""
        : typeof value === "number"
    )
      continue
    body[key] = value
    customFields.push(key)
  }
  return {
    customFields,
    ...extractThinking(body),
    effort: typeof reasoning_effort === "string" ? reasoning_effort : "",
    temperature: typeof temperature === "number" ? temperature : null,
    providerTemperature: temperature === null,
    topP: typeof top_p === "number" ? top_p : null,
    topK: typeof top_k === "number" ? top_k : null,
    advanced: JSON.stringify(body, null, 2),
  }
}

const reserved = new Set([
  "model",
  "messages",
  "inputs",
  "input",
  "stream",
  "stream_options",
  "tools",
  "functions",
  "function_call",
  "max_tokens",
  "max_completion_tokens",
  "n",
  "headers",
  "base_url",
])

function checkFields(value: unknown, depth = 0) {
  if (depth > 8) throw new Error("扩展参数嵌套过深，最多支持 8 层。")
  if (value === null || typeof value !== "object") return
  for (const [key, child] of Object.entries(value)) {
    if (
      /^(?:api[_-]?key|access_?key|authorization|__proto__|prototype|constructor|access_token|password|secret_key|x-api-key|proxy-authorization)$/i.test(
        key,
      )
    )
      throw new Error("扩展参数不能包含密钥或保留字段。密钥请填入 API Key。")
    if (!depth && reserved.has(key.toLowerCase()))
      throw new Error(`扩展参数中的 ${key} 已由页面或系统管理，请移除重复字段。`)
    checkFields(child, depth + 1)
  }
}

export function encodeSampling(draft: SamplingDraft, original: JsonObject = {}): JsonObject {
  let body: unknown
  try {
    body = JSON.parse(draft.advanced.trim() || "{}")
  } catch {
    throw new Error("扩展参数 JSON 格式有误，请检查引号、逗号及括号。")
  }
  if (!isObject(body)) throw new Error("扩展参数必须是 JSON 对象。")
  checkFields(body)
  if ("store" in body && body.store !== false && body.store !== original.store)
    throw new Error("存储策略由系统管理，不能新增 store: true。请移除此字段或设为 false。")
  if (
    "tool_choice" in body &&
    body.tool_choice !== "auto" &&
    JSON.stringify(body.tool_choice) !== JSON.stringify(original.tool_choice)
  )
    throw new Error("工具选择由系统管理，扩展参数中的 tool_choice 仅支持 auto。")
  const template = body.chat_template_kwargs
  const thinking = body.thinking
  for (const [key, specified] of Object.entries({
    temperature: draft.providerTemperature || draft.temperature !== null,
    top_p: draft.topP !== null,
    top_k: draft.topK !== null,
    reasoning_effort: Boolean(draft.effort),
  })) {
    if (key in body && (specified || !draft.customFields.includes(key)))
      throw new Error(`扩展参数中的 ${key} 与推理或采样设置重复，请先移除。`)
  }
  if (draft.mode !== "custom") {
    if ("thinking" in body && (draft.mode === "default" || draft.protocol !== "thinking"))
      throw new Error("切换思考模式或格式前，请先在“高级扩展”中移除原有的 thinking 厂商参数。")
    if (
      "enable_thinking" in body ||
      (isObject(template) && "enable_thinking" in template) ||
      ("thinking" in body && (!isObject(thinking) || "type" in thinking))
    )
      throw new Error("扩展参数与深度思考设置重复，请在“推理与采样”中选择开关。")
    if (draft.mode !== "default") {
      if (draft.protocol === "thinking") {
        body.thinking = { ...(isObject(thinking) ? thinking : {}), type: draft.mode }
      } else if (draft.protocol === "enable_thinking") {
        body.enable_thinking = draft.mode === "enabled"
      } else {
        if (template !== undefined && !isObject(template))
          throw new Error("扩展参数 chat_template_kwargs 必须是 JSON 对象。")
        body.chat_template_kwargs = { ...template, enable_thinking: draft.mode === "enabled" }
      }
    }
  }
  if (draft.effort) body.reasoning_effort = draft.effort
  if (draft.providerTemperature) body.temperature = null
  else if (draft.temperature !== null) body.temperature = draft.temperature
  if (draft.topP !== null) body.top_p = draft.topP
  if (draft.topK !== null) body.top_k = draft.topK
  return body
}
