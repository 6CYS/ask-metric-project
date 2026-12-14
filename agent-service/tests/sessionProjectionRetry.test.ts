import {describe, expect, it} from "vitest";
import type {Entry, LaneSnapshot, OperationResultRecord} from "@earendil-works/pi-agent-core";
import type {AssistantMessage} from "@earendil-works/pi-ai";
import {MODEL_FIRST_RESPONSE_TIMEOUT} from "../src/models.js";
import {RoundExecution} from "../src/roundExecution.js";
import {projectEntries, projectSnapshot, projectWatchEvent} from "../src/sessionProjection.js";

const usage = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
function user(id = "user", parentId: string | null = null): Entry {
  const message = {role: "user" as const, content: [{type: "text" as const, text: "查看机构变化"}],
    timestamp: 0, businessProtocol: "semantic_v2"};
  return {id, parentId, seq: 1, timestamp: 0, type: "message", message};
}
function assistant(id: string, parentId: string, patch: Partial<AssistantMessage> = {}): Entry {
  return {id, parentId, seq: 2, timestamp: 0, type: "message", message: {
    role: "assistant", content: [], api: "openai-completions", provider: "test", model: "test",
    timestamp: 0, usage, stopReason: "stop", ...patch,
  }};
}
const failure = (id = "failed", parentId = "user") => assistant(id, parentId, {
  stopReason: "error", errorMessage: `${MODEL_FIRST_RESPONSE_TIMEOUT}: test timeout`,
});

const recovered = (parentId = "failed", stopReason: "stop" | "toolUse" = "stop") => assistant("recovered", parentId, {
  stopReason, content: [{type: "toolCall", id: "report-call", name: "analysis_report_present", arguments: {body: "已核验事实"}}],
});
function delivery(parentId = "recovered"): Entry {
  return {id: "report", parentId, seq: 3, timestamp: 0, type: "message", message: {
    role: "toolResult", toolCallId: "report-call", toolName: "analysis_report_present", isError: false,
    timestamp: 0, content: [{type: "text", text: "正式报告正文"}],
    details: {kind: "business_report", status: "succeeded", delivery: "business_evidence_v1",
      answer_policy: "verified_report_v1", public_answer: "正式报告正文"},
  }};
}

describe("同轮模型重试的历史投影", () => {
  it("同一步超时后又限流，以最新重试原因显示，最终成功仍能恢复本轮超时", () => {
    const round = new RoundExecution({request_id: "req", operation_id: "operation"}, Date.now());
    round.endModel(round.startModel(), MODEL_FIRST_RESPONSE_TIMEOUT);
    round.retryScheduled("step", MODEL_FIRST_RESPONSE_TIMEOUT);
    expect(round.snapshot()).toMatchObject({retry_reason: "timeout", model_phase: "retry_wait"});
    round.retryStarted("step");
    round.endModel(round.startModel(), "MODEL_RATE_LIMITED");
    round.retryScheduled("step", "MODEL_RATE_LIMITED");
    expect(round.snapshot()).toMatchObject({retry_reason: "other", model_phase: "retry_wait"});
    round.retryStarted("step");
    expect(round.snapshot()).toMatchObject({retry_reason: "other", model_phase: "waiting"});
    round.endModel(round.startModel());
    round.retryEnded(true);
    expect(round.snapshot()).toMatchObject({retry_reason: null, timeouts: [{recovery: "recovered"}]});
  });
  it("超时恢复只随对应调用的重试更新，后续限流重试不改写已有记录", () => {
    const round = new RoundExecution({request_id: "req", operation_id: "operation"}, Date.now());
    round.endModel(round.startModel(), MODEL_FIRST_RESPONSE_TIMEOUT);
    round.retryScheduled("first", MODEL_FIRST_RESPONSE_TIMEOUT);
    expect(round.snapshot().timeouts[0]?.recovery).toBe("retrying");
    round.retryStarted("first");
    round.retryEnded(false);
    round.endModel(round.startModel(), "MODEL_RATE_LIMITED");
    round.retryScheduled("second", "MODEL_RATE_LIMITED");
    expect(round.snapshot().model_phase).toBe("retry_wait");
    expect(round.snapshot().timeouts[0]?.recovery).toBe("unrecovered");
    round.retryStarted("second");
    round.retryEnded(true);
    expect(round.snapshot().timeouts[0]?.recovery).toBe("unrecovered");
  });
  it.each([
    ["MODEL_FIRST_RESPONSE_TIMEOUT: upstream stalled", "MODEL_FIRST_RESPONSE_TIMEOUT", true, "响应超时，本轮未能生成完整回答。"],
    ["MODEL_STREAM_IDLE_EXCEEDED: upstream stalled", "MODEL_STREAM_IDLE_EXCEEDED", true, "响应超时，本轮未能生成完整回答。"],
    ["BUSINESS_BATCH_ARGUMENTS_INVALID", "BUSINESS_BATCH_ARGUMENTS_INVALID", true, "业务参数"],
    ["CONTEXT_ACCESS_CHANGED", "CONTEXT_ACCESS_CHANGED", false, "访问权限"],
    ['429 {"error":{"code":"rate_limit_exceeded","message":"QPM limited private-gateway"}}', "MODEL_RATE_LIMITED", true, "请求较多"],
    ['429 {"error":{"code":"insufficient_quota"}}', "MODEL_QUOTA_EXCEEDED", false, "额度"],
    ["503 internal private-gateway", "MODEL_SERVICE_UNAVAILABLE", true, "暂时不可用"],
    ["401 invalid api key secret-value", "MODEL_AUTHENTICATION_FAILED", false, "授权"],
    ["Connection error. private-gateway", "MODEL_CONNECTION_FAILED", true, "连接中断"],
    ["Stream ended without finish_reason", "MODEL_STREAM_FAILED", true, "中断"],
  ])("模型故障按原因投影且不暴露原始错误：%s", (errorMessage, code, retryable, copy) => {
    const entries = [user(), assistant("failure", "user", {stopReason: "error", errorMessage})];
    const projected = projectEntries(entries).at(-1);
    expect(projected).toMatchObject({role: "assistant", error_code: code, retryable});
    expect(projected).toHaveProperty("error", expect.stringContaining(copy));
    expect(projected).toHaveProperty("text", expect.stringContaining(copy));
    expect(JSON.stringify(projected)).not.toMatch(/private-gateway|secret-value|finish_reason|rate_limit_exceeded/);
  });

  it("模型重试的等待、开始及结果以真实活动投影", () => {
    const scheduled = projectWatchEvent({type: "retry_scheduled", step: "step-1", attempt: 2,
      maxAttempts: 2, delayMs: 1500, errorMessage: "429 QPM private-gateway"});
    expect(scheduled).toMatchObject({type: "activity", activity_id: "model-retry:step-1", status: "running"});
    expect(scheduled).toHaveProperty("note", expect.stringContaining("2 秒后"));
    expect(scheduled).toHaveProperty("note", expect.not.stringContaining("本轮"));
    const started = projectWatchEvent({type: "retry_start", step: "step-1", attempt: 2});
    expect(started).toMatchObject({type: "activity", activity_id: "model-retry:step-1", status: "running"});
    expect(started).toHaveProperty("note", expect.stringContaining("第 1 次"));
    const failed = projectWatchEvent({type: "retry_end", step: "step-1", attempt: 2, success: false,
      finalError: "503 private-gateway"});
    expect(failed).toMatchObject({type: "activity", status: "error"});
    expect(failed).toHaveProperty("note", expect.stringContaining("暂时不可用"));
    expect(projectWatchEvent({type: "retry_end", step: "step-1", attempt: 2, success: true}))
      .toMatchObject({type: "activity", status: "done"});
    expect(projectWatchEvent({type: "retry_end", step: "step-1", attempt: 2, success: false,
      finalError: "Assistant request ended with aborted"}))
      .toMatchObject({type: "activity", status: "interrupted", note: "已停止重试。"});
  });
  it.each(["stop", "toolUse"] as const)("%s 的合法重试响应覆盖中间失败，保留正式报告及原生记录", stopReason => {
    const entries = [user(), failure(), recovered("failed", stopReason), delivery()];
    const original = structuredClone(entries);
    const messages = projectEntries(entries);
    expect(messages.some(message => message.entry_id === "failed")).toBe(false);
    expect(messages.filter(message => message.role === "assistant" && message.text.trim()))
      .toMatchObject([{role: "assistant", text: "正式报告正文"}]);
    expect(entries).toEqual(original);
  });

  it("连续失败后恢复，只隐藏被同一父子链成功覆盖的失败", () => {
    const messages = projectEntries([user(), failure(), failure("failed-again", "failed"),
      recovered("failed-again"), delivery()]);
    expect(messages.some(message => message.role === "assistant" && message.error)).toBe(false);
    expect(messages.at(-1)).toMatchObject({text: "正式报告正文"});
  });

  it("有实际文本的正常重试也能覆盖失败", () => {
    const messages = projectEntries([user(), failure(), assistant("text-retry", "failed", {
      content: [{type: "text", text: "已经完成响应。"}],
    })]);
    expect(messages.some(message => message.entry_id === "failed")).toBe(false);
    expect(messages.some(message => message.entry_id === "text-retry")).toBe(true);
  });

  it.each([
    [failure()],
    [failure(), failure("exhausted", "failed")],
    [failure(), assistant("cancelled", "failed", {stopReason: "aborted"})],
    [failure(), assistant("empty", "failed")],
    [failure(), assistant("truncated", "failed", {stopReason: "length", content: [{type: "text", text: "未完成"}]})],
    [failure(), delivery("failed")],
    [failure(), recovered("unrelated")],
  ])("终态失败、取消或没有关联的进展不隐藏错误：%j", (...tail) => {
    expect(projectEntries([user(), ...tail]).some(message => message.entry_id === "failed")).toBe(true);
  });

  it("用户取消仍显示停止，之后成功不把取消当成中间错误", () => {
    const messages = projectEntries([user(), assistant("cancelled", "user", {
      stopReason: "aborted", errorMessage: "cancelled",
    }), recovered("cancelled"), delivery()]);
    expect(messages.find(message => message.entry_id === "cancelled"))
      .toMatchObject({role: "assistant", text: "已停止生成。"});
  });

  it("较早响应恢复后发生新的终态错误，仍显示最后失败", () => {
    const messages = projectEntries([user(), failure(), recovered(), delivery(), failure("terminal", "report")]);
    expect(messages.some(message => message.entry_id === "failed")).toBe(false);
    expect(messages.find(message => message.entry_id === "terminal"))
      .toMatchObject({role: "assistant", error: expect.stringContaining("响应超时")});
  });

  it("新用户回合成功不会覆盖上一回合的错误", () => {
    const messages = projectEntries([user(), failure(), user("next-user", "failed"), recovered("next-user"), delivery()]);
    expect(messages.some(message => message.entry_id === "failed")).toBe(true);
    expect(messages.at(-1)).toMatchObject({text: "正式报告正文"});
  });

  it("GET 使用的条目投影和重连快照保留相同的最终消息", () => {
    const entries = [user(), failure(), recovered(), delivery()];
    const snapshot = {transcript: entries, operation: null} as LaneSnapshot;
    const projected = projectSnapshot(snapshot);
    expect(projected.messages).toEqual(projectEntries(entries));
    expect(projected.messages.some(message => message.entry_id === "failed")).toBe(false);
    expect(projected).toMatchObject({running: false, operation_id: null});
  });
});

describe("原生取消终态的历史投影", () => {
  function stopped(tipId: string, patch: Partial<OperationResultRecord> = {}): OperationResultRecord {
    return {operationId: "cancelled-operation", kind: "run", status: "aborted", fromTipId: null,
      tipId, startedAt: 1, endedAt: 20, ...patch};
  }
  const toolStart = assistant("search-start", "user", {stopReason: "toolUse", content: [
    {type: "toolCall", id: "search-call", name: "metric_search", arguments: {keywords: ["存款"]}},
  ]});
  const toolAbort: Entry = {id: "search-abort", parentId: "search-start", seq: 3, timestamp: 19,
    type: "message", message: {role: "toolResult", toolCallId: "search-call", toolName: "metric_search",
      isError: true, timestamp: 19, content: [{type: "text", text: "Abort requested"}]}};

  it.each([
    ["模型尚未产生消息", [user()], "user"],
    ["工具执行中", [user(), toolStart, toolAbort], "search-abort"],
  ] as const)("%s停止后，刷新从原生结果恢复停止提示且不改写记录", (_phase, entries, tip) => {
    const transcript = [...entries];
    const original = structuredClone(transcript);
    const messages = projectEntries(transcript, [stopped(tip)]);
    expect(messages.at(-1)).toMatchObject({role: "assistant", text: "已停止生成。", timestamp: 20});
    expect(messages.filter(item => item.role === "assistant" && item.text.trim())).toHaveLength(1);
    expect(transcript).toEqual(original);
  });

  it("停止后继续追问，旧停止提示仍在原轮次且不覆盖新回答", () => {
    const entries = [user(), toolStart, toolAbort, user("next-user", "search-abort"),
      recovered("next-user"), delivery()];
    const messages = projectEntries(entries, [stopped("search-abort")]);
    const nextUser = messages.findIndex(item => item.entry_id === "next-user");
    expect(messages[nextUser - 1]).toMatchObject({role: "assistant", text: "已停止生成。"});
    expect(messages.at(-1)).toMatchObject({text: "正式报告正文"});
  });

  it("模型已有取消消息时不补第二份停止，正式回答也不被取消记录覆盖", () => {
    const cancelled = [user(), assistant("cancelled", "user", {stopReason: "aborted"})];
    expect(projectEntries(cancelled, [stopped("cancelled")])
      .filter(item => item.role === "assistant" && item.text.trim())).toHaveLength(1);
    expect(projectEntries([user(), recovered("user"), delivery()], [stopped("report")])
      .filter(item => item.role === "assistant" && item.text.trim()))
      .toMatchObject([{text: "正式报告正文"}]);
  });

  it.each([
    {status: "failed"}, {status: "completed"}, {kind: "compaction"}, {tipId: "other-branch"},
    {fromTipId: "search-abort"},
  ] satisfies Partial<OperationResultRecord>[])("不把服务失败、其他分支或无新输入操作伪造成停止：%j", patch => {
    const entries = [user(), toolStart, toolAbort];
    expect(projectEntries(entries, [stopped("search-abort", patch)]))
      .toEqual(projectEntries(entries));
  });

  it("重连快照使用同一取消投影，后续活动回合不清除历史停止提示", () => {
    const entries = [user(), toolStart, toolAbort, user("next-user", "search-abort")];
    const snapshot = {transcript: entries, operation: {id: "next-operation"}} as LaneSnapshot;
    const results = [stopped("search-abort")];
    expect(projectSnapshot(snapshot, results).messages).toEqual(projectEntries(entries, results));
    expect(projectSnapshot(snapshot, results).messages.at(-2)).toMatchObject({text: "已停止生成。"});
  });
});
