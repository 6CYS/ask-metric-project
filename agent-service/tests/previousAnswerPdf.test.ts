import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {describe, expect, it} from "vitest";
import type {BackendClient} from "../src/backendClient.js";
import {CONVERSATION_REPLY, createConversationReplyTool} from "../src/tools/turnContract.js";
import {MemoryCommandBridge, runTool, testRequestContext} from "../src/tools/testUtils.js";
import {safeWorkingHistory} from "../src/semantic-task/contextMemory.js";
import {inquiryToolAdmission} from "../src/inquiry/runtime.js";

const user = (requestId?: string) => ({role: "user" as const, requestId, content: "业务问题", timestamp: 0});
const receipt = (details: unknown, toolName = "analysis_answer"): AgentMessage => ({
  role: "toolResult", toolName, toolCallId: "call", isError: false, timestamp: 0, details, content: [],
});
const answer = receipt({kind: "business_report", status: "succeeded", answer_policy: "verified_report_v1",
  public_answer: "上一轮已交付的比较结果。"});
const selection = {reply_type: "export_previous_pdf"};
const exportAnswer = (messages: AgentMessage[]) => runTool(createConversationReplyTool(), selection,
  testRequestContext({} as BackendClient, new MemoryCommandBridge(), {requestId: "current", turnMessages: async () => messages}));

describe("导出刚才的回答", () => {
  it("只引用紧邻的已授权回执，不重新查询或重写", async () => {
    const result = await exportAnswer([user("first"), answer, user("second"), answer, user("current")]);
    expect(result).toMatchObject({terminate: true, details: {kind: "conversation_reply", status: "answered",
      export_action: {format: "pdf", source_request_id: "second"}}});
  });
  it.each([
    ["新会话", []],
    ["历史消息缺少稳定标识", [user(), answer]],
    ["紧邻轮仅完成查询", [user("older"), answer, user("unfinished"), receipt({kind: "analysis_evidence", status: "succeeded"}, "analysis_read")]],
    ["原回答权限已经变化", [user("denied"), receipt(undefined)]],
    ["上一轮返回错误", [user("failed"), receipt({kind: "runtime_delivery", version: 1, operation_id: "op",
      status: "delivered", outcome: "incomplete", source_call_ids: [], public_answer: "回答整理未完成。",
      history_sources: {tasks: [], organizationScopes: []}})]],
    ["紧邻回合是下载回执", [user("first"), answer, user("export"), receipt({kind: "conversation_reply", status: "answered",
      answer: "下载上一条回答", export_action: {format: "pdf", source_request_id: "first"}}, CONVERSATION_REPLY)]],
  ] as const)("%s时不提供错误下载", async (_case, earlier) => {
    const result = await exportAnswer([...earlier, user("current")]);
    expect(result.details.reply_type).toBe("export_previous_pdf");
    expect(result.details.export_action).toBeUndefined();
    expect(result.details.answer).toContain("没有可导出");
  });
  it("权限复核发现历史结果已变更时，屏蔽真实旧回执的下载", async () => {
    const source = receipt({kind: "business_report", status: "succeeded", public_answer: "历史比较结果。",
      answer_policy: "verified_report_v1", org_codes: ["A"], tasks: [{task_id: "t", result_id: "original"}]});
    const backend: Pick<BackendClient, "getTask"> = {
      getTask: async (taskId) => ({task_id: taskId, conversation_id: "session-1", version: 1, status: "SUCCEEDED",
        result: {result_id: "changed"}}),
    };
    const request = testRequestContext(backend as BackendClient, new MemoryCommandBridge());
    const checked = await safeWorkingHistory(request, [user("previous"), source, user("current")]);
    const result = await exportAnswer(checked);
    expect(result.details.export_action).toBeUndefined();
  });
  it("同批回答交付后还有工具回执时，仍使用已展示的正式答复", async () => {
    const tail = receipt({status: "error"}, "metric_search");
    const result = await exportAnswer([user("previous"), answer, tail, user("current")]);
    expect(result.details.export_action?.source_request_id).toBe("previous");
  });
  it("本轮已有新查询结果时继续交付本轮答案", () => {
    const query = receipt({kind: "analysis_evidence", status: "succeeded"}, "metric_query");
    expect(inquiryToolAdmission([query], CONVERSATION_REPLY, selection)?.block.terminate).toBe(false);
  });
});
