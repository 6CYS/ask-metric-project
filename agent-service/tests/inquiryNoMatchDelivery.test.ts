import {describe, expect, it} from "vitest";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import type {BackendClient} from "../src/backendClient.js";
import {CONVERSATION_REPLY, createConversationReplyTool} from "../src/tools/turnContract.js";
import {createInquiryAnswerTool, inquiryPayload, inquiryToolAdmission} from "../src/inquiry/runtime.js";
import {MemoryCommandBridge, runTool, testRequestContext} from "../src/tools/testUtils.js";

describe("目录缺口的正常交付", () => {
  it("实际检索后无适用指标可立即正常交付缺口，不等待调查预算耗尽", async () => {
    const messages: AgentMessage[] = [{ role: "toolResult", toolName: "metric_search", toolCallId: "empty-search",
      timestamp: 0, isError: false, content: [{ type: "text", text: JSON.stringify({ results: [
        { keyword: "现金股利", total: 0, page: 1, page_size: 12, has_more: false, matches: [] },
      ], items: [] }) }], details: { kind: "analysis_catalog", status: "succeeded" } }];
    const answer = "本轮检索未能确认符合所问业务口径的正式指标，暂时无法给出完整结果。请补充指标全称或业务口径。";
    const gap = {reply_type: "catalog_gap"};
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {turnMessages: () => Promise.resolve(messages)});
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, gap)).toBeUndefined();
    expect(inquiryPayload({tools: [{name: CONVERSATION_REPLY}, {name: "analysis_answer"}, {name: "metric_search"}]}, messages).tools)
      .toEqual([{name: CONVERSATION_REPLY}, {name: "metric_search"}]);
    const result: unknown = await runTool(createConversationReplyTool(), gap, request);
    expect(result).toMatchObject({terminate: true, details: {kind: "conversation_reply", status: "answered", answer},
      content: [{type: "text", text: answer}]});
    const explanation: unknown = await runTool(createConversationReplyTool(),
      {reply_type: "business_explanation", answer: "该机构本期现金股利总额为100万元。"}, request);
    expect(explanation).toMatchObject({isError: true, details: {status: "ARGUMENT_ERROR"}});
    const fabricated: unknown = await runTool(createInquiryAnswerTool(), {body: "该机构本期现金股利总额为100万元。"}, request);
    expect(fabricated).toMatchObject({details: {error_code: "ANALYSIS_REPORT_EVIDENCE"}});
  });

  it("没有检索记录时不能以目录缺口结束本轮", async () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {turnMessages: () => Promise.resolve([])});
    const result: unknown = await runTool(createConversationReplyTool(), {reply_type: "catalog_gap"}, request);
    expect(result).toMatchObject({isError: true, details: {status: "ARGUMENT_ERROR", retryable: true}});
    expect(result).not.toHaveProperty("details.answer");
    expect(result).toHaveProperty("content.0.text", expect.stringContaining("请先检索正式指标或业务知识"));
  });

  it("已取得真实证据时仍须通过报告入口，不能以缺口说明绕过事实交付", () => {
    const messages: AgentMessage[] = [{role: "toolResult", toolName: "metric_query", toolCallId: "empty-query",
      timestamp: 0, isError: false, content: [], details: {kind: "analysis_evidence", status: "succeeded", rows: []}}];
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {reply_type: "catalog_gap"}))
      .toMatchObject({block: {terminate: false}});
    expect(inquiryPayload({tools: [{name: CONVERSATION_REPLY}, {name: "analysis_answer"}]}, messages).tools)
      .toEqual([{name: "analysis_answer"}]);
  });

});


it("只取得目录服务错误时按执行情况交付，恢复后保留成功检索", async () => {
  const failure: AgentMessage = {role: "toolResult", toolName: "metric_search", toolCallId: "search",
    timestamp: 0, isError: true, content: [], details: {kind: "inquiry_query_error", status: "error",
      code: "ANALYSIS_CATALOG_UNAVAILABLE"}};
  const messages: AgentMessage[] = [failure];
  const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
    turnMessages: () => Promise.resolve(messages),
  });
  const answer = "目录中不存在这个指标。";
  const unavailable: unknown = await runTool(createConversationReplyTool(), {reply_type: "business_explanation", answer}, request);
  expect(unavailable).toHaveProperty("details.answer", expect.stringContaining("检索服务暂时不可用"));
  expect(unavailable).not.toHaveProperty("details.answer", expect.stringContaining("不存在"));
  messages.push({...failure, toolCallId: "recovered-search", isError: false, details: {kind: "analysis_catalog", status: "succeeded",
    candidate_map: [{code: "M1", name: "现金股利总额", binding_ref: "k1"}]}});
  const verified = "已经取得新的检索结果。";
  const recovered: unknown = await runTool(createConversationReplyTool(), {reply_type: "business_explanation", answer: verified}, request);
  expect(recovered).toHaveProperty("details.answer", verified);
});

it("无关工具读取失败不能覆盖目录故障，单独成功的知识读取仍可交付", async () => {
  const skill: AgentMessage = {role: "toolResult", toolName: "business_skill_read", toolCallId: "skill",
    timestamp: 0, isError: false, content: [], details: {kind: "business_skill_read", status: "error"}};
  const catalog: AgentMessage = {role: "toolResult", toolName: "metric_search", toolCallId: "search",
    timestamp: 1, isError: true, content: [], details: {kind: "inquiry_query_error", status: "error",
      code: "ANALYSIS_CATALOG_UNAVAILABLE"}};
  const messages: AgentMessage[] = [skill, catalog];
  const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {turnMessages: () => Promise.resolve(messages)});
  const answer = "目录中不存在这个指标。";
  expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {reply_type: "business_explanation", answer})).toBeUndefined();
  const unavailable: unknown = await runTool(createConversationReplyTool(), {reply_type: "business_explanation", answer}, request);
  expect(unavailable).toHaveProperty("details.answer", expect.stringContaining("检索服务暂时不可用"));

  const definition = "该指标描述期末余额。";
  messages.push({...skill, toolCallId: "known-skill", content: [{type: "text", text: definition}],
    details: {kind: "business_skill_read", status: "ok", name: "余额口径"}});
  const recovered: unknown = await runTool(createConversationReplyTool(), {reply_type: "business_explanation", answer: definition}, request);
  expect(recovered).toHaveProperty("details.answer", definition);
});

describe("纯口径问题的可交付条件", () => {
  const request = {operationId:"op", inquiryTargetContext:{version:1 as const}};
  const {name, parameters, description} = createConversationReplyTool();
  const payload = {tools:[{function:{name, parameters, description}}]};
  const sent = (messages: AgentMessage[]) => JSON.stringify(inquiryPayload(payload, messages, false, "native", request).tools);
  const receipt: AgentMessage = {role:"toolResult", toolName:"metric_search", toolCallId:"found", timestamp:0,
    isError:false, content:[], details:{kind:"analysis_catalog", status:"succeeded", candidate_map:[{binding_ref:"k1"}]}};

  it("没有本轮资料时只允许选择实际可执行的回复，目录返回后开放相应选择", () => {
    const first = sent([]);
    expect(first).not.toContain("business_explanation");
    expect(first).not.toContain("catalog_gap");
    expect(first).not.toContain('"answer"');
    expect(first).toContain("metric_search");
    expect(first).toContain("clarification");
    const empty = sent([{...receipt, details:{kind:"analysis_catalog", status:"succeeded", candidate_map:[]}}]);
    expect(empty).toContain("catalog_gap");
    expect(empty).not.toContain("business_explanation");
    expect(sent([receipt])).toContain("business_explanation");
    expect(sent([receipt])).toContain('"answer"');
    expect(sent([receipt, {role:"user", timestamp:1, content:"再解释另一个指标"}])).toEqual(first);
    expect(sent([{...receipt, isError:true}])).not.toContain("business_explanation");
    expect(parameters.properties.answer).toBeDefined();
  });

  it("提前请求业务说明时反馈可以读取的资料入口，不引导到任务回读", async () => {
    const result: unknown = await runTool(createConversationReplyTool(),
      {reply_type:"business_explanation", answer:"这是口径说明。"},
      testRequestContext({} as BackendClient, new MemoryCommandBridge(), {turnMessages:() => Promise.resolve([])}));
    expect(result).toMatchObject({isError:true});
    expect(result).toHaveProperty("content.0.text", expect.stringContaining("metric_search"));
  });
});

it.each(["catalog_unavailable", "no_result", "incomplete", "clarification", "catalog_gap",
  "filter_scope", "guidance"] as const)("宿主按实际收尾原因记录结果，保留原提示 %s", async reason => {
  const id = "recover";
  const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
    conversationReplyRecovery:{toolCallId:id, reason},
  });
  const result: unknown = await runTool(createConversationReplyTool(), {reply_type:"runtime_recovery"},
    request, undefined, id);
  if (["catalog_gap", "filter_scope", "guidance"].includes(reason)) {
    expect(result).toMatchObject({details:{kind:"conversation_reply",status:"answered"}});
  } else {
    expect(result).toMatchObject({details:{kind:"runtime_delivery",outcome:"incomplete",
      operation_id:request.operationId}});
    expect(result).toHaveProperty("details.public_answer",expect.any(String));
    if (reason === "catalog_unavailable") expect(result).toHaveProperty(
      "details.public_answer",expect.stringContaining("检索服务暂时不可用"));
    if (reason === "no_result") expect(result).toHaveProperty(
      "details.public_answer",expect.stringContaining("未取得可用结果"));
  }
});
