import { RoundDiagnostics } from "../src/inquiryDiagnostics.js";
import {
  BACKGROUND_CONTEXT,
  operationResult,
  type Entry,
  type HarnessEvent,
  type LaneSnapshot,
  type OperationResultRecord,
  type WatchHandle,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { RoundExecution } from "../src/roundExecution.js";
import { loadConfig } from "../src/config.js";
import {createSessionEvaluationClient} from "../src/evaluation/sessionClient.js";
import {
  type AdmitOutcome,
  type DriveOutcomeResult,
  HarnessHost,
  type HostedSession,
} from "../src/harnessHost.js";
import type { NativeSessionStore } from "../src/nativeSessions.js";
import type { AskMetricRequestContext } from "../src/requestContext.js";
import { createApp, createHistoryAuthorizer, redactInaccessibleHistory } from "../src/routes.js";
import type {ProjectedMessage} from "../src/sessionProjection.js";
import { MemoryCommandBridge, TEST_ACTOR, testRequestContext } from "../src/tools/testUtils.js";

const preview = vi.hoisted(() =>
  vi.fn<
    (
      body: string,
      request: AskMetricRequestContext,
      signal: AbortSignal,
    ) => Promise<string | undefined>
  >(),
);
vi.mock("../src/inquiry/reportTool.js", async (original) => ({
  ...(await original<typeof import("../src/inquiry/reportTool.js")>()),
  createInquiryReportPreview: () => preview,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const reportBody = "已取得事实{{e1.v1}}。\n\n";
const planningText = "让我检查当前查询结果，再整理业务结论。";
const message: AssistantMessage = {
  role: "assistant",
  content: [
    { type: "text", text: planningText },
    { type: "toolCall", id: "answer-1", name: "analysis_answer", arguments: { body: reportBody } },
  ],
  api: "openai-completions",
  provider: "isolated",
  model: "isolated",
  timestamp: 0,
  stopReason: "toolUse",
  usage: {
    input: 0,
    output: 0,
    totalTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
  },
};
const update: HarnessEvent = {
  type: "message_update",
  runId: "op-1",
  lane: "main",
  message,
  event: {
    type: "toolcall_delta",
    contentIndex: 1,
    delta: JSON.stringify({ body: reportBody }),
    partial: message,
  },
};

// 路由使用真实 Hono SSE 与投影器；原生宿主和报告校验是独立边界，不调用模型或业务服务。
function fixture(snapshotAnswer = false, database = false) {
  const storedResults: OperationResultRecord[] = [];
  const backend = new BackendClient("https://unused.invalid", "previous-token", 1000);
  const request = testRequestContext(backend, new MemoryCommandBridge(), {
    answerStream: { callSeq: 1, mode: "text" },
  });
  const snapshot = {
    transcript: [],
    operation: {
      id: "op-1",
      kind: "run",
      runningTools: [],
      ...(snapshotAnswer ? { streamingMessage: message } : {}),
    },
  } as unknown as LaneSnapshot;
  let listener: Parameters<WatchHandle<LaneSnapshot>["start"]>[0] | undefined;
  const ready = deferred<void>();
  const unsubscribe = vi.fn();
  const watch: WatchHandle<LaneSnapshot> = {
    snapshot,
    start: (callback) => {
      listener = callback;
      ready.resolve();
    },
    unsubscribe,
    resnapshot: () => Promise.resolve(snapshot),
  };
  const hosted = {
    sessionId: "session-1",
    ownerUserId: TEST_ACTOR.id,
    activeRequest: request,
    open: [],
    session: {
      getName: () => Promise.resolve("已有会话"),
      scanValues: () => Promise.resolve(storedResults.map((value, seq) => ({
        address: operationResult(value.operationId), value, seq,
      }))),
    },
    lane: {
      findEntries: () => Promise.resolve(snapshot.transcript),
      inspectExecution: () => Promise.resolve({ current: snapshot.operation }),
    },
  } as unknown as HostedSession;
  const admitted: Extract<AdmitOutcome, { ok: true }> = {
    ok: true,
    operationId: "op-1",
    request,
    context: BACKGROUND_CONTEXT,
  };
  const drive = deferred<DriveOutcomeResult>();
  const admitPrompt = vi.fn(() => Promise.resolve(admitted));
  const drivePrompt = vi.fn(() => drive.promise);
  const resumeOpenOperations = vi.fn(() => Promise.resolve(0));
  const abort = vi.fn(() => Promise.resolve());
  const host = {
    openSession: () => Promise.resolve(hosted),
    viewSession: () => Promise.resolve(hosted),
    releaseView: () => Promise.resolve(),
    retain: () => () => {},
    releaseIdle: () => Promise.resolve(),
    watch: () => Promise.resolve(watch),
    admitPrompt,
    drivePrompt,
    resumeOpenOperations,
    abort,
    requestExecutions: (session: HostedSession) => HarnessHost.prototype.requestExecutions(session),
    recordRequestTiming: () => Promise.resolve(),
  } as unknown as HarnessHost;
  const config = loadConfig({
    AGENT_MODEL_API_KEY: "unused",
    AGENT_MODEL_BASE_URL: "https://unused.invalid",
    AGENT_MODEL_NAME: "isolated",
    AGENT_ANSWER_STREAMING: "true",
    BUSINESS_CONFIGURATION_STORAGE: database ? "database" : "file",
  });
  const app = createApp(config, host, {} as NativeSessionStore);
  const emit = async (event: HarnessEvent) => {
    await ready.promise;
    await listener?.(event, BACKGROUND_CONTEXT);
  };
  const finish = async () => {
    drive.resolve({ ok: false, code: "SESSION_CLOSED", message: "隔离测试完成" });
    await emit({
      type: "run_end",
      lane: "main",
      runId: "op-1",
      status: "completed",
      fromTipId: null,
      tipId: null,
      endedAt: 0,
    });
  };
  const open = (method: "GET" | "POST", declared = true, evaluationRequest = false) =>
    app.request(`/sessions/session-1/${method === "GET" ? "stream" : "prompt"}`, {
      method,
      headers: {
        Authorization: "Bearer current-token",
        "Content-Type": "application/json",
        ...(declared ? { "X-Agent-Answer-Streaming": "v1" } : {}),
      },
      ...(method === "POST"
        ? {
            body: JSON.stringify({ protocol_version: 3, request_id: "req-1", message: "查询指标" }),
          }
        : {}),
    }, evaluationRequest ? {evaluationRequest: true} : {});
  const detail = () =>
    app.request("/sessions/session-1", {
      headers: { Authorization: "Bearer current-token" },
    });
  return {
    snapshot,
    storedResults,
    request,
    hosted,
    unsubscribe,
    admitPrompt,
    drivePrompt,
    resumeOpenOperations,
    abort,
    ready: ready.promise,
    emit,
    finish,
    drive,
    open,
    detail,
  };
}

function snapshots(text: string): Array<Record<string, unknown>> {
  return text.split("\n\n").flatMap((frame) => {
    if (!frame.startsWith("event: snapshot\n")) return [];
    const data = frame.split("\n").find((line) => line.startsWith("data: "));
    return data ? [JSON.parse(data.slice(6)) as Record<string, unknown>] : [];
  });
}

const backendTokens: Array<string | null> = [];
beforeEach(() => {
  backendTokens.length = 0;
  vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const address = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (!address.endsWith("/api/v1/auth/me")) throw new Error("隔离路由测试不能访问业务接口");
    backendTokens.push(new Headers(init?.headers).get("Authorization"));
    return Promise.resolve(Response.json(TEST_ACTOR));
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  preview.mockReset();
  preview.mockResolvedValue("已核验的公开正文。\n\n");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("正文 SSE 的观察边界", () => {
  it.each(["GET", "POST"] as const)("%s 数据库版本启用流式时不能被启动占位配置覆盖", async method => {
    const test = fixture(false, true);
    expect(await (await test.detail()).json()).toMatchObject({answer_stream: {call_seq: 1}});
    const response = await test.open(method);
    const body = response.text();
    await test.emit(update);
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    await test.finish();
    expect(await body).toContain("event: answer_delta");
  });

  it.each([false, true])("文件配置按内部调用身份提供测评用量，普通聊天不附带（%s）", async (internal) => {
    const test = fixture();
    const collector = RoundDiagnostics.create({
      session_id:"session-1", request_id:"req-1",operation_id:"op-1",model_name:"test",
      model_context_window:1000,model_max_tokens:100,first_response_timeout_ms:null,
      stream_idle_timeout_ms:null,max_retries:0,config_version:null,skill_version:null,
      topic_version:null,app_version:null,
    }, () => Promise.resolve());
    if (!collector) throw new Error("missing collector");
    test.request.diagnostics = collector;
    collector.startModel({});
    const response = await test.open("POST", true, internal);
    const reading = response.text();
    await test.ready;
    await test.finish();
    const terminal = (await reading).split("\n\n").find(frame => frame.startsWith("event: run_terminal\n"));
    expect(terminal).toBeDefined();
    expect(terminal?.includes('"usage":')).toBe(internal);
    await collector.finish("completed");
  });

  it("数据库版本禁用正文预览时不调用报告服务", async () => {
    const test = fixture(false, true);
    test.request.answerStream = {callSeq: 1, mode: "none"};
    const response = await test.open("POST");
    const body = response.text();
    await test.emit(update);
    await test.finish();
    expect(await body).not.toContain("event: answer_delta");
    expect(preview).not.toHaveBeenCalled();
  });

  it("刷新及重连只暂缓本轮在重试的模型错误，保留上轮失败和重试耗尽的终态", async () => {
    const test = fixture();
    const execution = new RoundExecution({request_id: test.request.requestId, operation_id: "op-1"}, Date.now());
    test.request.execution = execution;
    const code = "MODEL_FIRST_RESPONSE_TIMEOUT";
    for (const id of ["old", test.request.requestId]) {
      test.snapshot.transcript.push({id, parentId: id === "old" ? null : "old-failed", seq: 1, timestamp: 0,
        type: "message", message: {role: "user", content: "查询", timestamp: 0, requestId: id,
          businessProtocol: "semantic_v2"}} as Entry,
      {id: `${id}-failed`, parentId: id, seq: 2, timestamp: 1, type: "message", message: {
        ...message, content: [], stopReason: "error", errorMessage: code,
      }});
    }
    execution.endModel(execution.startModel(), code);
    execution.retryScheduled("step", code);
    const detail = await (await test.detail()).json() as {messages: {entry_id: string}[]};
    execution.retryStarted("step");
    const waiting = await (await test.detail()).json() as {messages: {entry_id: string}[]};
    // 已推送第一段正文，但原生助手响应还未落盘，重连仍只能读到前一次失败。
    execution.markFinalAnswer();
    const body = (await test.open("GET")).text();
    await test.ready;
    execution.retryEnded(false);
    execution.finish();
    await test.emit({type: "run_end", lane: "main", runId: "op-1", status: "failed", fromTipId: "old-failed",
      tipId: `${test.request.requestId}-failed`, endedAt: 1, error: {code, message: "failed"}});
    const [pending, final] = snapshots(await body);
    expect(detail.messages.map(item => item.entry_id)).toEqual(["old", "old-failed", test.request.requestId]);
    expect(waiting.messages).toEqual(detail.messages);
    expect(pending?.messages).toEqual(detail.messages);
    expect(final?.messages).toHaveLength(4);
    expect(final?.messages).toContainEqual(expect.objectContaining({entry_id: `${test.request.requestId}-failed`, error_code: code}));
  });

  it.each(["GET", "POST"] as const)("%s 的限流终态与历史使用相同的安全错误分类", async method => {
    const test = fixture();
    test.snapshot.transcript.push({id: "user", parentId: null, seq: 1, timestamp: 0, type: "message",
      message: {role: "user", content: [{type: "text", text: "查询"}], timestamp: 0, businessProtocol: "semantic_v2"}} as Entry,
    {id: "failed", parentId: "user", seq: 2, timestamp: 1, type: "message", message: {
      ...message, content: [], stopReason: "error", errorMessage: "429 insufficient_quota private-gateway-secret",
    }});
    const response = await test.open(method);
    const body = response.text();
    await test.ready;
    if (method === "POST") test.drive.resolve({ok: true, operationId: "op-1", outcome: {kind: "settled", outcome: {
      operationId: "op-1", kind: "run", status: "failed", fromTipId: null, tipId: "failed", startedAt: 0, endedAt: 1,
    }}});
    else await test.emit({type: "run_end", lane: "main", runId: "op-1", status: "failed", fromTipId: null,
      tipId: "failed", endedAt: 1, error: {code: "MODEL_RESPONSE_FAILED", message: "failed"}});
    const text = await body;
    const terminal = text.split("\n\n").find(frame => frame.startsWith("event: run_terminal\n"));
    expect(terminal).toContain('"error_code":"MODEL_QUOTA_EXCEEDED"');
    expect(terminal).toContain('"retryable":false');
    expect(text).not.toContain("private-gateway-secret");
  });
  it("GET 活动观察在 150 秒静默期间持续发送 progress，终态后释放心跳", async () => {
    vi.useFakeTimers();
    const test = fixture();
    test.request.execution = new RoundExecution({ request_id: "request-1", operation_id: "op-1" }, Date.now());
    const response = await test.open("GET");
    let text = "";
    const decoder = new TextDecoder();
    if (!response.body) throw new Error("缺少 SSE 响应流");
    const consumed = response.body.pipeTo(new WritableStream<Uint8Array>({
      write: (chunk) => { text += decoder.decode(chunk); },
    }));
    try {
      await test.ready;
      await vi.advanceTimersByTimeAsync(150_000);
      const progress = text.split("\n\n").filter(frame => frame.startsWith("event: progress\n"))
        .map(frame => JSON.parse(frame.split("\ndata: ")[1] ?? "null") as Record<string, unknown>);
      expect(progress).toHaveLength(10);
      const execution = (total_ms: number): unknown => expect.objectContaining({ operation_id: "op-1", total_ms });
      expect(progress[0]).toEqual({ protocol_version: 3, session_id: "session-1", execution: execution(15_000), model_wait: null });
      expect(progress.at(-1)).toEqual({ protocol_version: 3, session_id: "session-1", execution: execution(150_000), model_wait: null });
      expect(text).not.toContain("event: run_terminal");
      expect(test.admitPrompt).not.toHaveBeenCalled();
      expect(test.drivePrompt).not.toHaveBeenCalled();
    } finally {
      await test.finish();
      await consumed;
    }
    expect(text).toContain("event: run_terminal");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("重连窗口即时收到本轮等待和恢复，其他操作的通知不串入", async () => {
    const test = fixture();
    test.request.modelWait = "first_response";
    const response = await test.open("GET");
    const body = response.text();
    await test.ready;
    try {
      for (const notify of test.hosted.modelWaitObservers ?? []) {
        notify("other-op", "first_response");
        notify("op-1", null);
        notify("op-1", "stream_idle");
        notify("op-1", null);
      }
    } finally {
      await test.finish();
    }
    const text = await body;
    expect(snapshots(text)[0]?.model_wait).toBe("first_response");
    const phases = text.split("\n\n").filter(frame => frame.startsWith("event: model_wait\n"))
      .map(frame => (JSON.parse(frame.split("\ndata: ")[1] ?? "null") as Record<string, unknown>).phase);
    expect(phases).toEqual([null, "stream_idle", null]);
    expect(test.hosted.modelWaitObservers?.size).toBe(0);
    expect(text).not.toContain("event: progress");
  });

  it.each(["live", "snapshot", "recovery", "unbound-end", "other-operation", "denied"] as const)(
    "单实例提问断开后，重连收到 %s 预览时按来源和权限更新阶段", async source => {
      const test = fixture(source === "snapshot");
      const execution = new RoundExecution({request_id: test.request.requestId, operation_id: test.request.operationId}, Date.now());
      test.request.execution = execution;
      execution.startModel();
      if (source === "denied") preview.mockRejectedValue(new BackendApiError(403, "来源权限已撤销"));
      const post = await test.open("POST");
      const reader = post.body!.getReader();
      await reader.read();
      await vi.waitFor(() => expect(test.drivePrompt).toHaveBeenCalledOnce());
      await reader.cancel();
      await vi.waitFor(() => expect(test.unsubscribe).toHaveBeenCalledOnce());
      const get = await test.open("GET");
      let text = "";
      const decoder = new TextDecoder();
      const consumed = get.body!.pipeTo(new WritableStream<Uint8Array>({
        write(chunk) { text += decoder.decode(chunk); },
      }));
      try {
        await vi.waitFor(() => expect(test.resumeOpenOperations).toHaveBeenCalledOnce());
        if (source === "unbound-end") await test.emit({type: "message_end", lane: "main", message});
        else if (source !== "snapshot") await test.emit({...update, runId: source === "other-operation" ? "other-op" : "op-1",
          ...(source === "recovery" ? {recovery: true} : {})});
        if (source === "denied") await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
        if (source !== "denied" && source !== "other-operation")
          await vi.waitFor(() => expect(text).toContain("已核验的公开正文。"));
        expect(execution.snapshot().model_phase).toBe(source === "live" ? "streaming" : "waiting");
      } finally {
        await test.finish();
        await consumed;
      }
      if (source === "denied" || source === "other-operation") expect(text).not.toContain("event: answer_delta");
      expect(test.drivePrompt).toHaveBeenCalledOnce();
    },
  );

  it("GET 断开释放心跳且不中止活动操作", async () => {
    vi.useFakeTimers();
    const test = fixture();
    const response = await test.open("GET");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("缺少 SSE 响应流");
    try {
      await reader.read();
      await test.ready;
      expect(vi.getTimerCount()).toBe(1);
      expect(test.hosted.modelWaitObservers?.size).toBe(1);
      await reader.cancel();
      expect(test.hosted.modelWaitObservers?.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(test.abort).not.toHaveBeenCalled();
    } finally {
      await reader.cancel();
      await test.finish();
    }
  });

  it("GET 恢复失败后交付错误并释放心跳", async () => {
    vi.useFakeTimers();
    const test = fixture();
    test.resumeOpenOperations.mockRejectedValueOnce(new Error("隔离的恢复失败"));
    const text = await (await test.open("GET")).text();
    expect(text).toContain("event: error");
    expect(text).not.toContain("event: run_terminal");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("GET 无活动操作直接交付终态，不发送心跳", async () => {
    vi.useFakeTimers();
    const test = fixture();
    test.snapshot.operation = null;
    const text = await (await test.open("GET")).text();
    expect(text).toContain("event: run_terminal");
    expect(text).not.toContain("event: progress");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["model", "tool"] as const)("%s阶段停止后，详情刷新与只读重连均保留停止且不重新执行", async phase => {
    const test = fixture();
    const entries: Entry[] = [{id: "question", parentId: null, seq: 1, timestamp: 1, type: "message",
      message: {role: "user", content: "查看存款", timestamp: 1}}];
    if (phase === "tool") entries.push(
      {id: "calling", parentId: "question", seq: 2, timestamp: 2, type: "message", message: {
        ...message, content: [{type: "toolCall", id: "query", name: "metric_search", arguments: {keywords: ["存款"]}}],
      }},
      {id: "interrupted", parentId: "calling", seq: 3, timestamp: 3, type: "message", message: {
        role: "toolResult", toolCallId: "query", toolName: "metric_search", isError: true, timestamp: 3,
        content: [{type: "text", text: "Abort requested"}],
      }},
    );
    test.snapshot.transcript = entries;
    test.snapshot.operation = null;
    test.storedResults.push({operationId: "op-1", kind: "run", status: "aborted", fromTipId: null,
      tipId: phase === "tool" ? "interrupted" : "question", startedAt: 1, endedAt: 4});
    const detail = await (await test.detail()).json() as {messages: unknown[]};
    expect(detail.messages.at(-1)).toMatchObject({role: "assistant", text: "已停止生成。"});
    const states = snapshots(await (await test.open("GET")).text());
    expect(states[0]?.messages).toEqual(detail.messages);
    expect(states[0]).toMatchObject({running: false, answer_stream: null});
    expect(test.admitPrompt).not.toHaveBeenCalled();
    expect(test.drivePrompt).not.toHaveBeenCalled();
  });

  it("详情与重连快照提供同一活动正文身份，即使工具已开始而原生快照不再含正文", async () => {
    const test = fixture();
    expect(await (await test.detail()).json()).toMatchObject({
      operation_id: "op-1",
      answer_stream: { call_seq: 1, mode: "text" },
    });
    const response = await test.open("GET");
    const body = response.text();
    await test.finish();
    const states = snapshots(await body);
    expect(states[0]).toMatchObject({
      operation_id: "op-1",
      answer_stream: { call_seq: 1, mode: "text" },
    });
    expect(states.at(-1)).toMatchObject({ operation_id: null, answer_stream: null });
    expect(preview).not.toHaveBeenCalled();
  });

  it.each(["invalidated", "other-operation", "no-request"] as const)(
    "%s 不能让快照保留旧正文预览",
    async (state) => {
      const test = fixture(true);
      if (state === "invalidated") test.request.answerStream = { callSeq: 1, mode: "none" };
      if (state === "other-operation") test.request.operationId = "other-operation";
      if (state === "no-request") delete test.hosted.activeRequest;
      expect(await (await test.detail()).json()).toMatchObject({ answer_stream: null });
      const response = await test.open("GET");
      const body = response.text();
      await test.emit(update);
      await test.finish();
      expect(snapshots(await body)[0]).toMatchObject({ answer_stream: null });
      expect(preview).not.toHaveBeenCalled();
    },
  );

  it("GET 仅从在途报告正文恢复预览，使用当前认证客户端且不接纳或重新驱动", async () => {
    const test = fixture(true);
    preview.mockImplementation(async (_body, request, signal) => {
      await request.backend.getMe({ signal });
      return "已核验的公开正文。\n\n";
    });
    const response = await test.open("GET");
    const body = response.text();
    try {
      await vi.waitFor(() => expect(preview).toHaveBeenCalled(), { timeout: 1000 });
      expect(preview.mock.calls[0]?.[0]).toBe("已取得事实{{e1.v1}}。");
      expect(preview.mock.calls[0]?.[0]).not.toContain(planningText);
      const projectedRequest = preview.mock.calls[0]?.[1];
      expect(projectedRequest?.backend).not.toBe(test.request.backend);
      expect(projectedRequest?.operationId).toBe("op-1");
      expect(projectedRequest?.actor).toEqual(TEST_ACTOR);
      expect(backendTokens).toEqual(["Bearer current-token", "Bearer current-token"]);
      expect(test.admitPrompt).not.toHaveBeenCalled();
      expect(test.drivePrompt).not.toHaveBeenCalled();
    } finally {
      await test.finish();
    }
    const text = await body;
    expect(text).toContain("event: answer_delta");
    expect(text).toContain("已核验的公开正文");
    expect(text).not.toContain("{{e1.v1}}");
    expect(text).not.toContain(planningText);
    expect(text).toContain("event: run_terminal");
  });

  it("未声明流式正文能力的 GET 不发送预览", async () => {
    const test = fixture(true);
    const response = await test.open("GET", false);
    const body = response.text();
    await test.emit(update);
    await test.finish();
    expect(preview).not.toHaveBeenCalled();
    expect(await body).not.toContain("event: answer_delta");
  });

  it("正式正文到达后关闭预览，迟到的校验结果不能插入正式交付", async () => {
    const test = fixture();
    test.request.execution = new RoundExecution({ request_id: test.request.requestId, operation_id: test.request.operationId }, Date.now());
    const late = deferred<string | undefined>();
    preview.mockImplementation(() => late.promise);
    const response = await test.open("POST");
    const body = response.text();
    try {
      await vi.waitFor(() => expect(test.drivePrompt).toHaveBeenCalled());
      await test.emit(update);
      await vi.waitFor(() => expect(preview).toHaveBeenCalled(), { timeout: 1000 });
      await test.emit({
        type: "tool_end",
        lane: "main",
        runId: "op-1",
        turnId: "turn-1",
        toolCallId: "answer-1",
        toolName: "analysis_answer",
        isError: false,
        terminate: true,
        result: {
          content: [{ type: "text", text: "正式正文" }],
          details: {
            kind: "conversation_reply",
            status: "answered",
            answer: "正式正文",
            history_sources: { tasks: [], organizationScopes: [] },
          },
        },
      });
      expect(preview.mock.calls[0]?.[2].aborted).toBe(true);
      late.resolve("迟到预览");
    } finally {
      late.resolve(undefined);
      await test.finish();
    }
    const text = await body;
    expect(text).toContain("event: message_done");
    expect(text).toContain("正式正文");
    expect(test.request.execution.snapshot().model_phase).toBe("streaming");
    expect(text).not.toContain("迟到预览");
  });

  it("POST 断开只取消观察与在途预览，不取消已接纳的驱动", async () => {
    const test = fixture();
    const late = deferred<string | undefined>();
    preview.mockImplementation(() => late.promise);
    const response = await test.open("POST");
    const reader = response.body!.getReader();
    try {
      await reader.read();
      await vi.waitFor(() => expect(test.drivePrompt).toHaveBeenCalled());
      await test.emit(update);
      await vi.waitFor(() => expect(preview).toHaveBeenCalled(), { timeout: 1000 });
      await reader.cancel();
      await vi.waitFor(() => expect(test.unsubscribe).toHaveBeenCalled());
      expect(preview.mock.calls[0]?.[2].aborted).toBe(true);
      expect(test.abort).not.toHaveBeenCalled();
      expect(test.drivePrompt).toHaveBeenCalledTimes(1);
    } finally {
      late.resolve(undefined);
      await test.finish();
      await reader.cancel();
    }
  });

  it.each(["inquiry_target_snapshot", "inquiry_target_candidate"])("%s 的比较期声明不屏蔽此前成功结果，仍拒绝无来源事实和撤权范围", async field => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const getTask = vi.spyOn(backend, "getTask").mockResolvedValue({
      task_id: "task", version: 1, status: "SUCCEEDED", conversation_id: "session-1", result: {result_id: "r"},
    });
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockImplementation((_field, codes) =>
      Promise.resolve({status: "resolved", value: {codes}}));
    const required = {metric_code: "m", org_codes: ["org"], comparisons: ["yoy", "mom"]};
    const target = {version: 1, operationId: "op", ref: "target:op", sourceQuestion: "再看变化", topic: "余额",
      organizations: {codes: ["org"], names: ["甲"], scope: {
        kind: "authorized_cohort", cohort: "rural_commercial_banks", exclude_codes: ["omitted"],
      }}, time: {date_selection: "exact", start: "2026-07-31", end: "2026-07-31"}, required_metrics: [required]};
    const receipt = (details: unknown): ProjectedMessage => ({role: "tool", tool: "metric_query", entry_id: "t",
      timestamp: 0, tool_call_id: "call", is_error: false, details});
    const success = receipt({kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
      tasks: [{task_id: "task", result_id: "r", status: "succeeded"}]});
    const failure = {kind: "inquiry_query_error", status: "error", code: "ANALYSIS_BINDING_INVALID", [field]: target};
    const turn = [success, receipt(failure)];
    const authorize = createHistoryAuthorizer(backend);
    expect(await redactInaccessibleHistory(turn, authorize)).toEqual(turn);
    expect(getTask).toHaveBeenCalledWith("task");
    expect(resolve).toHaveBeenCalledWith("organization", ["omitted"]);
    for (const invalid of [
      {...failure, [field]: {...target, required_metrics: [{...required, comparisons: [{value: 123}]}]}},
      {...failure, [field]: {...target, time: {...target.time, rows: [{value: 123}]}}},
      {...failure, [field]: {...target, required_metrics: [{...required, org_codes: ["foreign"]}]}},
      {...failure, comparisons: ["yoy"]},
      {...failure, result: {comparisons: [{value: 123}]}},
    ]) await expect(authorize([success, receipt(invalid)])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    resolve.mockResolvedValue({status: "resolved", value: {codes: ["org"]}});
    await expect(createHistoryAuthorizer(backend)(turn)).rejects.toMatchObject({code: "HISTORY_PERMISSION_DENIED"});
  });

  it("待查回执的期别声明保留已核实结果，仍校验待查机构、任务身份和旁路事实", async () => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const getTask = vi.spyOn(backend, "getTask").mockResolvedValue({
      task_id: "task", version: 1, status: "SUCCEEDED", conversation_id: "session-1", result: {result_id: "r"},
    });
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockImplementation((_field, codes) =>
      Promise.resolve({status: "resolved", value: {codes}}));
    const success = {role: "tool" as const, entry_id: "q", timestamp: 0, tool: "metric_query",
      tool_call_id: "q", is_error: false, details: {kind: "analysis_evidence", status: "succeeded",
        org_codes: ["A"], tasks: [{task_id: "task", status: "succeeded", result_id: "r"}]}};
    const required = {metric_code: "D", org_codes: ["A", "B"], comparisons: ["ytd"], dates: ["2026-07-31"]};
    const time = {date_selection: "exact", start: "2026-07-31", end: "2026-07-31"};
    const target = {version: 1, operationId:"op",ref:"target:op",sourceQuestion:"再看变化",topic:"余额",
      organizations:{codes:["A","B"],names:["甲","乙"]},time,
      required_metrics:[{metric_code:"D",org_codes:["A","B"],comparisons:["ytd"]}]};
    const accepted = {...success, details:{...success.details,inquiry_target_snapshot:target}};
    const coverage = {target_ref: "target:op", complete: false, required_observations: [required],
      requested_time:time, covered_org_codes: ["A"], missing_org_codes: ["B"],missing_org_names:["乙"],
      missing_queries:[{org_code:"B",org_name:"乙",time,metric_codes:["D"]}]};
    const failure = {kind: "analysis_answer", status: "ARGUMENT_ERROR", validation_stage: "prerequisite",
      error_code: "INQUIRY_TARGET_INCOMPLETE", retryable:true, target_coverage: coverage};
    const turn = (details: unknown): ProjectedMessage[] => [accepted, {role: "tool", entry_id: "a",
      timestamp: 1, tool: "analysis_answer", tool_call_id: "a", is_error: true, details}];
    const authorize = createHistoryAuthorizer(backend);
    await expect(authorize([success, ...turn(failure).slice(1)])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    expect(await redactInaccessibleHistory(turn(failure), authorize)).toEqual(turn(failure));
    expect(getTask).toHaveBeenCalledWith("task");
    expect(resolve).toHaveBeenCalledWith("organization", ["A", "B"]);
    for (const invalid of [
      {...failure, kind: "unknown"},
      {...failure, target_coverage: {...coverage, rows: [{value: 1}]}},
      {...failure, result: {kind: "metric_read", status: "succeeded", task_id: "task", result_id: "other"}},
      ...[{value: 1}, {comparisons: [{value: 1}]}, {comparisons: ["unknown"]}].map(extra => ({
        ...failure, target_coverage: {...coverage, required_observations: [{...required, ...extra}]},
      })),
    ]) await expect(authorize(turn(invalid))).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    resolve.mockResolvedValue({status: "resolved", value: {codes: ["A"]}});
    await expect(createHistoryAuthorizer(backend)(turn(failure))).rejects.toMatchObject({code: "HISTORY_PERMISSION_DENIED"});
  });

  it("问数空失败仅接受无数据状态和本任务缺口，成功查询继续按原身份独立复核", async () => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const failed = {task_id: "failed", version: 1, status: "FAILED" as const, conversation_id: "session-1", result: null};
    const getTask = vi.spyOn(backend, "getTask").mockImplementation(id => Promise.resolve(id === "failed"
      ? failed : {...failed, task_id: "s", status: "SUCCEEDED", result: {result_id: "r"}}));
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["org"]},
    });
    const authorize = createHistoryAuthorizer(backend);
    const receipt = (details: unknown): ProjectedMessage => ({role: "tool", entry_id: "t", timestamp: 0,
      tool: "metric_query", tool_call_id: "call", is_error: false, details});
    const task = {task_id: "failed", status: "failed", truncated: false, error_code: "QUERY_FAILED",
      request: {org_codes: ["org"], metric_codes: ["m"]}, data_availability: {status: "unknown"}};
    const gap = {type: "gap", display: "未核验的文字", ref: "a.g1", missing_task_id: "failed"};
    const details = {kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
      tasks: [task], rows: [], row_count: 0, observations: [], evidence_items: [gap]};
    const independent = receipt({kind: "metric_read", status: "succeeded", task_id: "s", result_id: "r"});
    const history = await redactInaccessibleHistory([receipt(details), independent], authorize);
    expect(history[0]).toMatchObject({is_error: true, details: {error_code: "QUERY_EXECUTION_FAILED"}});
    expect(history[1]).toMatchObject({is_error: false, details: {kind: "semantic_results", results: [{kind: "metric_read", task_id: "s", result_id: "r"}]}});
    expect(JSON.stringify(history)).not.toContain("未核验的文字");
    expect(getTask).toHaveBeenCalledWith("failed");
    expect(getTask).toHaveBeenCalledWith("s");
    expect(resolve).toHaveBeenCalledWith("organization", ["org"]);
    for (const wrong of [
      {...details, tasks: [{...task, data_availability: {status: "available"}}]},
      {...details, tasks: [{...task, data_availability: {status: "unknown", rows: [{value: 1}]}}]},
      {...details, evidence_items: [{...gap, missing_task_id: "s"}]},
      {...details, evidence_items: [{...gap, value: 12}]},
    ]) await expect(authorize([receipt(wrong), independent])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
  });

  it("混合分析仅恢复独立核验的任务结果，拒绝伪造行数、正文和失权任务", async () => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const spy = vi.spyOn(backend, "getTask").mockImplementation(task_id => Promise.resolve({
      task_id, conversation_id: "session-1", version: 1, status: task_id === "f" ? "FAILED" : "SUCCEEDED",
      result: task_id === "f" ? null : {task_id, result_id: "r", row_count: 3, truncated: false},
    }));
    const permissions = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "resolved", value: {codes: ["org"]}});
    const failure = {task_id: "f", status: "failed", data_availability: {status: "unknown"}};
    const success = {task_id: "s", status: "succeeded"};
    const tool = (tasks: unknown[]): ProjectedMessage => ({role: "tool", tool: "analysis", entry_id: "entry",
      timestamp: 0, tool_call_id: "call", is_error: false, details: {kind: "analysis_evidence", status: "succeeded",
        org_codes: ["org"], tasks, evidence_items: [{type: "gap", missing_task_id: "f", display: "未复核的原因"}],
        public_answer: "未复核的正文", rows: [{metric_value: "未复核的值"}], row_count: 999}});
    const receipt = tool([failure, success]);
    const safe = await redactInaccessibleHistory([receipt,
      {role: "assistant", text: "未复核的明细", tools: [], entry_id: "assistant", timestamp: 0},
    ], createHistoryAuthorizer(backend));
    expect(safe[1]?.role === "assistant" && safe[1].text).toContain("明细");
    expect(safe[0]).toMatchObject({details: {kind: "semantic_results", results: [
      {status: "failed", error_code: "QUERY_EXECUTION_FAILED"},
      {kind: "metric_read", status: "succeeded", task_id: "s", result_id: "r", row_count: 3},
    ]}});
    expect(JSON.stringify(safe)).not.toMatch(/未复核|999/);
    expect(spy).toHaveBeenCalledWith("s");
    expect(spy).toHaveBeenCalledWith("f");
    for (const tasks of [[{...failure, result_id: "fake"}, success], [failure, {...success, result_id: "fake"}],
      [failure, {...success, task_id: "f"}]]) {
      await expect(createHistoryAuthorizer(backend)([tool(tasks)])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    }
    permissions.mockResolvedValue({status: "resolved", value: {codes: []}});
    const denied = await redactInaccessibleHistory([receipt], createHistoryAuthorizer(backend));
    expect(denied[0]).toMatchObject({details: {status: "denied", error_code: "HISTORY_PERMISSION_DENIED"}});
    expect(JSON.stringify(denied)).not.toMatch(/未复核|result_id/);
  });

  it.each(["analysis_evidence", "inquiry_query_reuse"])("多批 %s 回放只展示已选且非参照的查询，所有任务仍鉴权", async kind => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const getTask = vi.spyOn(backend, "getTask").mockImplementation(task_id => Promise.resolve({
      task_id, version: 1, conversation_id: "session-1", status: task_id === "f" ? "FAILED" : "SUCCEEDED",
      result: task_id === "f" ? null : {task_id, result_id: "result-" + task_id, row_count: 2},
    }));
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "resolved", value: {codes: ["org"]}});
    const receipt = (details: unknown): ProjectedMessage => ({role: "tool", tool: "analysis", entry_id: "entry",
      timestamp: 0, tool_call_id: "call", is_error: false, details});
    const failure = {kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
      tasks: [{task_id: "f", status: "failed"}], rows: [], row_count: 0, evidence_items: []};
    const batch = (task_id: string) => {
      const source = {kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
        tasks: [{task_id, status: "succeeded"}]};
      return kind === "analysis_evidence" ? source : {kind, status: "succeeded", source};
    };
    const failedBatch = kind === "analysis_evidence" ? failure : {kind, status: "succeeded", source: {
      kind: failure.kind, status: failure.status, org_codes: failure.org_codes, tasks: failure.tasks,
    }};
    const outer = {kind: "semantic_results", status: "succeeded",
      results: [failedBatch, batch("selected"), {...batch("hidden"), answer_selected: false},
        {...batch("reference"), inquiry_scope_role: "reference"}]};
    const safe = await redactInaccessibleHistory([receipt(outer),
      receipt({...outer, results: [batch("other")], answer_selected: false}),
      receipt({kind: "metric_read", status: "succeeded", task_id: "aux", result_id: "result-aux", inquiry_scope_role: "reference"}),
    ], createHistoryAuthorizer(backend));
    expect(JSON.stringify(safe)).toContain("result-selected");
    expect(JSON.stringify(safe)).not.toMatch(/result-(?:hidden|reference|other|aux)/);
    expect(new Set(getTask.mock.calls.map(call => call[0]))).toEqual(new Set(["f", "selected", "hidden", "reference", "other", "aux"]));
  });

  it("同一缺口引用可来自成功的查空任务，仍复核结果版本和所属机构", async () => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const getTask = vi.spyOn(backend, "getTask").mockResolvedValue({
      task_id: "ok", version: 1, status: "SUCCEEDED", conversation_id: "session-1", result: {result_id: "r"},
    });
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "resolved", value: {codes: ["org"]}});
    const empty: ProjectedMessage = {role: "tool", entry_id: "empty", timestamp: 0, tool: "metric_query",
      tool_call_id: "call", is_error: false, details: {
        kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
        tasks: [{task_id: "ok", status: "succeeded", result_id: "r", data_availability: {status: "no_values"}}],
        rows: [], row_count: 0, evidence_items: [{type: "gap", ref: "a.g1", display: "无可用值", missing_task_id: "ok"}],
      }};
    expect(await redactInaccessibleHistory([empty], createHistoryAuthorizer(backend))).toEqual([empty]);
    expect(getTask).toHaveBeenCalledWith("ok");
    expect(resolve).toHaveBeenCalledWith("organization", ["org"]);
  });

  it("失败 SQL 只能投影已核实的执行状态，后续同一任务的事实、结果引用与撤权均重新复核", async () => {
    const backend = new BackendClient("https://unused.invalid", "user", 1000);
    const failed = {task_id: "failed", version: 1, status: "FAILED" as const, conversation_id: "session-1", result: null};
    const getTask = vi.spyOn(backend, "getTask").mockResolvedValue(failed);
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["org"]},
    });
    const authorize = createHistoryAuthorizer(backend);
    const details = {kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
      tasks: [{task_id: "failed", status: "failed"}], rows: [], row_count: 0, evidence_items: []};
    const receipt = (value: unknown): ProjectedMessage => ({role: "tool", entry_id: "t", timestamp: 0, tool: "read",
      tool_call_id: "call", is_error: false, details: value});
    const answer: ProjectedMessage = {role: "assistant", entry_id: "a", timestamp: 0, text: "伪造的正文", tools: []};
    const independent = receipt({kind: "metric_read", status: "succeeded", task_id: "s", result_id: "r"});
    getTask.mockImplementation(id => Promise.resolve(id === "failed" ? failed
      : {...failed, task_id: "s", status: "SUCCEEDED", result: {result_id: "r"}}));
    const delivery = receipt({kind: "runtime_delivery", status: "delivered", answer: "伪造的正文",
      history_sources: {tasks: [{task_id: "failed"}, {task_id: "s", result_id: "r"}], organizationScopes: [["org"]]}});
    const safe = await redactInaccessibleHistory([receipt(details), independent, delivery, answer], authorize);
    expect(JSON.stringify(safe)).toContain("QUERY_EXECUTION_FAILED");
    expect(safe[1]).toMatchObject({is_error: false, details: {kind: "semantic_results", results: [{kind: "metric_read", task_id: "s", result_id: "r"}]}});
    expect(JSON.stringify(safe)).not.toContain("history_redacted");
    expect(JSON.stringify(safe)).not.toContain("伪造的正文");
    for (const fake of [
      {...details, tasks: [{task_id: "failed", status: "failed", result_id: "invented"}]},
      {...details, rows: [{value: "9"}], row_count: 1},
      {...details, evidence_items: [{type: "fact", fact_id: "fact:failed:0:value", value: "9"}]},
      {kind: "metric_read", status: "succeeded", task_id: "failed", result_id: "invented"},
    ]) await expect(authorize([receipt(fake)])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    getTask.mockResolvedValue({...failed, result: {result_id: "unexpected"}});
    await expect(authorize([receipt(details)])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    getTask.mockResolvedValue({...failed, status: "SUCCEEDED", result: {result_id: "unexpected"}});
    const contradict = receipt({kind: "metric_read", status: "succeeded", task_id: "failed", result_id: "unexpected"});
    await expect(authorize([receipt(details), contradict])).rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    await expect(authorize([receipt({...details, tasks: [{task_id: "failed", status: "failed", result_id: "unexpected"}]})]))
      .rejects.toMatchObject({code: "HISTORY_SCOPE_UNAVAILABLE"});
    getTask.mockRejectedValue(new BackendApiError(403, "denied"));
    await expect(authorize([receipt(details)])).rejects.toMatchObject({code: "HISTORY_PERMISSION_DENIED"});
  });

  it.each(["GET", "POST"] as const)("%s 核验失败 SQL 的无结果状态，独立成功任务仍可见，终态不携带原始正文", async method => {
    const getTask = vi.spyOn(BackendClient.prototype, "getTask").mockImplementation(task_id => Promise.resolve({
      task_id, version: 1, conversation_id: "session-1", status: task_id === "failed" ? "FAILED" : "SUCCEEDED",
      result: task_id === "failed" ? null : {task_id, result_id: "own-result", row_count: 7},
    }));
    vi.spyOn(BackendClient.prototype, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["org"]},
    });
    const test = fixture();
    const response = await test.open(method);
    const evaluationResponse = method === "POST" ? response.clone() : undefined;
    const body = response.text();
    const emitReceipt = (details: Record<string, unknown>) => test.emit({
      type: "tool_end", lane: "main", runId: "op-1", turnId: "turn-1",
      toolCallId: "read", toolName: String(details.kind), isError: false, terminate: false,
      result: {content: [], details},
    });
    await emitReceipt({kind: "analysis_evidence", status: "succeeded",
      tasks: [{task_id: "failed", status: "failed", data_availability: {status: "unknown"}, truncated: false}],
      org_codes: ["org"], rows: [], row_count: 0,
      evidence_items: [{ref: "g1", type: "gap", display: "不可信错误正文", missing_task_id: "failed"}]});
    await emitReceipt({kind: "conversation_reply", status: "answered", answer: "不可信错误正文",
      history_sources: {tasks: [], organizationScopes: []}});
    await emitReceipt({kind: "metric_read", status: "succeeded", task_id: "independent", result_id: "own-result", rows: [], row_count: 9999, public_answer: "独立回执未绑定的附带正文"});
    await emitReceipt({kind: "analysis_evidence", status: "succeeded", org_codes: ["org"],
      tasks: [{task_id: "separate-analysis", status: "succeeded"}], rows: [], row_count: 0, public_answer: "另一份附带正文"});
    await test.finish();
    const text = await body;
    expect(getTask).toHaveBeenCalledWith("failed");
    expect(text).toContain("separate-analysis");
    expect(text).not.toContain("另一份附带正文");
    expect(text).toContain("QUERY_EXECUTION_FAILED");
    expect(text).toContain("own-result");
    expect(text).toContain('"row_count":7');
    expect(text).not.toContain('"row_count":9999');
    expect(text).not.toContain("不可信错误正文");
    expect(text).not.toContain("独立回执未绑定的附带正文");
    expect(text).toContain("event: run_terminal");
    expect(snapshots(text)).toContainEqual(expect.objectContaining({running: false}));
    if (evaluationResponse) {
      const cancel = vi.fn(async () => {});
      const client = createSessionEvaluationClient(() => Promise.resolve(evaluationResponse));
      expect(await client.executeTurn({token: "current-token", sessionId: "session-1", requestId: "req-1",
        question: "查询指标", signal: new AbortController().signal, cancel})).toMatchObject({
        status: "failed", operation_id: "op-1", answer_status: "failed", error_code: "QUERY_EXECUTION_FAILED",
      });
      expect(cancel).not.toHaveBeenCalled();
    }
  });

  it("最终快照才遇到权限服务异常时仍交付无正文快照和真实终态", async () => {
    vi.spyOn(BackendClient.prototype, "getTask").mockRejectedValue(new BackendApiError(503, "未脱敏诊断"));
    const test = fixture();
    const response = await test.open("POST");
    const body = response.text();
    await test.ready;
    test.snapshot.transcript.push({id: "user", parentId: null, seq: 1, timestamp: 0, type: "message",
      message: {role: "user", content: "查询指标", timestamp: 0}},
    {id: "tool", parentId: "user", seq: 2, timestamp: 0, type: "message", message: {role: "toolResult",
      toolCallId: "q", toolName: "metric_read", timestamp: 0, isError: false, content: [],
      details: {kind: "metric_read", status: "succeeded", task_id: "private-task", result_id: "private-result"}}});
    await test.finish();
    const text = await body;
    expect(snapshots(text)).toContainEqual(expect.objectContaining({running: false,
      messages: [{entry_id: "user", role: "user", timestamp: 0, text: "查询指标"}]}));
    expect(text).toContain("event: run_terminal");
    expect(text).toContain("HISTORY_AUTHORIZATION_UNAVAILABLE");
    expect(text).not.toContain("private-result");
    expect(text).not.toContain("未脱敏诊断");
  });

  it("正式回执先复核来源权限，失败后不发送 message_done 正文", async () => {
    vi.spyOn(BackendClient.prototype, "resolveBusinessField").mockRejectedValue(
      new BackendApiError(403, "当前身份无权访问", "FORBIDDEN"),
    );
    const test = fixture();
    const response = await test.open("POST");
    const body = response.text();
    await test.emit({
      type: "tool_end",
      lane: "main",
      runId: "op-1",
      turnId: "turn-1",
      toolCallId: "answer-1",
      toolName: "conversation_reply",
      isError: false,
      terminate: true,
      result: {
        content: [],
        details: {
          kind: "conversation_reply",
          status: "answered",
          answer: "不可泄露的正文",
          history_sources: { tasks: [], organizationScopes: [["denied-org"]] },
        },
      },
    });
    await test.finish();
    const text = await body;
    expect(text).toContain("event: error");
    expect(text).not.toContain("event: message_done");
    expect(text).not.toContain("不可泄露的正文");
    const terminal = text.split("\n\n").find(frame => frame.startsWith("event: run_terminal\n"));
    expect(terminal).toContain('"business_tasks":[]');
    expect(terminal).toContain('"answer_status":"failed"');
    expect(terminal).not.toContain("隔离测试完成");
    expect(snapshots(text)).toContainEqual(expect.objectContaining({running: false}));
  });
});
