import { describe, expect, it } from "vitest";
import { inquiryResponse } from "../src/inquiry/runtime.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";
import type { BackendClient } from "../src/backendClient.js";
import {
  CONVERSATION_REPLY,
  CONVERSATION_ROUTE_CORRECTION,
  conversationRouteCorrectionId,
  createConversationReplyTool,
} from "../src/tools/turnContract.js";

const makeRequest = () => testRequestContext({} as BackendClient, new MemoryCommandBridge());
function answer(text: string): Parameters<typeof inquiryResponse>[0] {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "isolated",
    model: "isolated",
    timestamp: 0,
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

describe("自然正文与普通回复的交付选择", () => {
  const bodies = ["两家余额分别为100元和200元，相差100元。", "两家情况相近。"];
  it.each(bodies)("没有来源的正文只触发工具重选，不作为普通回复交付：%s", async (body) => {
    const request = makeRequest();
    const result = inquiryResponse(answer(body), request, []);
    const id = conversationRouteCorrectionId(request.operationId);
    const args = { reply_type: "runtime_recovery" };
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "toolCall", id, name: CONVERSATION_REPLY, arguments: args },
    ]);
    expect(request.conversationReplyRecovery).toEqual({
      toolCallId: id,
      reason: "route_correction",
    });
    const correction: unknown = await runTool(
      createConversationReplyTool(),
      args,
      request,
      undefined,
      id,
    );
    expect(correction).toMatchObject({
      details: { kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true },
    });
    expect(correction).not.toHaveProperty("terminate", true);
    expect(JSON.stringify(correction)).not.toContain(body);
  });
  it.each(bodies)("已取得本轮查询来源，直接正文仍交给报告入口核验：%s", (body) => {
    const request = makeRequest();
    const result = inquiryResponse(answer(body), request, [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 0,
        isError: false,
        details: {
          kind: "analysis_evidence",
          status: "succeeded",
          run_ref: "run-1",
          execution_turn_id: request.operationId,
        },
      },
    ]);
    expect(result.content).toEqual([
      {
        type: "toolCall",
        id: "inquiry-answer-op-1-0",
        name: "analysis_answer",
        arguments: { body },
      },
    ]);
  });
  it("显式普通回复仍使用原生工具调用，不根据措辞重新判断语义", () => {
    const request = makeRequest();
    const message = answer("");
    message.content = [
      {
        type: "toolCall",
        id: "reply",
        name: CONVERSATION_REPLY,
        arguments: { reply_type: "business_explanation", answer: "统计日期是指标对应的业务日期。" },
      },
    ];
    message.stopReason = "toolUse";
    expect(inquiryResponse(message, request, [])).toBe(message);
  });
});
