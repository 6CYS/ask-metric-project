import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  isRetryableAssistantError,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { BackendClient } from "../src/backendClient.js";
import { loadConfig } from "../src/config.js";
import { HarnessHost } from "../src/harnessHost.js";
import { inquiryResponse } from "../src/inquiry/runtime.js";
import { NativeSessionStore } from "../src/nativeSessions.js";
import { projectEntries } from "../src/sessionProjection.js";
import {
  CONVERSATION_REPLY,
  CONVERSATION_ROUTE_CORRECTION,
  conversationRouteCorrectionId,
  createConversationReplyTool,
} from "../src/tools/turnContract.js";
import { PARTIAL_ANALYSIS } from "../src/tools/partialAnalysis.js";
import { MemoryCommandBridge, TEST_ACTOR, testRequestContext } from "../src/tools/testUtils.js";

const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
const model: Model<"openai-completions"> = {
  id: "isolated",
  name: "isolated",
  api: "openai-completions",
  provider: "isolated",
  baseUrl: "https://unused.invalid",
  reasoning: false,
  input: ["text"],
  contextWindow: 128000,
  maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function truncated(text = "未完整生成的分析987654元"): Parameters<typeof inquiryResponse>[0] {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: 0,
    stopReason: "length",
    usage: {
      input: 0,
      output: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function evidence(operationId = request.operationId): AgentMessage {
  return {
    role: "toolResult",
    toolName: "metric_query",
    toolCallId: "query",
    timestamp: 0,
    content: [],
    isError: false,
    details: {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "current-run",
      scope_id: operationId,
      execution_turn_id: operationId,
    },
  };
}

describe("模型输出截断的交付边界", () => {
  it.each(["未完整生成的分析987654元", ""])(
    "无本轮证据只允许一次工具重选，再次截断显式失败且不交付草稿：%s",
    (text) => {
      const current = testRequestContext({} as BackendClient, new MemoryCommandBridge());
      const first = inquiryResponse(truncated(text), current, []);
      const id = conversationRouteCorrectionId(current.operationId);
      expect(first.stopReason).toBe("toolUse");
      expect(first.content).toEqual([
        {
          type: "toolCall",
          id,
          name: CONVERSATION_REPLY,
          arguments: { reply_type: "runtime_recovery" },
        },
      ]);
      expect(current.conversationReplyRecovery).toEqual({
        toolCallId: id,
        reason: "route_correction",
      });
      const result = inquiryResponse(truncated(text), current, [
        {
          role: "toolResult",
          toolName: CONVERSATION_REPLY,
          toolCallId: id,
          timestamp: 0,
          isError: false,
          content: [],
          details: { kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true },
        },
      ]);
      expect(result).toMatchObject({ stopReason: "error", content: [] });
      expect(result.errorMessage).toContain("MODEL_OUTPUT_TRUNCATED");
      expect(isRetryableAssistantError(result)).toBe(false);
    },
  );

  it("有本轮证据时只走既有部分交付，不保留截断草稿", () => {
    const result = inquiryResponse(truncated(), request, [evidence()]);
    expect(result).toMatchObject({
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: `inquiry-recovery-${request.operationId}`,
          name: PARTIAL_ANALYSIS,
          arguments: { reason: "model_failure" },
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("987654");
  });

  it("历史证据不能将截断恢复成本轮成功回答", () => {
    expect(inquiryResponse(truncated(), request, [evidence("old-operation")])).toMatchObject({
      stopReason: "error",
      content: [],
    });
  });

  it("预算内的截断工具调用保留原生 length 状态", () => {
    const message = truncated();
    message.content.push({
      type: "toolCall",
      id: "cut",
      name: "analysis_answer",
      arguments: { body: "草稿" },
    });
    expect(inquiryResponse(message, request, [evidence()])).toBe(message);
  });

  it.each([true, false])("预算耗尽后不再循环截断工具；存在当前来源=%s", (current) => {
    const message = truncated();
    message.content.push({
      type: "toolCall",
      id: "cut",
      name: "analysis_answer",
      arguments: { body: "草稿" },
    });
    const messages: AgentMessage[] = [
      ...Array.from({ length: 16 }, () =>
        evidence(current ? request.operationId : "old-operation"),
      ),
      ...Array.from({ length: 2 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: `invalid-${index}`,
        timestamp: 0,
        content: [],
        isError: true,
      })),
    ];
    const result = inquiryResponse(message, request, messages);
    expect(JSON.stringify(result.content)).not.toContain("草稿");
    if (current)
      expect(result.content).toEqual([
        {
          type: "toolCall",
          id: `inquiry-recovery-${request.operationId}`,
          name: PARTIAL_ANALYSIS,
          arguments: { reason: "model_failure" },
        },
      ]);
    else expect(result).toMatchObject({ stopReason: "error", content: [] });
  });

  it.each([true, false])("调查预算关闭后不再执行截断调查；存在当前来源=%s", (current) => {
    const message = truncated();
    message.content = [{ type: "toolCall", id: "cut-query", name: "metric_query", arguments: {} }];
    const messages = Array.from({ length: 16 }, () =>
      evidence(current ? request.operationId : "old-operation"),
    );
    const result = inquiryResponse(message, request, messages);
    if (current)
      expect(result.content).toEqual([
        {
          type: "toolCall",
          id: `inquiry-recovery-${request.operationId}`,
          name: PARTIAL_ANALYSIS,
          arguments: { reason: "model_failure" },
        },
      ]);
    else expect(result).toMatchObject({ stopReason: "error", content: [] });
  });

  it("原生宿主重选工具后仍截断则明确失败，历史也不展示草稿", async () => {
    const directory = await mkdtemp(join(tmpdir(), "inquiry-truncation-"));
    const store = new NativeSessionStore(directory);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    let calls = 0;
    const stream: ProviderStreams["streamSimple"] = (_model, context, options) => {
      if (++calls > 2) throw new Error("截断后只允许一次工具重选");
      const events = createAssistantMessageEventStream();
      const message = truncated();
      void (async () => {
        await options?.onPayload?.({ messages: context.messages, tools: [] }, model);
        events.push({ type: "start", partial: message });
        events.push({ type: "done", reason: "length", message });
        events.end(message);
      })().catch((error: unknown) =>
        events.end({ ...message, stopReason: "error", errorMessage: String(error) }),
      );
      return events;
    };
    const models = createModels();
    models.setProvider(
      createProvider({
        id: model.provider,
        name: model.name,
        models: [model],
        auth: {
          apiKey: {
            name: "isolated",
            resolve: () => Promise.resolve({ auth: { apiKey: "unused" } }),
          },
        },
        api: { stream, streamSimple: stream },
      }),
    );
    const config = loadConfig({
      AGENT_MODEL_API_KEY: "unused",
      AGENT_MODEL_BASE_URL: model.baseUrl,
      AGENT_MODEL_NAME: model.id,
      AGENT_DATA_DIR: directory,
      AGENT_COMPACTION_ENABLED: "false",
    });
    const host = new HarnessHost(config, () => ({ models, model }), store, [
      createConversationReplyTool(),
    ]);
    try {
      const session = await host.createSession(TEST_ACTOR);
      const result = await host.runPrompt(
        session,
        {
          protocol_version: 3,
          request_id: "truncated",
          message: "说明当前存款情况",
        },
        { actor: TEST_ACTOR, backend: {} as BackendClient },
      );
      expect(result).toMatchObject({
        ok: true,
        outcome: { kind: "settled", outcome: { status: "failed" } },
      });
      expect(calls).toBe(2);
      const entries = await session.lane.findEntries(
        { type: "message", order: "oldestFirst" },
        BACKGROUND_CONTEXT,
      );
      const receipts = entries.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
      );
      expect(receipts).toMatchObject([
        {
          toolName: CONVERSATION_REPLY,
          isError: false,
          details: { kind: CONVERSATION_ROUTE_CORRECTION, status: "retry", no_new_evidence: true },
        },
      ]);
      const answers = projectEntries(entries).filter((item) => item.role === "assistant");
      expect(answers).toHaveLength(1);
      expect(answers[0]?.text).not.toBe("");
      expect(answers[0]).toMatchObject({ error_code: "MODEL_OUTPUT_TRUNCATED", retryable: false });
      expect(JSON.stringify(answers)).not.toContain("987654");
      const responseLogs = log.mock.calls.flatMap(([line]) =>
        typeof line === "string" && line.includes('"event":"model_response"')
          ? [JSON.parse(line) as Record<string, unknown>]
          : [],
      );
      expect(responseLogs).toHaveLength(2);
      for (const [index, response] of responseLogs.entries())
        expect(response).toMatchObject({
          request_id: "truncated",
          session_id: session.sessionId,
          call_seq: index + 1,
          stop_reason: "length",
          content_block_count: 1,
          content_blocks: [{ type: "text", bytes: Buffer.byteLength("未完整生成的分析987654元") }],
        });
      expect(JSON.stringify(responseLogs)).not.toContain("987654");
    } finally {
      await host.close();
      await store.close();
      log.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
