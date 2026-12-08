import {Type, validateToolArguments, type AssistantMessage} from "@earendil-works/pi-ai";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {describe, expect, it} from "vitest";
import {createInquiryQueryTools} from "../src/inquiry/queryTools.js";
import {inquirySystemPrompt} from "../src/inquiry/runtime.js";
import {projectInquiryMessages} from "../src/inquiry/view.js";

function rejectedCall<T extends Record<string, unknown>>(tool: Parameters<typeof validateToolArguments>[0], args: T) {
  const call = {type: "toolCall" as const, id: "failed-call", name: tool.name, arguments: args};
  let error = "";
  try {validateToolArguments(tool, call);}
  catch (failure) {error = (failure as Error).message;}
  expect(error).toContain("Received arguments:");
  const assistant: AssistantMessage = {role: "assistant", content: [call,
    {type: "toolCall", id: "successful-call", name: "other_tool", arguments: {metric_ref: "k1"}}],
    api: "openai-completions", provider: "isolated", model: "isolated", stopReason: "toolUse", timestamp: 1,
    usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}};
  const result: AgentMessage = {role: "toolResult", toolName: call.name, toolCallId: call.id,
    isError: true, timestamp: 2, content: [{type: "text", text: error}]};
  return {call, assistant, result, error};
}

function invalidCall() {
  return rejectedCall({name: "example_tool", description: "隔离 schema", parameters: Type.Object({
    answer: Type.String({maxLength: 4000}),
  })}, {answer: "重复内容".repeat(4000)});
}

describe("原生参数错误的模型视图", () => {
  it("只保留失败调用身份与字段约束，不重复发送未执行参数，原记录不变", () => {
    const {assistant, result} = invalidCall();
    const original = structuredClone([assistant, result]);
    const projected = projectInquiryMessages([assistant, result]);
    expect(JSON.stringify(projected)).not.toContain("重复内容");
    expect(projected[0]).toMatchObject({content: [
      {type: "toolCall", id: "failed-call", name: "example_tool", arguments: {}},
      assistant.content[1],
    ]});
    expect(projected[1]).toMatchObject({isError: true, toolCallId: "failed-call"});
    expect(JSON.stringify(projected[1])).toContain("answer: must not have more than 4000 characters");
    expect(JSON.stringify(projected[1])).not.toContain("Received arguments:");
    expect([assistant, result]).toEqual(original);
  });

  it.each([
    {bank: "丰县农商行", org: "江苏丰县农村商业银行", term: "三年期"},
    {bank: "东方农商行", org: "连云港东方农村商业银行股份有限公司", term: "两年期"},
  ])("将 $bank 取数失败的错位字段指出，原候选和合法日期策略仍按正式协议提交", ({bank, org, term}) => {
    const tools = createInquiryQueryTools();
    const query = tools.find(tool => tool.name === "metric_query")!;
    const topic = `${bank}个人${term}整存整取存款余额`;
    const args = {purpose: `查询${topic}`, metric_refs: ["k5"], method: "observe", target_change: {
      mode: "new", topic, organizations: {mode: "replace", scope: "named", names: [org]}, time: {expression: "最近"},
    }};
    const {call, assistant, result, error} = rejectedCall(query, {...args, selection: "latest"});
    expect(error).toContain("root: must not have additional properties");
    const projected = projectInquiryMessages([assistant, result], tools);
    expect(projected[1]).toMatchObject({content: [{type: "text", text: expect.stringContaining("target_change.selection")}]});
    expect(JSON.stringify(projected)).not.toContain(org);
    expect(inquirySystemPrompt("2026-12-08", true)).toContain("target_change.selection");
    const corrected = {...args, target_change: {...args.target_change, selection: "latest"}};
    expect(validateToolArguments(query, {...call, arguments: corrected})).toEqual(corrected);
    expect(() => validateToolArguments(query, {...call, arguments: {...corrected, selection: "latest"}})).toThrow();
  });

  it.each(["success", "business-error", "wrong-call", "wrong-tool", "changed-echo"])("不改写成功或非对应的原生参数错误：%s", mode => {
    const {assistant, result} = invalidCall();
    if (result.role !== "toolResult") throw new Error("测试回执类型错误");
    if (mode === "success") result.isError = false;
    if (mode === "business-error") result.details = {code: "FORBIDDEN"};
    if (mode === "wrong-call") result.toolCallId = "missing";
    if (mode === "wrong-tool") result.toolName = "other_tool";
    if (mode === "changed-echo") result.content = [{type: "text", text: result.content[0]!.type === "text"
      ? result.content[0]!.text + "changed" : ""}];
    expect(projectInquiryMessages([assistant, result])).toEqual([assistant, result]);
  });

  it("用户原文即使相同也原样保留，不通过词语清洗内容", () => {
    const {assistant, result, call} = invalidCall();
    const user: AgentMessage = {role: "user", content: call.arguments.answer, timestamp: 0};
    expect(projectInquiryMessages([user, assistant, result])[0]).toEqual(user);
  });
});
