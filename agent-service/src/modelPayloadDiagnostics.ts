import {createHmac, randomBytes} from "node:crypto";

// 仅本进程内可比较；业务原文/数值不写日志，也不能靠公开字典反推出低熵字段。
const diagnosticKey = randomBytes(32);
const signature = (value: unknown) => createHmac("sha256", diagnosticKey).update(JSON.stringify(value) ?? "null").digest("hex");
export function modelPayloadDiagnostics(payload: Record<string, unknown>) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const system = messages.filter(message => message && typeof message === "object" &&
    ["system", "developer"].includes(String(message.role)));
  return {
    tools_bytes: Buffer.byteLength(JSON.stringify(tools)),
    system_bytes: Buffer.byteLength(JSON.stringify(payload.system ?? system)),
    final_payload_bytes: Buffer.byteLength(JSON.stringify(payload)),
    output_token_limit: payload.max_tokens ?? payload.max_completion_tokens ?? null,
    output_token_limit_field: "max_tokens" in payload ? "max_tokens" : "max_completion_tokens" in payload ? "max_completion_tokens" : null,
    system_signature: signature(payload.system ?? system),
    tools_signature: signature(tools), messages_signature: signature(messages),
    tool_names: tools.map(tool => tool?.function?.name ?? tool?.name ?? "unknown"),
    message_count: messages.length,
    messages: messages.map(message => ({role: typeof message?.role === "string" ? message.role : "unknown",
      bytes: Buffer.byteLength(JSON.stringify(message) ?? "null"), signature: signature(message)})),
    tool_choice: payload.tool_choice ?? "auto",
  };
}
